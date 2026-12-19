import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import type { EventEmitter } from "node:events";
import { get, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-app-download-");
const dbDir = join(temp, "db");
process.env.DATA_DIR = dbDir;
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
delete process.env.SONDER_ANDROID_APK_PATH;

const { createApp } = await import("../server/app.ts");
const { sqlite } = await import("../server/db.ts");
let afterApkOpen: ((file: FileHandle) => Promise<void>) | null = null;
let onDownloadRequest: ((request: IncomingMessage) => void) | null = null;
// FileHandle emits close, though the Node typings do not yet declare that event.
const onFileClose = (file: FileHandle, listener: () => void) => (file as unknown as EventEmitter).once("close", listener);
const app = await createApp({
  openAndroidApk: async (path) => {
    const file = await open(path, "r");
    try {
      await afterApkOpen?.(file);
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  },
});
app.addHook("onRequest", (request, _reply, done) => {
  if (request.url === "/api/app/android.apk") onDownloadRequest?.(request.raw);
  done();
});

after(async () => {
  delete process.env.SONDER_ANDROID_APK_PATH;
  await app.close();
  sqlite.close();
});

async function login(username: string | undefined, password: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username, password },
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.cookies[0].value;
}

const adminCookie = await login(undefined, "admin-password");
{
  const created = await app.inject({
    method: "POST",
    url: "/api/users",
    cookies: { sonder_session: adminCookie },
    payload: { username: "listener", password: "password1" },
  });
  assert.equal(created.statusCode, 200, created.body);
}
const userCookie = await login("listener", "password1");
let localAddress: string | undefined;
async function listeningAddress() {
  return localAddress ??= await app.listen({ host: "127.0.0.1", port: 0 });
}

test("unauthenticated requests to Android APK endpoints return 401", async () => {
  const meta = await app.inject({ method: "GET", url: "/api/app/android" });
  assert.equal(meta.statusCode, 401);

  const file = await app.inject({ method: "GET", url: "/api/app/android.apk" });
  assert.equal(file.statusCode, 401);

  const head = await app.inject({ method: "HEAD", url: "/api/app/android.apk" });
  assert.equal(head.statusCode, 401);
});

test("missing APK file returns available: false and 404 on download", async () => {
  const meta = await app.inject({
    method: "GET",
    url: "/api/app/android",
    cookies: { sonder_session: adminCookie },
  });
  assert.equal(meta.statusCode, 200);
  assert.deepEqual(meta.json(), { available: false });

  const file = await app.inject({
    method: "GET",
    url: "/api/app/android.apk",
    cookies: { sonder_session: adminCookie },
  });
  assert.equal(file.statusCode, 404);
  assert.deepEqual(file.json(), {
    error: "Android app package is not available on this server.",
  });
});

test("directory at configured APK path is treated as unavailable", async (t) => {
  const dirPath = join(temp, "not-a-file.apk");
  mkdirSync(dirPath, { recursive: true });
  process.env.SONDER_ANDROID_APK_PATH = dirPath;
  t.after(() => {
    delete process.env.SONDER_ANDROID_APK_PATH;
    rmSync(dirPath, { recursive: true, force: true });
  });

  const meta = await app.inject({
    method: "GET",
    url: "/api/app/android",
    cookies: { sonder_session: adminCookie },
  });
  assert.equal(meta.statusCode, 200);
  assert.deepEqual(meta.json(), { available: false });

  const file = await app.inject({
    method: "GET",
    url: "/api/app/android.apk",
    cookies: { sonder_session: adminCookie },
  });
  assert.equal(file.statusCode, 404);
});

test("present APK in DATA_DIR serves metadata, bytes, headers, and HEAD for admin and non-admin", async (t) => {
  const apkPath = join(dbDir, "sonder-android.apk");
  const payload = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x11, 0x22]);
  writeFileSync(apkPath, payload);
  t.after(() => {
    rmSync(apkPath, { force: true });
  });
  const stat = statSync(apkPath);

  for (const [label, cookie] of [
    ["admin", adminCookie],
    ["non-admin", userCookie],
  ] as const) {
    const meta = await app.inject({
      method: "GET",
      url: "/api/app/android",
      cookies: { sonder_session: cookie },
    });
    assert.equal(meta.statusCode, 200, `${label} metadata`);
    assert.deepEqual(meta.json(), {
      available: true,
      filename: "sonder-android.apk",
      size: payload.length,
      updatedAt: stat.mtime.toISOString(),
    });

    const file = await app.inject({
      method: "GET",
      url: "/api/app/android.apk",
      cookies: { sonder_session: cookie },
    });
    assert.equal(file.statusCode, 200, `${label} download`);
    assert.equal(file.headers["content-type"], "application/vnd.android.package-archive");
    assert.equal(file.headers["content-disposition"], 'attachment; filename="sonder-android.apk"');
    assert.equal(file.headers["content-length"], String(payload.length));
    assert.equal(file.headers["cache-control"], "no-store");
    assert.deepEqual(file.rawPayload, payload);

    const head = await app.inject({
      method: "HEAD",
      url: "/api/app/android.apk",
      cookies: { sonder_session: cookie },
    });
    assert.equal(head.statusCode, 200, `${label} HEAD`);
    assert.equal(head.headers["content-type"], "application/vnd.android.package-archive");
    assert.equal(head.headers["content-disposition"], 'attachment; filename="sonder-android.apk"');
    assert.equal(head.headers["content-length"], String(payload.length));
    assert.equal(head.headers["cache-control"], "no-store");
    assert.equal(head.rawPayload.length, 0);
  }
});

