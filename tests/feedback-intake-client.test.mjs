import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { FeedbackIntakeClient } from "../scripts/feedback-intake-client.mjs";
import { tempDir } from "./temp-dir.ts";

const assignment = { relayRunId: "relay_synthetic", runId: "run_synthetic", taskId: "task_synthetic" };

async function fixture() {
  const root = tempDir("sonder-feedback-client-");
  const socketDir = join(root, "socket");
  const receipts = join(root, "receipts");
  mkdirSync(socketDir, { mode: 0o700 });
  mkdirSync(receipts, { mode: 0o700 });
  const socketPath = join(socketDir, "intake.sock");
  const tokenPath = join(root, "token");
  const token = "synthetic-intake-token-01234567890123456789";
  writeFileSync(tokenPath, token, { mode: 0o600 });
  const claim = { id: 7, createdAt: 1234, claim: "a".repeat(64) };
  const state = { phase: "pending", dispatch: null, receipt: null, loseRecovery: false, loseClaim: false, reconciles: 0 };
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    assert.equal(req.headers.origin, undefined);
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      const body = JSON.parse(text || "{}");
      const operation = req.url.split("/").at(-1);
      const send = (value) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(value)); };
      if (operation === "claim") {
        if (state.phase !== "pending") return send({ claim: null });
        state.phase = "claimed";
        if (state.loseClaim) { req.socket.destroy(); return; }
        return send({ claim });
      }
      if (operation === "receipt") return send({ receipt: state.receipt });
      assert.deepEqual({ id: body.id, createdAt: body.createdAt, claim: body.claim }, claim);
      if (operation === "read") return send({ report: { message: "Synthetic private report" } });
      if (operation === "media") { res.end(Buffer.from("synthetic media")); return; }
      if (operation === "prepare") { state.phase = "launching"; return send({ ok: true }); }
      if (operation === "bind") { state.phase = "bound"; state.dispatch = body.dispatch; return send({ ok: true }); }
      if (operation === "complete") { state.phase = "completed"; return send({ ok: true }); }
      if (operation === "release") { state.phase = "pending"; return send({ ok: true }); }
      if (operation === "reconcile") {
        state.reconciles++;
        state.phase = "pending";
        state.receipt = { action: body.outcome, dispatch: body.dispatch || null, createdAt: 4567 };
        if (state.loseRecovery) { req.socket.destroy(); return; }
        return send({ ok: true });
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  chmodSync(socketPath, 0o600);
  const options = { socketPath, tokenPath, receiptDir: receipts };
  return { root, receipts, options, state, server, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("host intake persists private bounded claims and uses the exact admitted dispatch", async () => {
  const f = await fixture();
  try {
    let now = 1_000_000;
    const client = new FeedbackIntakeClient({ ...f.options, now: () => now });
    const { handle } = await client.claim();
    const file = join(f.receipts, `${handle}.json`);
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
    assert.equal(lstatSync(file).nlink, 1);
    assert.equal((await client.read(handle)).report.message, "Synthetic private report");
    assert.equal((await client.media(handle, "audio")).toString(), "synthetic media");
    await client.prepare(handle, assignment);
    await assert.rejects(() => client.prepare(handle, { ...assignment, taskId: "task_other" }), /assignment changed/);
    await assert.rejects(() => client.release(handle), /unprepared/);
    await assert.rejects(() => client.bind(handle, { status: "granted", dispatch: "ctx_example" }), /confirmed admission/);
    await client.bind(handle, { status: "reuse", dispatch: "ctx_example" });
    await assert.rejects(() => client.bind(handle, { status: "reuse", dispatch: "ctx_other" }), /confirmed admission/);
    await client.complete(handle);
    await client.complete(handle);
    assert.equal((await client.list())[0].phase, "completed");
    assert.equal(f.state.phase, "completed");
    assert.doesNotMatch(readFileSync(file, "utf8"), /Synthetic private report|synthetic media/);
    const original = `${f.receipts}-original`;
    renameSync(f.receipts, original);
    mkdirSync(f.receipts, { mode: 0o700 });
    try { await assert.rejects(() => client.list(), /changed identity/); }
    finally { rmSync(f.receipts, { recursive: true }); renameSync(original, f.receipts); }
    assert.equal(await client.prune(), 0);
    now += 91 * 86_400_000;
    assert.equal(await client.prune(), 1);
    assert.deepEqual(await client.list(), []);
  } finally { await f.close(); }
});

test("recovery requires exact independently verified evidence and reconciles a lost response", async () => {
  const f = await fixture();
  try {
    const client = new FeedbackIntakeClient({ ...f.options, verifyEvidence: async ({ id, createdAt, relayRunId, runId, taskId, outcome, dispatch, evidence }) => ({
      id, createdAt, relayRunId, runId, taskId, outcome,
      verified: evidence.verified, requestSettled: true, noMutationInFlight: true,
      exactWorkerExited: true, capabilityRevoked: evidence.revoked, dispatch,
    }) });
    const { handle } = await client.claim();
    await client.prepare(handle, assignment);
    await client.bind(handle, { status: "reuse", dispatch: "ctx_example" });
    await assert.rejects(() => new FeedbackIntakeClient(f.options).recover(handle, "settled-without-intake", {}), /evidence is required/);
    await assert.rejects(() => client.recover(handle, "settled-without-intake", { verified: "true", revoked: true }), /not sufficient/);
    await assert.rejects(() => client.recover(handle, "settled-without-intake", { verified: true, revoked: false }), /not sufficient/);
    assert.equal(f.state.reconciles, 0);
    f.state.loseRecovery = true;
    const evidence = { verified: true, revoked: true, synthetic: "exact worker exited" };
    await assert.rejects(() => client.recover(handle, "settled-without-intake", evidence), /not confirmed/);
    assert.equal((await client.list())[0].phase, "reconciling");
    await client.recover(handle, "settled-without-intake", evidence);
    assert.equal((await client.list())[0].phase, "recovered");
    assert.equal(f.state.reconciles, 1, "the recorded server receipt avoids a second mutation");
  } finally { await f.close(); }
});

test("unsafe credentials, symlinks and receipt exhaustion fail closed", async () => {
  const f = await fixture();
  try {
    chmodSync(f.options.tokenPath, 0o644);
    await assert.rejects(() => new FeedbackIntakeClient(f.options).claim(), /unsafe/);
    chmodSync(f.options.tokenPath, 0o600);
    const link = join(f.root, "token-link");
    symlinkSync(f.options.tokenPath, link);
    await assert.rejects(() => new FeedbackIntakeClient({ ...f.options, tokenPath: link }).claim(), /unsafe/);
    for (let i = readdirSync(f.receipts).filter((name) => name.endsWith(".json")).length; i < 128; i++)
      writeFileSync(join(f.receipts, `${i.toString(16).padStart(32, "0")}.json`), "{}", { mode: 0o600 });
    await assert.rejects(() => new FeedbackIntakeClient(f.options).claim(), /receipt limit/);
    assert.equal(f.state.phase, "pending");
  } finally { await f.close(); }
});

test("a lost claim stays fenced until the server recovery window and trusted evidence", async () => {
  const f = await fixture();
  try {
    let now = 1_000_000;
    let verified = false;
    const client = new FeedbackIntakeClient({ ...f.options, now: () => now, verifyEvidence: async ({ handle, outcome }) => ({
      handle, outcome, verified, requestSettled: true, neverLaunched: true, noMutationInFlight: true,
    }) });
    f.state.loseClaim = true;
    await assert.rejects(() => client.claim(), /not confirmed/);
    const [{ handle, phase }] = await client.list();
    assert.equal(phase, "claiming");
    await assert.rejects(() => client.abandonUnidentified(handle, { synthetic: true }), /still held/);
    now += 32 * 60_000;
    await assert.rejects(() => client.abandonUnidentified(handle, { synthetic: true }), /still held/);
    verified = true;
    await client.abandonUnidentified(handle, { synthetic: true });
    assert.equal((await client.list())[0].phase, "recovered");
  } finally { await f.close(); }
});

test("the host client interoperates with the real scoped intake using only synthetic data", async () => {
  const root = tempDir("sonder-feedback-client-server-");
  const tokenPath = join(root, "intake-token");
  const receiptDir = join(root, "receipts");
  mkdirSync(receiptDir, { mode: 0o700 });
  writeFileSync(tokenPath, "synthetic-intake-token-01234567890123456789", { mode: 0o600 });
  process.env.DATA_DIR = join(root, "db");
  process.env.MEDIA_ROOT = join(root, "media");
  process.env.REQUIRE_MEDIA_MOUNT = "false";
  process.env.NODE_ENV = "test";
  process.env.APP_PASSWORD = "synthetic-password";
  process.env.SONDER_FEEDBACK_INTAKE_ENABLED = "true";
  process.env.SONDER_FEEDBACK_INTAKE_TOKEN_FILE = tokenPath;
  const { createApp } = await import("../server/app.ts");
  const { sqlite } = await import("../server/db.ts");
  const app = await createApp({ background: { manual: true } });
  try {
    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "synthetic-password" } });
    assert.equal(login.statusCode, 200);
    const sent = await app.inject({ method: "POST", url: "/api/feedback", cookies: { sonder_session: login.cookies[0].value },
      payload: { category: "bug", page: "settings-page", message: "Synthetic private report" } });
    assert.equal(sent.statusCode, 200);
    const client = new FeedbackIntakeClient({ socketPath: join(root, "db", "feedback-intake", "intake.sock"), tokenPath, receiptDir });
    const { handle } = await client.claim();
    assert.equal((await client.read(handle)).report.message, "Synthetic private report");
    await client.prepare(handle, assignment);
    await client.bind(handle, { status: "reuse", dispatch: "ctx_synthetic" });
    await client.complete(handle);
    assert.equal(await client.claim(), null);
    const second = await app.inject({ method: "POST", url: "/api/feedback", cookies: { sonder_session: login.cookies[0].value },
      payload: { category: "idea", page: "settings-page", message: "Synthetic recovery report" } });
    assert.equal(second.statusCode, 200);
    const recovering = new FeedbackIntakeClient({ socketPath: join(root, "db", "feedback-intake", "intake.sock"), tokenPath, receiptDir,
      verifyEvidence: async (context) => ({ ...context, verified: true, requestSettled: true, neverLaunched: true }) });
    const pending = await recovering.claim();
    await recovering.prepare(pending.handle, assignment);
    await recovering.recover(pending.handle, "never-launched", { synthetic: true });
    const retried = await recovering.claim();
    assert.ok(retried);
    await recovering.release(retried.handle);
  } finally { await app.close(); sqlite.close(); }
});
