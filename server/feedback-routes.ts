import { createReadStream } from "node:fs";
import { Transform } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { sqlite } from "./db.ts";
import { currentUser, requireAdmin } from "./users.ts";
import { feedbackPage, sanitizeFeedbackSnapshot } from "./feedback-context.ts";
import {
  MAX_AUDIO_BYTES, MAX_SCREENSHOT_BYTES, MAX_SNAPSHOT_BYTES, MAX_UPLOAD_BYTES,
  openFeedbackMedia, removeFeedbackMedia, saveFeedbackMedia, sniffAudio, sniffScreenshot,
  type AudioMime, type ScreenshotMime,
} from "./feedback-media.ts";
import { FEEDBACK_BACKLOG_LIMIT, feedbackById, pendingFeedbackCount, probeTranscriber, signalFeedbackSafely, type FeedbackRow } from "./feedback-queue.ts";

const categories = z.enum(["bug", "ui", "idea", "other"]);
const idParams = z.object({ id: z.coerce.number().int().positive() });
const textInput = z.object({ category: categories, message: z.string().trim().min(3).max(4000), page: feedbackPage });
const voiceRoles = () => new Set((process.env.SONDER_FEEDBACK_VOICE_ROLES ?? "admin").split(",").map((role) => role.trim().toLowerCase()).filter(Boolean));

/** Open-mode's synthetic administrator is not an authenticated account. */
function feedbackUser(req: FastifyRequest) {
  if (req.authSource === "open") throw Object.assign(new Error("Feedback requires sign-in to be enabled."), { statusCode: 403 });
  return currentUser(req);
}

function feedbackAdmin(req: FastifyRequest) {
  feedbackUser(req);
  requireAdmin(req);
}

function voiceAllowed(req: FastifyRequest): boolean {
  const user = feedbackUser(req);
  const roles = voiceRoles();
  return roles.has("all") || roles.has(user.role);
}

function rowOr404(id: number): FeedbackRow {
  const row = feedbackById(id);
  if (!row) throw Object.assign(new Error("Feedback report not found."), { statusCode: 404 });
  return row;
}

function publicReport(row: FeedbackRow, detail = false) {
  return {
    id: row.id, userId: row.user_id, username: row.username, source: row.source, category: row.category,
    status: row.status, message: row.message, page: row.page, createdAt: row.created_at, updatedAt: row.updated_at,
    hasAudio: !!row.media_key && !!row.audio_mime && row.audio_purged_at === null,
    hasScreenshot: !!row.media_key && !!row.screenshot_mime && !!row.has_screenshot,
    audioDurationMs: row.audio_duration_ms, audioPurgedAt: row.audio_purged_at,
    transcript: row.transcript, transcriptStatus: row.transcript_status, transcriptError: row.transcript_error,
    transcriptRetryable: row.transcript_status === "pending",
    ...(detail ? { snapshot: JSON.parse(row.snapshot), transcriptSegments: JSON.parse(row.transcript_segments) } : {}),
  };
}

function markError(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}
function requestKey(req: FastifyRequest): string | null {
  const value = req.headers["x-sonder-feedback-id"];
  if (value === undefined) return null;
  const parsed = z.string().uuid().safeParse(value);
  if (!parsed.success) throw markError(400, "The feedback draft identifier is invalid.");
  return parsed.data;
}

/** Restrict the entire streaming multipart body, also when Content-Length is absent or false. */
function limitStream() {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      if (total > MAX_UPLOAD_BYTES) return done(markError(413, "Voice feedback is too large."));
      done(null, chunk);
    },
  });
}

