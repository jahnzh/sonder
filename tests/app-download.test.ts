import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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
const app = await createApp();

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
