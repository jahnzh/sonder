import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, constants, createReadStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { connect } from "node:net";
import { isAbsolute, join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { dataDir, sqlite } from "./db.ts";
import { feedbackById, readPrivateToken, signalFeedbackSafely, type FeedbackRow } from "./feedback-queue.ts";
import { openFeedbackMedia } from "./feedback-media.ts";

const identity = z.object({ id: z.number().int().positive(), createdAt: z.number().int().positive(), claim: z.string().regex(/^[0-9a-f]{64}$/) });
const dispatched = identity.extend({ dispatch: z.string().min(1).max(160).regex(/^[a-zA-Z0-9:_.-]+$/) });
const evidenceDigest = z.string().regex(/^[0-9a-f]{64}$/);
const unavailable = () => Object.assign(new Error("Feedback intake is unavailable."), { statusCode: 403 });
const conflict = () => Object.assign(new Error("The feedback claim is no longer current."), { statusCode: 409 });

/** A separate file-backed capability grants only these loopback endpoints, never an administrator session. */
function requireIntake(req: FastifyRequest, requireUnix: boolean): void {
  const remote = req.raw.socket.remoteAddress ?? "";
  // An AF_UNIX connection has no IP peer; even a loopback TCP reverse proxy is refused.
  if (requireUnix && remote) throw unavailable();
  if (req.headers.origin || req.headers.forwarded || req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"]) throw unavailable();
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
  const path = process.env.SONDER_FEEDBACK_INTAKE_TOKEN_FILE;
  if (!match || !path || !isAbsolute(path)) throw unavailable();
  let expected: string;
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o077) !== 0 || st.size > 4096) throw unavailable();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { expected = readFileSync(fd, "utf8").trim(); } finally { closeSync(fd); }
  } catch (error) { throw Object.assign(unavailable(), { cause: error }); }
  const a = Buffer.from(match[1]);
  const b = Buffer.from(expected);
  if (b.length < 32 || a.length !== b.length || !timingSafeEqual(a, b)) throw unavailable();
}

function claimed(input: z.infer<typeof identity>): FeedbackRow {
  const row = feedbackById(input.id);
  if (!row || row.created_at !== input.createdAt || !row.triage_claim || row.triage_claim !== input.claim || row.ready_at === null)
    throw conflict();
  return row;
}

