import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import Fastify from "fastify";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-feedback-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
process.env.SONDER_FEEDBACK_INTAKE_TOKEN_FILE = join(temp, "intake-token");
writeFileSync(process.env.SONDER_FEEDBACK_INTAKE_TOKEN_FILE, "synthetic-intake-token-12345678901234567890", { mode: 0o600 });
const { createApp } = await import("../server/app.ts");
const { sqlite } = await import("../server/db.ts");
const { claimTranscription, runTranscription, signalFeedback, transcribeFeedback, TranscriptionFailure, TRANSCRIBE_URL, TRANSCRIBE_MODEL } = await import("../server/feedback-queue.ts");
const { registerFeedbackIntake, startFeedbackIntake } = await import("../server/feedback-intake.ts");
const app = await createApp({ background: { manual: true } });
const intakeApp = Fastify();
registerFeedbackIntake(intakeApp, { requireUnix: false });
after(async () => { await intakeApp.close(); await app.close(); sqlite.close(); });

const login = async (username?: string) => {
  const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: username ? "password1" : "admin-password" } });
  assert.equal(r.statusCode, 200, r.body);
  return r.cookies[0].value;
};
const admin = await login();
assert.equal((await app.inject({ method: "POST", url: "/api/users", cookies: { sonder_session: admin }, payload: { username: "reader", password: "password1" } })).statusCode, 200);
const reader = await login("reader");
const req = async (cookie: string, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: Record<string, unknown>) =>
  await app.inject({ method, url, cookies: { sonder_session: cookie }, payload });

