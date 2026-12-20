import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const root = tempDir("sonder-feedback-release-");
process.env.DATA_DIR = join(root, "data");
process.env.MEDIA_ROOT = join(root, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "synthetic-admin-password";
process.env.SONDER_FEEDBACK_VOICE_ROLES = "admin,user";
process.env.SONDER_FEEDBACK_INTAKE_ENABLED = "false";
delete process.env.SONDER_TRANSCRIBE_TOKEN_FILE;
const { createApp } = await import("../server/app.ts");
const { sqlite } = await import("../server/db.ts");
// Exercise the production SPA fallback even when this checkout has no build.
const cwd = process.cwd();
mkdirSync(join(root, "dist"));
writeFileSync(join(root, "dist", "index.html"), "<title>Synthetic app</title>");
process.chdir(root);
const app = await createApp({ background: { manual: true } }).finally(() => process.chdir(cwd));
after(async () => { await app.close(); sqlite.close(); });

test("the public SPA never handles private feedback intake paths", async () => {
  assert.equal((await app.inject({ method: "GET", url: "/settings" })).statusCode, 200);
  for (const url of ["/internal/feedback", "/internal/feedback?check=1", "/internal/feedback/claim"]) {
    for (const method of ["GET", "POST"] as const) {
      const response = await app.inject({ method, url });
      assert.equal(response.statusCode, 404, method + " " + url);
      assert.deepEqual(response.json(), { error: "Not found" });
    }
  }
});

test("signed-in user text and synthetic audio appear in the private administrator inbox", async () => {
  const adminLogin = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "synthetic-admin-password" } });
  assert.equal(adminLogin.statusCode, 200);
  const admin = adminLogin.cookies[0].value;
  const created = await app.inject({ method: "POST", url: "/api/users", cookies: { sonder_session: admin },
    payload: { username: "synthetic-reader", password: "synthetic-reader-password" } });
  assert.equal(created.statusCode, 200);
  const userLogin = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "synthetic-reader", password: "synthetic-reader-password" } });
  assert.equal(userLogin.statusCode, 200);
  const user = userLogin.cookies[0].value;
  const cookies = { sonder_session: user };
  assert.equal((await app.inject({ method: "GET", url: "/api/feedback/voice/config", cookies })).json().enabled, true);
  assert.equal((await app.inject({ method: "POST", url: "/api/feedback", payload: { category: "bug", page: "settings", message: "Synthetic feedback" } })).statusCode, 401);

  const text = await app.inject({ method: "POST", url: "/api/feedback", cookies,
    payload: { category: "idea", page: "settings", message: "Synthetic feedback" } });
  assert.equal(text.statusCode, 200, text.body);
  const audio = Buffer.alloc(1024, 7);
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).copy(audio);
  const now = Date.now();
  const snapshot = JSON.stringify({ schema: 1, pressed_at: now, page: "settings", viewport: { width: 390, height: 844 },
    device: { native: false, standalone: false, online: true }, trail: [],
    recording: { started_at: now, stopped_at: now + 1000, duration_ms: 1000, mode: "toggle" } });
  const boundary = "synthetic-release-boundary";
  const field = (name: string, value: string) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  const body = Buffer.concat([field("category", "bug"), field("page", "settings"), field("duration_ms", "1000"), field("snapshot", snapshot),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="synthetic.webm"\r\nContent-Type: audio/webm\r\n\r\n`),
    audio, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const voice = await app.inject({ method: "POST", url: "/api/feedback/voice", cookies,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` }, payload: body });
  assert.equal(voice.statusCode, 200, voice.body);
  const voiceId = voice.json().report.id;

  const denied = await app.inject({ method: "GET", url: "/api/feedback/admin", cookies });
  assert.equal(denied.statusCode, 403);
  const inbox = await app.inject({ method: "GET", url: "/api/feedback/admin", cookies: { sonder_session: admin } });
  assert.equal(inbox.statusCode, 200);
  const reports = inbox.json().reports as { id: number; source: string; message: string; hasAudio: boolean; transcriptStatus: string }[];
  assert.ok(reports.some((report) => report.id === text.json().report.id && report.source === "text" && report.message === "Synthetic feedback"));
  assert.ok(reports.some((report) => report.id === voiceId && report.source === "voice" && report.hasAudio && report.transcriptStatus === "pending"));
  const attachment = await app.inject({ method: "GET", url: `/api/feedback/admin/${voiceId}/media/audio`, cookies: { sonder_session: admin } });
  assert.equal(attachment.statusCode, 200);
  assert.deepEqual(attachment.rawPayload, audio);
  assert.match(attachment.headers["cache-control"]!, /no-store/);
});