/** Host consumer only: no browser, origin, forwarded request or general-purpose session can use these routes. */
export function registerFeedbackIntake(app: FastifyInstance, options: { requireUnix?: boolean } = {}): void {
  const authenticate = (req: FastifyRequest) => requireIntake(req, options.requireUnix !== false);
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("Cache-Control", "private, no-store").header("X-Content-Type-Options", "nosniff");
    return payload;
  });
  app.post("/internal/feedback/claim", { bodyLimit: 4096 }, (req) => {
    authenticate(req);
    const now = Date.now();
    return sqlite.transaction(() => {
      // A claim that never entered launch preparation can be recovered. Anything that may have launched stays fenced.
      sqlite.prepare("UPDATE feedback_reports SET triage_status='pending',triage_claim=NULL,triage_claimed_at=NULL WHERE triage_status='claimed' AND triage_claimed_at<?")
        .run(now - 30 * 60_000);
      const row = sqlite.prepare("SELECT * FROM feedback_reports WHERE status='open' AND ready_at IS NOT NULL AND triage_status='pending' ORDER BY ready_at,id LIMIT 1").get() as FeedbackRow | undefined;
      if (!row) return { claim: null };
      const claim = randomBytes(32).toString("hex");
      const changed = sqlite.prepare("UPDATE feedback_reports SET triage_status='claimed',triage_claim=?,triage_claimed_at=? WHERE id=? AND triage_status='pending' AND status='open'")
        .run(claim, now, row.id);
      if (!changed.changes) return { claim: null };
      return { claim: { id: row.id, createdAt: row.created_at, claim } };
    }).immediate();
  });
  app.post("/internal/feedback/read", { bodyLimit: 4096 }, (req) => {
    authenticate(req);
    const row = claimed(identity.parse(req.body));
    if (!["claimed", "launching", "bound"].includes(row.triage_status)) throw conflict();
    return { report: { id: row.id, createdAt: row.created_at, source: row.source, category: row.category, message: row.message,
      page: row.page, transcriptStatus: row.transcript_status, transcriptError: row.transcript_error, snapshot: JSON.parse(row.snapshot),
      transcriptSegments: JSON.parse(row.transcript_segments), hasAudio: !!row.media_key && !!row.audio_mime && row.audio_purged_at === null,
      hasScreenshot: !!row.media_key && !!row.screenshot_mime && !!row.has_screenshot } };
  });
  app.post("/internal/feedback/media", { bodyLimit: 4096 }, (req, reply) => {
    authenticate(req);
    const input = identity.extend({ kind: z.enum(["audio", "screenshot"]) }).parse(req.body);
    const row = claimed(input);
    if (!["claimed", "launching", "bound"].includes(row.triage_status)) throw conflict();
    const mime = input.kind === "audio" ? row.audio_mime : row.screenshot_mime;
    if (!row.media_key || !mime || (input.kind === "audio" && row.audio_purged_at !== null) || (input.kind === "screenshot" && !row.has_screenshot))
      throw Object.assign(new Error("Feedback attachment not found."), { statusCode: 404 });
    const fd = openFeedbackMedia(row.media_key, input.kind, mime);
    if (fd === null) throw Object.assign(new Error("Feedback attachment not found."), { statusCode: 404 });
    return reply.type(mime).send(createReadStream("", { fd, autoClose: true }));
  });
  app.post("/internal/feedback/prepare", { bodyLimit: 4096 }, (req) => {
    authenticate(req);
    const input = identity.parse(req.body);
    const row = claimed(input);
    if (row.status !== "open" || !["claimed", "launching"].includes(row.triage_status)) throw conflict();
    if (row.triage_status === "claimed") {
      const changed = sqlite.prepare("UPDATE feedback_reports SET triage_status='launching' WHERE id=? AND triage_claim=? AND triage_status='claimed' AND status='open'").run(row.id, input.claim);
      if (!changed.changes) throw conflict();
    }
    return { ok: true };
  });
  app.post("/internal/feedback/bind", { bodyLimit: 4096 }, (req) => {
    authenticate(req);
    const input = dispatched.parse(req.body);
    const row = claimed(input);
    if (row.triage_status === "bound" && row.triage_dispatch === input.dispatch) return { ok: true };
    if (row.triage_status !== "launching") throw conflict();
    const changed = sqlite.prepare("UPDATE feedback_reports SET triage_status='bound',triage_dispatch=? WHERE id=? AND triage_claim=? AND triage_status='launching'").run(input.dispatch, row.id, input.claim);
    if (!changed.changes) throw conflict();
    return { ok: true };
  });
  app.post("/internal/feedback/complete", { bodyLimit: 4096 }, (req) => {
    authenticate(req);
    const input = dispatched.parse(req.body);
    const row = claimed(input);
    if (row.triage_status === "completed" && row.triage_dispatch === input.dispatch) return { ok: true };
    if (row.triage_status !== "bound" || row.triage_dispatch !== input.dispatch) throw conflict();
    const changed = sqlite.prepare("UPDATE feedback_reports SET triage_status='completed' WHERE id=? AND triage_claim=? AND triage_status='bound' AND triage_dispatch=?").run(row.id, input.claim, input.dispatch);
    if (!changed.changes) throw conflict();
    return { ok: true };
  });
  app.post("/internal/feedback/release", { bodyLimit: 4096 }, (req) => {
    authenticate(req);
    const input = identity.parse(req.body);
    const row = claimed(input);
    // Release is safe before launch preparation only. A possibly launched dispatch needs trusted reconciliation.
    if (row.triage_status !== "claimed") throw conflict();
    const changed = sqlite.prepare("UPDATE feedback_reports SET triage_status='pending',triage_claim=NULL,triage_claimed_at=NULL WHERE id=? AND triage_claim=? AND triage_status='claimed'").run(row.id, input.claim);
    if (!changed.changes) throw conflict();
    if (row.status === "open") signalFeedbackSafely((message) => app.log.warn(message));
    return { ok: true };
  });
  app.post("/internal/feedback/reconcile", { bodyLimit: 4096 }, (req) => {
    authenticate(req);
    const input = identity.extend({ outcome: z.enum(["never-launched", "settled-without-intake"]),
      dispatch: z.string().min(1).max(160).regex(/^[a-zA-Z0-9:_.-]+$/).optional(), evidenceDigest }).parse(req.body);
    const row = sqlite.transaction(() => {
      const current = claimed(input);
      // The trusted host must first prove the exact launch never happened, or fence the exact settled worker.
      if (input.outcome === "never-launched" && (current.triage_status !== "launching" || input.dispatch)) throw conflict();
      if (input.outcome === "settled-without-intake" && (current.triage_status !== "bound" || !input.dispatch || current.triage_dispatch !== input.dispatch)) throw conflict();
      const changed = sqlite.prepare("UPDATE feedback_reports SET triage_status='pending',triage_claim=NULL,triage_claimed_at=NULL,triage_dispatch=NULL WHERE id=? AND triage_claim=? AND triage_status=?")
        .run(current.id, input.claim, current.triage_status);
      if (!changed.changes) throw conflict();
      sqlite.prepare("INSERT INTO feedback_claim_receipts(report_id,report_created_at,action,dispatch,evidence_digest,created_at) VALUES(?,?,?,?,?,?)")
        .run(current.id, current.created_at, input.outcome, input.dispatch ?? null, input.evidenceDigest, Date.now());
      return current;
    }).immediate();
    if (row.status === "open") signalFeedbackSafely((message) => app.log.warn(message));
    return { ok: true };
  });
  app.post("/internal/feedback/receipt", { bodyLimit: 4096 }, (req) => {
    authenticate(req);
    const input = z.object({ id: z.number().int().positive(), createdAt: z.number().int().positive(), evidenceDigest }).parse(req.body);
    const receipt = sqlite.prepare("SELECT action,dispatch,created_at AS createdAt FROM feedback_claim_receipts WHERE report_id=? AND report_created_at=? AND evidence_digest=?")
      .get(input.id, input.createdAt, input.evidenceDigest);
    return { receipt: receipt ?? null };
  });
}