function multipart(fields: Record<string, string>, files: Record<string, Buffer>) {
  const boundary = "synthetic-feedback-boundary";
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  for (const [name, value] of Object.entries(files)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="ignored"\r\nContent-Type: application/octet-stream\r\n\r\n`), value, Buffer.from("\r\n"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } as Record<string, string> };
}

let textId = 0;
let voiceId = 0;
test("text feedback is authenticated, bounded, private, and signalled only after save", async () => {
  assert.equal((await app.inject({ method: "POST", url: "/api/feedback", payload: { category: "bug", page: "read", message: "test" } })).statusCode, 401);
  assert.equal((await req(reader, "POST", "/api/feedback", { category: "bug", page: "read", message: "ab" })).statusCode, 400);
  assert.equal((await req(reader, "POST", "/api/feedback", { category: "bug", page: "read", message: "x".repeat(4001) })).statusCode, 400);
  const sent = await req(reader, "POST", "/api/feedback", { category: "idea", page: "read", message: "Synthetic report" });
  assert.equal(sent.statusCode, 200, sent.body);
  assert.match(sent.headers["cache-control"]!, /no-store/);
  textId = sent.json().report.id;
  assert.equal((await req(reader, "GET", "/api/feedback/admin")).statusCode, 403);
  assert.equal((await req(admin, "GET", "/api/feedback/admin")).json().reports[0].message, "Synthetic report");
  const marker = join(temp, "db", "feedback-notify", "pending");
  const st = lstatSync(marker);
  assert.ok(st.isFile());
  assert.equal(st.nlink, 1);
  assert.equal(st.size, 0);
  assert.equal(st.mode & 0o777, 0o600);
  assert.equal(readFileSync(marker).length, 0);
  assert.equal((sqlite.prepare("SELECT ready_at IS NOT NULL AS ready FROM feedback_reports WHERE id=?").get(textId) as { ready: number }).ready, 1);
});

test("open mode reports feedback unavailable without issuing an authentication challenge", async () => {
  delete process.env.APP_PASSWORD;
  try {
    const config = await app.inject({ method: "GET", url: "/api/feedback/voice/config" });
    assert.equal(config.statusCode, 200);
    assert.equal(config.json().enabled, false);
    assert.equal((await app.inject({ method: "POST", url: "/api/feedback", payload: { category: "bug", page: "read", message: "synthetic" } })).statusCode, 403);
  } finally { process.env.APP_PASSWORD = "admin-password"; }
});

test("voice upload enforces roles and signatures, sanitizes context, and keeps private media", async () => {
  const snapshot = JSON.stringify({
    schema: 1, pressed_at: Date.now(), page: "read", viewport: { width: 300, height: 700 },
    device: { native: false, standalone: false, online: true, secret: "synthetic-secret" },
    trail: [{ t: Date.now(), type: "tap", page: "read", target: "button", text: "synthetic-private-text" }],
    recording: { started_at: Date.now(), stopped_at: Date.now(), duration_ms: 1200, mode: "toggle" },
    privateBook: "synthetic-title",
  });
  const fields = { category: "bug", page: "read", duration_ms: "1200", snapshot, note: "synthetic note" };
  const audio = Buffer.alloc(1024); Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).copy(audio);
  const invalid = multipart(fields, { audio: Buffer.alloc(1024) });
  assert.equal((await app.inject({ method: "POST", url: "/api/feedback/voice", cookies: { sonder_session: admin }, ...invalid })).statusCode, 415);
  const valid = multipart(fields, { audio });
  valid.headers["x-sonder-feedback-id"] = "c2678205-5e83-4b7c-8de2-cc415b91ecf0";
  assert.equal((await app.inject({ method: "POST", url: "/api/feedback/voice", cookies: { sonder_session: reader }, ...valid })).statusCode, 403);
  const sent = await app.inject({ method: "POST", url: "/api/feedback/voice", cookies: { sonder_session: admin }, ...valid });
  assert.equal(sent.statusCode, 200, sent.body);
  voiceId = sent.json().report.id;
  const retried = await app.inject({ method: "POST", url: "/api/feedback/voice", cookies: { sonder_session: admin }, ...valid });
  assert.equal(retried.statusCode, 200, retried.body);
  assert.equal(retried.json().report.id, voiceId, "a lost response does not create another report");
  const row = sqlite.prepare("SELECT * FROM feedback_reports WHERE id=?").get(voiceId) as { snapshot: string; media_key: string; transcript_status: string };
  assert.doesNotMatch(row.snapshot, /synthetic-secret|synthetic-private-text|synthetic-title/);
  assert.equal(row.transcript_status, "pending");
  assert.equal(lstatSync(join(temp, "media", "feedback-media", row.media_key, "audio.webm")).mode & 0o777, 0o600);
  assert.equal((await req(reader, "GET", `/api/feedback/admin/${voiceId}/media/audio`)).statusCode, 403);
  const media = await req(admin, "GET", `/api/feedback/admin/${voiceId}/media/audio`);
  assert.equal(media.statusCode, 200, media.body);
  assert.match(media.headers["cache-control"]!, /no-store/);
  assert.deepEqual(media.rawPayload, audio);
  assert.equal((await req(reader, "GET", `/api/feedback/mine/${voiceId}`)).statusCode, 404);
});

test("upload size and the verified volume are enforced before a voice note can be accepted", async () => {
  const snapshot = JSON.stringify({ schema: 1, pressed_at: Date.now(), page: "library", viewport: { width: 1, height: 1 },
    device: { native: false, standalone: false, online: true }, trail: [],
    recording: { started_at: Date.now(), stopped_at: Date.now(), duration_ms: 1200, mode: "toggle" } });
  const fields = { category: "other", page: "library", duration_ms: "1200", snapshot };
  const tooLarge = Buffer.alloc(12 * 1024 * 1024 + 1);
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).copy(tooLarge);
  const rejected = await app.inject({ method: "POST", url: "/api/feedback/voice", cookies: { sonder_session: admin }, ...multipart(fields, { audio: tooLarge }) });
  assert.equal(rejected.statusCode, 413, rejected.body);
  const audio = Buffer.alloc(1024); Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).copy(audio);
  process.env.REQUIRE_MEDIA_MOUNT = "true";
  process.env.MEDIA_VOLUME_ID = "synthetic-missing-volume";
  try {
    const unavailable = await app.inject({ method: "POST", url: "/api/feedback/voice", cookies: { sonder_session: admin }, ...multipart(fields, { audio }) });
    assert.equal(unavailable.statusCode, 503, unavailable.body);
  } finally { process.env.REQUIRE_MEDIA_MOUNT = "false"; delete process.env.MEDIA_VOLUME_ID; }
  process.env.NODE_ENV = "production";
  try {
    const bypass = await app.inject({ method: "POST", url: "/api/feedback/voice", cookies: { sonder_session: admin }, ...multipart(fields, { audio }) });
    assert.equal(bypass.statusCode, 503, bypass.body);
  } finally { process.env.NODE_ENV = "test"; }
});

test("a failed transcription preserves the report, retries later, and completes with one persistent claim", async () => {
  await runTranscription(Date.now(), async () => { throw new TranscriptionFailure("Service busy.", true); });
  const failed = sqlite.prepare("SELECT transcript_status,transcript_attempts,ready_at,next_attempt_at,message FROM feedback_reports WHERE id=?").get(voiceId) as Record<string, any>;
  assert.equal(failed.transcript_status, "pending");
  assert.equal(failed.transcript_attempts, 1);
  assert.equal(failed.ready_at, null, "retryable failure cannot be claimed before the later transcript");
  assert.ok(failed.next_attempt_at > Date.now());
  assert.equal(failed.message, "synthetic note");
  assert.equal(claimTranscription(Date.now()), null);
  const claim = claimTranscription(failed.next_attempt_at + 1);
  assert.equal(claim?.id, voiceId);
  assert.equal(claimTranscription(failed.next_attempt_at + 1), null);
  sqlite.prepare("UPDATE feedback_reports SET transcript_status='pending',transcript_claim=NULL,transcript_claimed_at=NULL,next_attempt_at=0 WHERE id=?").run(voiceId);
  await runTranscription(Date.now(), async () => ({ text: "Synthetic transcript", segments: [{ start: 0.2, end: 1, text: "Synthetic transcript" }] }));
  const done = sqlite.prepare("SELECT transcript_status,message,transcript_segments,ready_at,triage_status FROM feedback_reports WHERE id=?").get(voiceId) as Record<string, any>;
  assert.equal(done.transcript_status, "done");
  assert.ok(done.ready_at);
  assert.equal(done.triage_status, "pending");
  assert.equal(done.message, "synthetic note\n\n[Voice] Synthetic transcript");
  assert.equal(JSON.parse(done.transcript_segments)[0].start, 0.2);
});

test("shutdown leaves a transcription claim for bounded recovery instead of publishing a late result", async () => {
  sqlite.prepare("UPDATE feedback_reports SET transcript_status='pending',next_attempt_at=0 WHERE id=?").run(voiceId);
  let finish!: (result: { text: string; segments: [] }) => void;
  let stopped = false;
  const running = runTranscription(Date.now(), () => new Promise((resolve) => { finish = resolve; }), undefined, () => stopped);
  stopped = true;
  finish({ text: "should not be published", segments: [] });
  await running;
  const stranded = sqlite.prepare("SELECT transcript_status,transcript_claimed_at,transcript FROM feedback_reports WHERE id=?").get(voiceId) as { transcript_status: string; transcript_claimed_at: number; transcript: string };
  assert.equal(stranded.transcript_status, "processing");
  assert.equal(stranded.transcript, "Synthetic transcript");
  const recovered = claimTranscription(stranded.transcript_claimed_at + 10 * 60_000 + 1);
  assert.equal(recovered?.id, voiceId);
  sqlite.prepare("UPDATE feedback_reports SET transcript_status='done',transcript_claim=NULL,transcript_claimed_at=NULL WHERE id=?").run(voiceId);
});

test("intake has a separate loopback capability and never replays completed claims", async () => {
  const authorization = "Bearer synthetic-intake-token-12345678901234567890";
  const intake = async (endpoint: string, payload?: Record<string, unknown>, headers: Record<string, string> = {}) =>
    await intakeApp.inject({ method: "POST", url: `/internal/feedback/${endpoint}`, headers: { authorization, ...headers }, payload });
  assert.equal((await app.inject({ method: "POST", url: "/internal/feedback/claim" })).statusCode, 404);
  assert.equal((await app.inject({ method: "POST", url: "/internal/feedback/claim", headers: { authorization }, payload: {} })).statusCode, 404);
  assert.equal((await intake("claim", {}, { "x-forwarded-for": "127.0.0.1" })).statusCode, 403);
  const acquired = await intake("claim", {});
  assert.equal(acquired.statusCode, 200, acquired.body);
  const claim = acquired.json().claim;
  assert.equal(claim.id, textId);
  assert.equal((await intake("read", claim)).json().report.message, "Synthetic report");
  assert.equal((await intake("prepare", claim)).statusCode, 200);
  assert.equal((await intake("release", claim)).statusCode, 409);
  const assignment = { ...claim, dispatch: "dispatch:synthetic" };
  assert.equal((await intake("bind", assignment)).statusCode, 200);
  assert.equal((await intake("complete", assignment)).statusCode, 200);
  assert.equal((await intake("complete", assignment)).statusCode, 200);
  const next = (await intake("claim", {})).json().claim;
  assert.equal(next.id, voiceId, "the completed text report was not replayed");
  const audio = await intake("media", { ...next, kind: "audio" });
  assert.equal(audio.statusCode, 200, audio.body);
  assert.equal(audio.rawPayload.length, 1024);
  assert.match(audio.headers["cache-control"]!, /no-store/);
  assert.equal((await intake("prepare", next)).statusCode, 200);
  const assigned = { ...next, dispatch: "dispatch:another" };
  assert.equal((await intake("bind", assigned)).statusCode, 200);
  const evidenceDigest = "a".repeat(64);
  assert.equal((await intake("reconcile", { ...assigned, dispatch: "dispatch:wrong", outcome: "settled-without-intake", evidenceDigest })).statusCode, 409);
  assert.equal((await intake("reconcile", { ...assigned, outcome: "settled-without-intake", evidenceDigest })).statusCode, 200);
  const receipt = (await intake("receipt", { id: next.id, createdAt: next.createdAt, evidenceDigest })).json().receipt;
  assert.equal(receipt.dispatch, "dispatch:another");
  assert.equal((await req(admin, "PATCH", `/api/feedback/admin/${textId}`, { status: "resolved" })).statusCode, 200);
  assert.equal((await req(admin, "PATCH", `/api/feedback/admin/${textId}`, { status: "open" })).statusCode, 200);
  assert.equal((sqlite.prepare("SELECT triage_status FROM feedback_reports WHERE id=?").get(textId) as { triage_status: string }).triage_status, "pending");
});

test("text retries use a per-user draft key without suppressing edits or a new report", async () => {
  const key = "ad746e78-87e5-4e4f-9e32-753149eb0859";
  const payload = { category: "idea", page: "settings-page", message: "Synthetic draft" };
  const send = (cookie: string, draftKey: string, body = payload) => app.inject({
    method: "POST", url: "/api/feedback", cookies: { sonder_session: cookie }, headers: { "x-sonder-feedback-id": draftKey }, payload: body,
  });
  const first = await send(reader, key);
  const retried = await send(reader, key);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(retried.json().report.id, first.json().report.id);
  assert.equal((await send(reader, key, { ...payload, message: "Changed draft" })).statusCode, 409);
  const differentAccount = await send(admin, key);
  assert.equal(differentAccount.statusCode, 200);
  assert.notEqual(differentAccount.json().report.id, first.json().report.id);
  const newDraft = await send(reader, "f8cc95b1-66b8-425b-af5b-aad4817431ad");
  assert.equal(newDraft.statusCode, 200);
  assert.notEqual(newDraft.json().report.id, first.json().report.id);
});

test("the private transcriber request uses the agreed model and multipart contract with a synthetic token", async () => {
  const tokenFile = join(temp, "whisper-token");
  writeFileSync(tokenFile, "synthetic-whisper-token-01234567890123456789", { mode: 0o600 });
  process.env.SONDER_TRANSCRIBE_TOKEN_FILE = tokenFile;
  const row = sqlite.prepare("SELECT * FROM feedback_reports WHERE id=?").get(voiceId) as Parameters<typeof transcribeFeedback>[0];
  let called = false;
  try {
    const result = await transcribeFeedback(row, async (url, init) => {
      called = true;
      assert.equal(url, TRANSCRIBE_URL);
      assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer synthetic-whisper-token-01234567890123456789");
      const form = init?.body as FormData;
      assert.equal(form.get("model"), TRANSCRIBE_MODEL);
      assert.equal(form.get("response_format"), "verbose_json");
      assert.equal(form.get("stream"), "false");
      assert.ok(form.get("file") instanceof Blob);
      return new Response(JSON.stringify({ text: "synthetic speech", segments: [{ start: 0.2, end: 1, text: "synthetic speech" }] }), { status: 200 });
    });
    assert.equal(called, true);
    assert.equal(result.text, "synthetic speech");
    assert.deepEqual(result.segments, [{ start: 0.2, end: 1, text: "synthetic speech" }]);
  } finally { delete process.env.SONDER_TRANSCRIBE_TOKEN_FILE; }
});

test("the intake listens only on a private Unix socket when explicitly enabled", async () => {
  process.env.SONDER_FEEDBACK_INTAKE_ENABLED = "true";
  const parent = Fastify();
  try {
    await startFeedbackIntake(parent);
    const socketPath = join(temp, "db", "feedback-intake", "intake.sock");
    const st = lstatSync(socketPath);
    assert.ok(st.isSocket());
    assert.equal(st.mode & 0o777, 0o600);
    const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = httpRequest({ socketPath, path: "/internal/feedback/claim", method: "POST",
        headers: { authorization: "Bearer synthetic-intake-token-12345678901234567890", "content-type": "application/json" } }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => { body += chunk; });
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      });
      request.on("error", reject);
      request.end("{}");
    });
    assert.equal(answer.status, 200, answer.body);
  } finally {
    delete process.env.SONDER_FEEDBACK_INTAKE_ENABLED;
    await parent.close();
  }
});

test("the intake refuses to reuse the transcription credential", async () => {
  process.env.SONDER_FEEDBACK_INTAKE_ENABLED = "true";
  process.env.SONDER_TRANSCRIBE_TOKEN_FILE = process.env.SONDER_FEEDBACK_INTAKE_TOKEN_FILE;
  const parent = Fastify();
  try {
    await assert.rejects(() => startFeedbackIntake(parent), /credentials must be distinct/);
  } finally {
    delete process.env.SONDER_FEEDBACK_INTAKE_ENABLED;
    delete process.env.SONDER_TRANSCRIBE_TOKEN_FILE;
    await parent.close();
  }
});

test("a misconfigured optional intake never prevents the audiobook server from starting", async () => {
  const directory = join(temp, "db", "feedback-intake");
  rmSync(directory, { recursive: true, force: true });
  symlinkSync(temp, directory);
  process.env.SONDER_FEEDBACK_INTAKE_ENABLED = "true";
  let other: Awaited<ReturnType<typeof createApp>> | null = null;
  try {
    other = await createApp({ background: { manual: true } });
    assert.equal((await other.inject({ method: "GET", url: "/api/health" })).statusCode, 200);
  } finally {
    await other?.close();
    delete process.env.SONDER_FEEDBACK_INTAKE_ENABLED;
    unlinkSync(directory);
  }
});

test("notification refuses a symlink and never follows it", () => {
  const marker = join(temp, "db", "feedback-notify", "pending");
  const target = join(temp, "unrelated");
  writeFileSync(target, "untouched");
  if (existsSync(marker)) unlinkSync(marker);
  symlinkSync(target, marker);
  assert.throws(() => signalFeedback());
  assert.equal(readFileSync(target, "utf8"), "untouched");
  unlinkSync(marker);
});

test("notification rejects a replaced directory and does not signal the replacement", () => {
  const directory = join(temp, "db", "feedback-notify");
  const original = join(temp, "db", "feedback-notify-original");
  renameSync(directory, original);
  mkdirSync(directory, { mode: 0o700 });
  try {
    assert.throws(() => signalFeedback(), /changed identity/);
    assert.equal(existsSync(join(directory, "pending")), false);
  } finally {
    rmSync(directory, { recursive: true });
    renameSync(original, directory);
  }
});

test("browser-sized multipart voice uploads finish over HTTP and retry without duplication", async () => {
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const audio = new Uint8Array(512 * 1024);
  audio.set([0x1a, 0x45, 0xdf, 0xa3]);
  const form = new FormData();
  form.append("audio", new Blob([audio], { type: "audio/webm" }), "voice");
  form.append("snapshot", JSON.stringify({ schema: 1, pressed_at: Date.now(), page: "library",
    viewport: { width: 400, height: 700 }, device: { native: false, standalone: false, online: true }, trail: [],
    recording: { started_at: Date.now(), stopped_at: Date.now(), duration_ms: 32000, mode: "toggle" } }));
  form.append("category", "other");
  form.append("page", "library");
  form.append("duration_ms", "32000");
  const send = async () => {
    const response = await fetch(address + "/api/feedback/voice", {
      method: "POST", body: form, signal: AbortSignal.timeout(5000),
      headers: { Connection: "close", Cookie: "sonder_session=" + admin, "X-Sonder-Feedback-Id": "dea83a57-73dd-477d-9cce-3314daf07690" },
    });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return JSON.parse(body).report.id;
  };
  const first = await send();
  assert.equal(typeof first, "number");
  assert.equal(await send(), first);
});

test("chunked multipart overhead counts toward the voice upload limit", async () => {
  const { MAX_UPLOAD_BYTES } = await import("../server/feedback-media.ts");
  const address = app.server.listening ? app.listeningOrigin : await app.listen({ host: "127.0.0.1", port: 0 });
  const response = await new Promise<number>((resolve, reject) => {
    const request = httpRequest(address + "/api/feedback/voice", {
      method: "POST", signal: AbortSignal.timeout(5000),
      headers: { Cookie: "sonder_session=" + admin, "Content-Type": "multipart/form-data; boundary=bound",
        "Transfer-Encoding": "chunked", Connection: "close" },
    }, (res) => { res.resume(); resolve(res.statusCode!); });
    request.on("error", reject);
    // A long preamble should be rejected even though there are no file parts.
    request.write(Buffer.alloc(MAX_UPLOAD_BYTES + 1, 97));
    request.end("\r\n--bound--\r\n");
  });
  assert.equal(response, 413);
});
