import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const root = tempDir("sonder-android-update-api-");
process.env.DATA_DIR = join(root, "db");
process.env.MEDIA_ROOT = join(root, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "android-test-password";
process.env.SONDER_ANDROID_UPDATES_DIR = join(root, "updates");
const { createApp } = await import("../server/app.ts");
const { sqlite } = await import("../server/db.ts");
const app = await createApp();
after(async () => { await app.close(); sqlite.close(); });
const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "android-test-password" } });
assert.equal(login.statusCode, 200);
const cookies = { sonder_session: login.cookies[0].value };
const make = (channel: "stable" | "beta", contents: string, versionCode: number) => {
  const dir = join(root, "updates", channel); mkdirSync(dir, { recursive: true });
  const bytes = Buffer.from(contents), sha256 = createHash("sha256").update(bytes).digest("hex");
  const metadata = { available: true, channel, packageName: channel === "stable" ? "no.pecori.sonder" : "no.pecori.sonder.beta",
    versionCode, versionName: `1.0.${versionCode}`, size: bytes.length, sha256 };
  writeFileSync(join(dir, `${sha256}.apk`), bytes);
  writeFileSync(join(dir, "latest.json"), JSON.stringify(metadata));
  return { metadata, bytes, dir };
};

test("metadata and APK bytes require a signed-in session for both channels", async () => {
  for (const channel of ["stable", "beta"] as const) {
    const { metadata, bytes } = make(channel, `${channel} bytes`, 37);
    const url = `/api/app/android/updates/${channel}`;
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: `${url}/${metadata.sha256}.apk` })).statusCode, 401);
    const meta = await app.inject({ method: "GET", url, cookies });
    assert.deepEqual(meta.json(), metadata);
    assert.equal(meta.headers["cache-control"], "no-store");
    const file = await app.inject({ method: "GET", url: `${url}/${metadata.sha256}.apk`, cookies });
    assert.equal(file.statusCode, 200);
    assert.equal(file.headers["content-length"], String(bytes.length));
    assert.deepEqual(file.rawPayload, bytes);
    const head = await app.inject({ method: "HEAD", url: `${url}/${metadata.sha256}.apk`, cookies });
    assert.equal(head.statusCode, 200);
    assert.equal(head.rawPayload.length, 0);
  }
});

test("native bearer authentication grants the update metadata and download", async () => {
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "android-test-password", token: true } });
  assert.equal(login.statusCode, 200);
  const token = login.json().token as string;
  const fixture = make("beta", "bearer fixture bytes", 38);
  const url = `/api/app/android/updates/beta/${fixture.metadata.sha256}.apk`;
  assert.equal((await app.inject({ method: "GET", url, headers: { authorization: "Bearer invalid" } })).statusCode, 401);
  const headers = { authorization: `Bearer ${token}` };
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/app/android/updates/beta", headers })).json(), fixture.metadata);
  const download = await app.inject({ method: "GET", url, headers });
  assert.equal(download.statusCode, 200);
  assert.deepEqual(download.rawPayload, fixture.bytes);
});

test("a channel cannot fetch another channel, a replaced release or a missing/corrupt-sized file", async () => {
  const old = make("stable", "first stable", 40);
  const current = make("stable", "new stable", 41);
  const beta = make("beta", "new beta", 36);
  const get = (url: string) => app.inject({ method: "GET", url, cookies });
  assert.equal((await get(`/api/app/android/updates/stable/${old.metadata.sha256}.apk`)).statusCode, 404);
  assert.equal((await get(`/api/app/android/updates/stable/${beta.metadata.sha256}.apk`)).statusCode, 404);
  assert.equal((await get("/api/app/android/updates/unknown")).statusCode, 404);
  writeFileSync(join(current.dir, `${current.metadata.sha256}.apk`), "bad");
  assert.equal((await get(`/api/app/android/updates/stable/${current.metadata.sha256}.apk`)).statusCode, 503);
  rmSync(join(current.dir, `${current.metadata.sha256}.apk`));
  assert.equal((await get(`/api/app/android/updates/stable/${current.metadata.sha256}.apk`)).statusCode, 503);
  writeFileSync(join(current.dir, "latest.json"), JSON.stringify({ ...current.metadata, channel: "beta" }));
  assert.deepEqual((await get("/api/app/android/updates/stable")).json(), { available: false });
});

test("a missing current APK is retryable and the same digest works after restoration", async () => {
  for (const channel of ["stable", "beta"] as const) {
    const current = make(channel, `${channel} temporarily missing`, 43);
    const file = join(current.dir, `${current.metadata.sha256}.apk`);
    const url = `/api/app/android/updates/${channel}/${current.metadata.sha256}.apk`;
    rmSync(file);
    for (const method of ["GET", "HEAD"] as const) {
      const unavailable = await app.inject({ method, url, cookies });
      assert.equal(unavailable.statusCode, 503, `${channel} ${method} must remain retryable`);
      assert.equal(unavailable.headers["cache-control"], "no-store");
    }
    assert.deepEqual((await app.inject({ method: "GET", url: `/api/app/android/updates/${channel}`, cookies })).json(), current.metadata);
    writeFileSync(file, current.bytes);
    const restored = await app.inject({ method: "GET", url, cookies });
    assert.equal(restored.statusCode, 200);
    assert.deepEqual(restored.rawPayload, current.bytes);
    const head = await app.inject({ method: "HEAD", url, cookies });
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers["content-length"], String(current.bytes.length));
    make(channel, `${channel} replacement`, 44);
    for (const method of ["GET", "HEAD"] as const) {
      const superseded = await app.inject({ method, url, cookies });
      assert.equal(superseded.statusCode, 404, `${channel} ${method} must still reject a replaced digest`);
    }
  }
});


test("open server mode never exposes the authenticated update channel", async () => {
  const original = process.env.APP_PASSWORD;
  delete process.env.APP_PASSWORD;
  try {
    assert.equal((await app.inject({ method: "GET", url: "/api/app/android/updates/stable" })).statusCode, 401);
    const digest = "aa".repeat(32);
    assert.equal((await app.inject({ method: "GET", url: `/api/app/android/updates/stable/${digest}.apk` })).statusCode, 401);
  } finally {
    process.env.APP_PASSWORD = original;
  }
});

test("legacy download resolves through the stable manifest even if its mirror is stale", async () => {
  const previous = join(root, "db", "sonder-android.apk");
  writeFileSync(previous, "older legacy APK");
  const current = make("stable", "new stable package", 42);
  const legacy = await app.inject({ method: "GET", url: "/api/app/android.apk", cookies });
  assert.equal(legacy.statusCode, 200);
  assert.deepEqual(legacy.rawPayload, current.bytes);
  const metadata = await app.inject({ method: "GET", url: "/api/app/android", cookies });
  assert.equal(metadata.json().size, current.metadata.size);
  writeFileSync(join(current.dir, "latest.json"), "malformed");
  assert.equal((await app.inject({ method: "GET", url: "/api/app/android.apk", cookies })).statusCode, 404);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/app/android", cookies })).json(), { available: false });
});