/** Refuse to remove an active or unverified socket; a stale same-owner socket can be recovered after a crash. */
async function removeStaleSocket(path: string): Promise<void> {
  if (!existsSync(path)) return;
  const before = lstatSync(path);
  if (!before.isSocket() || before.isSymbolicLink() || before.nlink !== 1 || before.uid !== process.getuid?.())
    throw new Error("The feedback intake socket path is not safe.");
  const state = await new Promise<"active" | "stale" | "unknown">((resolve) => {
    const socket = connect(path);
    const finish = (result: "active" | "stale" | "unknown") => { socket.destroy(); resolve(result); };
    socket.setTimeout(1000, () => finish("unknown"));
    socket.once("connect", () => finish("active"));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED" || error.code === "ENOENT" ? "stale" : "unknown"));
  });
  if (state !== "stale") throw new Error("The feedback intake socket is already active or cannot be verified.");
  if (!existsSync(path)) return;
  const after = lstatSync(path);
  if (!after.isSocket() || after.dev !== before.dev || after.ino !== before.ino) throw new Error("The feedback intake socket changed identity.");
  unlinkSync(path);
}

/** A separate local socket shares the single writer process, but no public HTTP listener or reverse-proxy route. */
export async function startFeedbackIntake(parent: FastifyInstance): Promise<void> {
  if (process.env.SONDER_FEEDBACK_INTAKE_ENABLED !== "true" || !process.env.SONDER_FEEDBACK_INTAKE_TOKEN_FILE) return;
  const intakeToken = Buffer.from(readPrivateToken(process.env.SONDER_FEEDBACK_INTAKE_TOKEN_FILE));
  if (intakeToken.length < 32) throw new Error("The feedback intake credential is too short.");
  if (process.env.SONDER_TRANSCRIBE_TOKEN_FILE) {
    const whisperToken = Buffer.from(readPrivateToken(process.env.SONDER_TRANSCRIBE_TOKEN_FILE));
    if (intakeToken.length === whisperToken.length && timingSafeEqual(intakeToken, whisperToken))
      throw new Error("The feedback intake and transcription credentials must be distinct.");
  }
  const dir = join(dataDir, "feedback-intake");
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
  const folder = lstatSync(dir);
  if (!folder.isDirectory() || folder.isSymbolicLink() || (folder.mode & 0o777) !== 0o700 || realpathSync(dir) !== dir ||
      folder.uid !== process.getuid?.() || (process.env.NODE_ENV === "production" && folder.uid !== 1000))
    throw new Error("The feedback intake socket directory is not private.");
  const path = join(dir, "intake.sock");
  await removeStaleSocket(path);
  const intake = Fastify({ logger: false, bodyLimit: 4096 });
  intake.setErrorHandler((error, _req, reply) => {
    const status = (error as { statusCode?: number }).statusCode || 400;
    void reply.code(status).send({ error: status === 403 ? "Feedback intake is unavailable." : status === 404 ? "Feedback attachment not found." : status === 409 ? "The feedback claim is no longer current." : "Invalid feedback intake request." });
  });
  registerFeedbackIntake(intake);
  try {
    await intake.listen({ path });
    chmodSync(path, 0o600);
    const after = lstatSync(dir);
    if (after.dev !== folder.dev || after.ino !== folder.ino || after.isSymbolicLink())
      throw new Error("The feedback intake socket directory changed identity.");
    parent.addHook("onClose", async () => { await intake.close(); });
  } catch (error) {
    await intake.close();
    throw error;
  }
}