export function registerFeedbackRoutes(app: FastifyInstance): void {
  app.addHook("onSend", async (req, reply, payload) => {
    const route = req.routeOptions.url || req.url;
    if (route.startsWith("/api/feedback"))
      reply.header("Cache-Control", "private, no-store").header("X-Content-Type-Options", "nosniff");
    return payload;
  });

  app.get("/api/feedback/voice/config", (req) => ({ enabled: req.authSource === "open" ? false : voiceAllowed(req), maxAudioBytes: MAX_AUDIO_BYTES, maxDurationMs: 180_000 }));
  app.post("/api/feedback", (req) => {
    const user = feedbackUser(req);
    const input = textInput.parse(req.body);
    const key = requestKey(req);
    const now = Date.now();
    const { row, inserted } = sqlite.transaction(() => {
      const existing = key ? sqlite.prepare("SELECT * FROM feedback_reports WHERE user_id=? AND request_key=?").get(user.id, key) as FeedbackRow | undefined : undefined;
      if (existing) {
        if (existing.source !== "text" || existing.category !== input.category || existing.message !== input.message || existing.page !== input.page)
          throw markError(409, "This feedback draft changed. Please send it again.");
        return { row: existing, inserted: false };
      }
      const row = sqlite.prepare(`INSERT INTO feedback_reports(user_id,username,source,category,request_key,message,page,created_at,updated_at,ready_at)
        VALUES(?,?,'text',?,?,?,?,?,?,?) RETURNING *`).get(user.id, user.username, input.category, key, input.message, input.page, now, now, now) as FeedbackRow;
      return { row, inserted: true };
    }).immediate();
    if (inserted) signalFeedbackSafely((message) => app.log.warn(message));
    return { ok: true, report: { id: row.id } };
  });

  app.post("/api/feedback/voice", {
    onRequest: async (req, reply) => {
      const user = feedbackUser(req);
      if (!voiceAllowed(req)) throw markError(403, "Voice feedback is not enabled for this account.");
      const length = Number(req.headers["content-length"]);
      if (Number.isFinite(length) && length > MAX_UPLOAD_BYTES) throw markError(413, "Voice feedback is too large.");
      const key = requestKey(req);
      if (key) {
        const existing = sqlite.prepare("SELECT id,transcript_status FROM feedback_reports WHERE user_id=? AND request_key=? AND source='voice'").get(user.id, key) as { id: number; transcript_status: string } | undefined;
        if (existing) return reply.send({ ok: true, report: { id: existing.id, transcriptStatus: existing.transcript_status } });
      }
      const count = (sqlite.prepare("SELECT COUNT(*) AS n FROM feedback_reports WHERE source='voice' AND user_id=? AND created_at>?")
        .get(user.id, Date.now() - 3_600_000) as { n: number }).n;
      if (count >= 30) throw markError(429, "Too many voice notes. Please try again later.");
      if (pendingFeedbackCount() >= FEEDBACK_BACKLOG_LIMIT) throw markError(503, "Voice feedback is busy. Your draft is still on this device; try again later.");
    },
    preParsing: async (_req, _reply, payload) => {
      const limiter = limitStream();
      payload.on("error", (error) => limiter.destroy(error));
      return payload.pipe(limiter);
    },
  }, async (req) => {
    const user = feedbackUser(req);
    const key = requestKey(req);
    let audio: Buffer | null = null;
    let screenshot: Buffer | null = null;
    const fields: Record<string, string> = {};
    for await (const part of req.parts({ limits: { fileSize: MAX_AUDIO_BYTES, files: 2, fields: 5, fieldSize: MAX_SNAPSHOT_BYTES, parts: 7 } })) {
      if (part.type === "file") {
        if (part.fieldname !== "audio" && part.fieldname !== "screenshot") throw markError(400, "Unexpected attachment.");
        if ((part.fieldname === "audio" && audio) || (part.fieldname === "screenshot" && screenshot)) throw markError(400, "Duplicate attachment.");
        const limit = part.fieldname === "audio" ? MAX_AUDIO_BYTES : MAX_SCREENSHOT_BYTES;
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of part.file) {
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += b.length;
          if (size > limit) throw markError(413, "Feedback attachment is too large.");
          chunks.push(b);
        }
        if (part.file.truncated) throw markError(413, "Feedback attachment is too large.");
        if (part.fieldname === "audio") audio = Buffer.concat(chunks, size);
        else screenshot = Buffer.concat(chunks, size);
      } else {
        if (!["snapshot", "category", "page", "duration_ms", "note"].includes(part.fieldname) || part.fieldname in fields || typeof part.value !== "string")
          throw markError(400, "Unexpected feedback field.");
        if (part.valueTruncated) throw markError(413, "Feedback context is too large.");
        fields[part.fieldname] = part.value;
      }
    }
    if (!audio || audio.length < 512) throw markError(400, "The voice note is empty or too short.");
    const audioMime = sniffAudio(audio);
    if (!audioMime) throw markError(415, "The voice note has an unsupported audio format.");
    const screenshotMime = screenshot?.length ? sniffScreenshot(screenshot) : null;
    if (screenshot?.length && !screenshotMime) throw markError(415, "The screenshot has an unsupported image format.");
    const category = categories.parse(fields.category ?? "other");
    const page = feedbackPage.parse(fields.page ?? "unknown");
    const duration = z.coerce.number().int().min(0).max(180_000).parse(fields.duration_ms);
    const snapshot = sanitizeFeedbackSnapshot(fields.snapshot ?? "");
    const note = z.string().trim().max(2000).parse(fields.note ?? "");
    const mediaKey = saveFeedbackMedia(audio, audioMime as AudioMime, screenshot ?? undefined, screenshotMime as ScreenshotMime | undefined);
    try {
      const now = Date.now();
      const result = sqlite.transaction(() => {
        const existing = key ? sqlite.prepare("SELECT * FROM feedback_reports WHERE user_id=? AND request_key=? AND source='voice'").get(user.id, key) as FeedbackRow | undefined : undefined;
        if (existing) return { row: existing, inserted: false };
        const recent = (sqlite.prepare("SELECT COUNT(*) AS n FROM feedback_reports WHERE source='voice' AND user_id=? AND created_at>?")
          .get(user.id, now - 3_600_000) as { n: number }).n;
        if (recent >= 30) throw markError(429, "Too many voice notes. Please try again later.");
        if (pendingFeedbackCount() >= FEEDBACK_BACKLOG_LIMIT) throw markError(503, "Voice feedback is busy. Your draft is still on this device; try again later.");
        const row = sqlite.prepare(`INSERT INTO feedback_reports(user_id,username,source,category,request_key,message,user_note,page,snapshot,media_key,audio_mime,screenshot_mime,
          audio_duration_ms,has_screenshot,transcript_status,created_at,updated_at) VALUES(?,?,'voice',?,?,?,?,?,?,?,?,?,?,?,'pending',?,?) RETURNING *`)
          .get(user.id, user.username, category, key, note, note, page, snapshot, mediaKey, audioMime, screenshotMime, duration, screenshotMime ? 1 : 0, now, now) as FeedbackRow;
        return { row, inserted: true };
      }).immediate();
      if (!result.inserted) removeFeedbackMedia(mediaKey);
      return { ok: true, report: { id: result.row.id, transcriptStatus: result.row.transcript_status } };
    } catch (error) {
      removeFeedbackMedia(mediaKey);
      throw error;
    }
  });

  app.get("/api/feedback/mine/:id", (req) => {
    const user = feedbackUser(req);
    const row = rowOr404(idParams.parse(req.params).id);
    if (row.user_id !== user.id && user.role !== "admin") throw markError(404, "Feedback report not found.");
    return { id: row.id, status: row.status, source: row.source, transcriptStatus: row.transcript_status,
      transcript: row.transcript, transcriptError: row.transcript_error, retryable: row.transcript_status === "pending" };
  });

  app.get("/api/feedback/admin", (req) => {
    feedbackAdmin(req);
    const rows = sqlite.prepare("SELECT * FROM feedback_reports ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END,created_at DESC LIMIT 500").all() as FeedbackRow[];
    return { reports: rows.map((row) => publicReport(row)), openCount: rows.filter((row) => row.status === "open").length };
  });
  app.get("/api/feedback/admin/health", async (req) => {
    feedbackAdmin(req);
    const counts = sqlite.prepare("SELECT transcript_status AS status,COUNT(*) AS count FROM feedback_reports WHERE source='voice' GROUP BY transcript_status").all();
    const health = await probeTranscriber();
    return { configured: !!process.env.SONDER_TRANSCRIBE_TOKEN_FILE, ...health, counts, backlogLimit: FEEDBACK_BACKLOG_LIMIT, audioRetentionDays: 90 };
  });
  app.get("/api/feedback/admin/:id", (req) => {
    feedbackAdmin(req);
    return { report: publicReport(rowOr404(idParams.parse(req.params).id), true) };
  });
  app.get<{ Params: { id: string; kind: string } }>("/api/feedback/admin/:id/media/:kind", (req, reply) => {
    feedbackAdmin(req);
    const row = rowOr404(idParams.parse(req.params).id);
    const kind = z.enum(["audio", "screenshot"]).parse(req.params.kind);
    const mime = kind === "audio" ? row.audio_mime : row.screenshot_mime;
    if (!row.media_key || !mime || (kind === "audio" && row.audio_purged_at !== null) || (kind === "screenshot" && !row.has_screenshot))
      throw markError(404, "Feedback attachment not found.");
    const fd = openFeedbackMedia(row.media_key, kind, mime);
    if (fd === null) throw markError(404, "Feedback attachment not found.");
    return reply.type(mime).send(createReadStream("", { fd, autoClose: true }));
  });
  app.post("/api/feedback/admin/:id/transcribe", (req) => {
    feedbackAdmin(req);
    const row = rowOr404(idParams.parse(req.params).id);
    if (row.source !== "voice" || row.audio_purged_at !== null || !row.media_key) throw markError(409, "The voice note is unavailable.");
    if (["pending", "processing"].includes(row.transcript_status)) return { ok: true, queued: false };
    const queued = sqlite.transaction(() => {
      const current = rowOr404(row.id);
      if (["pending", "processing"].includes(current.transcript_status)) return false;
      if (pendingFeedbackCount() >= FEEDBACK_BACKLOG_LIMIT) throw markError(503, "The transcription queue is full. Try again later.");
      return !!sqlite.prepare("UPDATE feedback_reports SET transcript_status='pending',transcript_error='',transcript_attempts=0,next_attempt_at=0,updated_at=? WHERE id=? AND transcript_status IN ('done','failed')")
        .run(Date.now(), row.id).changes;
    }).immediate();
    return { ok: true, queued };
  });
  app.patch("/api/feedback/admin/:id", (req) => {
    feedbackAdmin(req);
    const row = rowOr404(idParams.parse(req.params).id);
    const { status } = z.object({ status: z.enum(["open", "resolved"]) }).parse(req.body);
    const reopening = row.status === "resolved" && status === "open";
    const changed = sqlite.prepare(`UPDATE feedback_reports SET status=?,updated_at=?,triage_status=CASE WHEN ? AND triage_status='completed' THEN 'pending' ELSE triage_status END,
      triage_claim=CASE WHEN ? AND triage_status='completed' THEN NULL ELSE triage_claim END,triage_claimed_at=CASE WHEN ? AND triage_status='completed' THEN NULL ELSE triage_claimed_at END,
      triage_dispatch=CASE WHEN ? AND triage_status='completed' THEN NULL ELSE triage_dispatch END WHERE id=? AND status=?`)
      .run(status, Date.now(), reopening ? 1 : 0, reopening ? 1 : 0, reopening ? 1 : 0, reopening ? 1 : 0, row.id, row.status);
    if (!changed.changes) throw markError(409, "The report changed. Refresh and try again.");
    if (reopening && row.ready_at) signalFeedbackSafely((message) => app.log.warn(message));
    return { ok: true };
  });
  app.delete("/api/feedback/admin/:id", (req) => {
    feedbackAdmin(req);
    const row = rowOr404(idParams.parse(req.params).id);
    if (row.media_key) removeFeedbackMedia(row.media_key);
    sqlite.prepare("DELETE FROM feedback_reports WHERE id=?").run(row.id);
    return { ok: true };
  });
}