test("SONDER_ANDROID_APK_PATH overrides the default DATA_DIR path", async (t) => {
  const customPath = join(temp, "custom-release.apk");
  const payload = Buffer.from("custom-apk-bytes");
  writeFileSync(customPath, payload);
  process.env.SONDER_ANDROID_APK_PATH = `  ${customPath}  `;
  t.after(() => {
    delete process.env.SONDER_ANDROID_APK_PATH;
    rmSync(customPath, { force: true });
  });

  const meta = await app.inject({
    method: "GET",
    url: "/api/app/android",
    cookies: { sonder_session: userCookie },
  });
  assert.equal(meta.statusCode, 200);
  assert.equal(meta.json().available, true);
  assert.equal(meta.json().size, payload.length);

  const file = await app.inject({
    method: "GET",
    url: "/api/app/android.apk",
    cookies: { sonder_session: userCookie },
  });
  assert.equal(file.statusCode, 200);
  assert.deepEqual(file.rawPayload, payload);
});

for (const method of ["GET", "HEAD"] as const) {
  test(`${method} uses one opened APK when the path is replaced`, { timeout: 5000 }, async (t) => {
    const path = join(temp, `replace-${method}.apk`);
    const replacement = `${path}.new`;
    const oldBytes = Buffer.from("the original APK");
    const newBytes = Buffer.from("the replacement APK has a different length");
    writeFileSync(path, oldBytes);
    writeFileSync(replacement, newBytes);
    process.env.SONDER_ANDROID_APK_PATH = path;
    let opened = false;
    let closed!: () => void;
    const fileClosed = new Promise<void>((resolve) => { closed = resolve; });
    afterApkOpen = async (file) => {
      afterApkOpen = null;
      opened = true;
      onFileClose(file, closed);
      renameSync(replacement, path);
    };
    t.after(() => {
      afterApkOpen = null;
      delete process.env.SONDER_ANDROID_APK_PATH;
      rmSync(path, { force: true });
      rmSync(replacement, { force: true });
    });

    const response = await app.inject({ method, url: "/api/app/android.apk", cookies: { sonder_session: userCookie } });
    assert.ok(opened, "the replacement happened after the APK was opened");
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["content-length"], String(oldBytes.length));
    assert.deepEqual(response.rawPayload, method === "GET" ? oldBytes : Buffer.alloc(0));
    await fileClosed;

    const next = await app.inject({ method: "GET", url: "/api/app/android.apk", cookies: { sonder_session: userCookie } });
    assert.equal(next.headers["content-length"], String(newBytes.length));
    assert.deepEqual(next.rawPayload, newBytes);
  });
}

test("an in-progress download keeps reading the original APK after replacement", { timeout: 5000 }, async (t) => {
  const path = join(temp, "in-progress.apk");
  const replacement = `${path}.new`;
  const oldBytes = Buffer.alloc(512 * 1024, 0x31);
  const newBytes = Buffer.from("a different replacement APK");
  writeFileSync(path, oldBytes);
  writeFileSync(replacement, newBytes);
  process.env.SONDER_ANDROID_APK_PATH = path;
  t.after(() => {
    delete process.env.SONDER_ANDROID_APK_PATH;
    rmSync(path, { force: true });
    rmSync(replacement, { force: true });
  });
  const address = await listeningAddress();
  let replaced = false;
  const bytes = await new Promise<Buffer>((resolve, reject) => {
    const request = get(`${address}/api/app/android.apk`, { headers: { cookie: `sonder_session=${userCookie}` } }, (response) => {
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["content-length"], String(oldBytes.length));
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        if (!replaced) {
          renameSync(replacement, path);
          replaced = true;
        }
      });
      response.once("end", () => resolve(Buffer.concat(chunks)));
      response.once("error", reject);
    });
    request.once("error", reject);
  });
  assert.equal(replaced, true);
  assert.deepEqual(bytes, oldBytes);
  const next = await app.inject({ method: "GET", url: "/api/app/android.apk", cookies: { sonder_session: userCookie } });
  assert.deepEqual(next.rawPayload, newBytes);
});

test("a stream read failure closes the opened APK and returns an error", { timeout: 5000 }, async (t) => {
  const path = join(temp, "unreadable-stream.apk");
  writeFileSync(path, Buffer.alloc(4096));
  process.env.SONDER_ANDROID_APK_PATH = path;
  let closed!: () => void;
  const fileClosed = new Promise<void>((resolve) => { closed = resolve; });
  afterApkOpen = async (file) => {
    afterApkOpen = null;
    onFileClose(file, closed);
    const broken = new Readable({
      read() { this.destroy(new Error("test APK read failure")); },
      destroy(error, callback) {
        file.close().then(() => callback(error), (closeError) => callback(closeError));
      },
    });
    Object.defineProperty(file, "createReadStream", { value: () => broken });
  };
  t.after(() => {
    afterApkOpen = null;
    delete process.env.SONDER_ANDROID_APK_PATH;
    rmSync(path, { force: true });
  });
  const response = await app.inject({ method: "GET", url: "/api/app/android.apk", cookies: { sonder_session: userCookie } });
  assert.equal(response.statusCode, 500);
  await fileClosed;
});

test("aborting a slow download closes its stream and opened file", { timeout: 5000 }, async (t) => {
  const path = join(temp, "slow.apk");
  writeFileSync(path, Buffer.alloc(4096));
  process.env.SONDER_ANDROID_APK_PATH = path;
  let slow: Readable | undefined;
  let closed!: () => void;
  const fileClosed = new Promise<void>((resolve) => { closed = resolve; });
  afterApkOpen = async (file) => {
    afterApkOpen = null;
    onFileClose(file, closed);
    let sent = false;
    slow = new Readable({
      read() {
        if (!sent) { sent = true; this.push(Buffer.alloc(1024)); }
      },
      destroy(error, callback) {
        file.close().then(() => callback(error), (closeError) => callback(closeError));
      },
    });
    Object.defineProperty(file, "createReadStream", { value: () => slow });
  };
  t.after(() => {
    afterApkOpen = null;
    slow?.destroy();
    delete process.env.SONDER_ANDROID_APK_PATH;
    rmSync(path, { force: true });
  });
  const address = await listeningAddress();
  await new Promise<void>((resolve, reject) => {
    const request = get(`${address}/api/app/android.apk`, { headers: { cookie: `sonder_session=${userCookie}` } }, (response) => {
      if (response.statusCode !== 200) return reject(new Error(`Unexpected status ${response.statusCode}`));
      response.once("data", () => { response.destroy(); resolve(); });
      response.once("error", reject);
    });
    request.once("error", reject);
  });
  await fileClosed;
  assert.equal(slow?.destroyed, true);
});

test("an abort while the APK is opening closes the file before any stream starts", { timeout: 5000 }, async (t) => {
  const path = join(temp, "slow-open.apk");
  writeFileSync(path, Buffer.alloc(4096));
  process.env.SONDER_ANDROID_APK_PATH = path;
  let opened!: () => void;
  let release!: () => void;
  let aborted!: () => void;
  let closed!: () => void;
  const fileOpened = new Promise<void>((resolve) => { opened = resolve; });
  const releaseOpen = new Promise<void>((resolve) => { release = resolve; });
  const requestAborted = new Promise<void>((resolve) => { aborted = resolve; });
  const fileClosed = new Promise<void>((resolve) => { closed = resolve; });
  let streamStarted = false;
  afterApkOpen = async (file) => {
    afterApkOpen = null;
    onFileClose(file, closed);
    const createStream = file.createReadStream.bind(file);
    Object.defineProperty(file, "createReadStream", { value: () => { streamStarted = true; return createStream(); } });
    opened();
    await releaseOpen;
  };
  onDownloadRequest = (request) => request.once("aborted", aborted);
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  const request = get(`http://127.0.0.1:${address.port}/api/app/android.apk`, { headers: { cookie: `sonder_session=${userCookie}` } });
  request.on("error", () => {}); // The client intentionally closes the socket.
  t.after(() => {
    release();
    request.destroy();
    afterApkOpen = null;
    onDownloadRequest = null;
    delete process.env.SONDER_ANDROID_APK_PATH;
    rmSync(path, { force: true });
  });
  await fileOpened;
  request.destroy();
  await requestAborted;
  release();
  await fileClosed;
  assert.equal(streamStarted, false);
});
