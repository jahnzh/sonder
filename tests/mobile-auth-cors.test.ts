import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-mobile-auth-cors-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
delete process.env.CORS_ORIGINS;
delete process.env.COOKIE_SECURE;

const { createApp } = await import("../server/app.ts");
const { sqlite } = await import("../server/db.ts");
const app = await createApp({ background: { manual: true } });

after(async () => {
  delete process.env.CORS_ORIGINS;
  await app.close();
  sqlite.close();
});

test("Bearer token login, authenticated API + media Range streaming, and logout revocation", async () => {
  // Default browser login still sets cookie and omits raw token.
  const cookieLogin = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { password: "admin-password" },
  });
  assert.equal(cookieLogin.statusCode, 200, cookieLogin.body);
  assert.ok(cookieLogin.cookies.some((c) => c.name === "sonder_session"));
  assert.equal(cookieLogin.json().token, undefined);

  // Mobile Bearer login from capacitor://localhost issues token with no Set-Cookie.
  const tokenLogin = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { origin: "capacitor://localhost" },
    payload: { password: "admin-password", token: true },
  });
  assert.equal(tokenLogin.statusCode, 200, tokenLogin.body);
  assert.equal(tokenLogin.cookies.length, 0);
  const loginBody = tokenLogin.json();
  assert.equal(loginBody.ok, true);
  assert.equal(typeof loginBody.token, "string");
  assert.equal(loginBody.token.length, 64);
  assert.ok(loginBody.expiresAt > Date.now());
  assert.deepEqual(loginBody.user, { id: 1, username: "admin", role: "admin" });
  assert.equal(tokenLogin.headers["access-control-allow-origin"], "capacitor://localhost");
  assert.equal(tokenLogin.headers["access-control-allow-credentials"], undefined);

  const token: string = loginBody.token;

  // Case-insensitive Bearer scheme works on /api/auth/status and /api/books.
  const status = await app.inject({
    method: "GET",
    url: "/api/auth/status",
    headers: { authorization: `bearer ${token}` },
  });
  assert.equal(status.statusCode, 200, status.body);
  assert.equal(status.json().authenticated, true);
  assert.equal(status.json().user.id, 1);

  const booksRes = await app.inject({
    method: "GET",
    url: "/api/books",
    headers: { authorization: `Bearer ${token}`, origin: "https://localhost" },
  });
  assert.equal(booksRes.statusCode, 200, booksRes.body);
  const books = booksRes.json();
  assert.ok(books.length > 0);
  const book = books[0];

  // POST mutation with Bearer token from mobile origin succeeds.
  const progressRes = await app.inject({
    method: "POST",
    url: "/api/progress",
    headers: { authorization: `Bearer ${token}`, origin: "capacitor://localhost" },
    payload: {
      recordingId: book.recordingId,
      trackId: book.tracks[0].id,
      position: 42,
      duration: 120,
      updatedAt: Date.now(),
    },
  });
  assert.equal(progressRes.statusCode, 200, progressRes.body);

  // Audio streaming with Range header works with Bearer auth and exposes media headers.
  const mediaRes = await app.inject({
    method: "GET",
    url: `/api/media/${encodeURIComponent(book.tracks[0].id)}`,
    headers: {
      authorization: `Bearer ${token}`,
      origin: "capacitor://localhost",
      range: "bytes=0-63",
    },
  });
  assert.equal(mediaRes.statusCode, 206, mediaRes.body);
  assert.match(String(mediaRes.headers["content-range"] ?? ""), /^bytes 0-63\/\d+$/);
  assert.equal(mediaRes.headers["x-sonder-media-source"], "server");
  assert.equal(mediaRes.headers["access-control-allow-origin"], "capacitor://localhost");
  assert.match(String(mediaRes.headers["access-control-expose-headers"] ?? ""), /X-Sonder-Media-Source/);
  assert.match(String(mediaRes.headers["access-control-expose-headers"] ?? ""), /Content-Range/);

  // Logout revokes the Bearer token.
  const logoutRes = await app.inject({
    method: "POST",
    url: "/api/auth/logout",
    headers: { authorization: `Bearer ${token}`, origin: "capacitor://localhost" },
  });
  assert.equal(logoutRes.statusCode, 200, logoutRes.body);

  // Revoked token is rejected with 401.
  const afterLogout = await app.inject({
    method: "GET",
    url: "/api/books",
    headers: { authorization: `Bearer ${token}`, origin: "capacitor://localhost" },
  });
  assert.equal(afterLogout.statusCode, 401, afterLogout.body);
  assert.equal(afterLogout.headers["access-control-allow-origin"], "capacitor://localhost");

  // Invalid token is rejected with 401.
  const invalid = await app.inject({
    method: "GET",
    url: "/api/books",
    headers: { authorization: "Bearer not-a-real-token" },
  });
  assert.equal(invalid.statusCode, 401, invalid.body);
});

test("CSRF Origin check blocks cookie + dummy Bearer token and allows valid Bearer token", async () => {
  const cookieLogin = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { password: "admin-password" },
  });
  const sessionCookie = cookieLogin.cookies.find((c) => c.name === "sonder_session")!.value;

  const books = (
    await app.inject({ method: "GET", url: "/api/books", cookies: { sonder_session: sessionCookie } })
  ).json();
  const book = books[0];
  const payload = {
    recordingId: book.recordingId,
    trackId: book.tracks[0].id,
    position: 15,
    duration: 100,
    updatedAt: Date.now(),
  };

  // Cross-origin mutation with victim cookie + dummy Bearer token must be rejected (403).
  const forgedDummyBearer = await app.inject({
    method: "POST",
    url: "/api/progress",
    cookies: { sonder_session: sessionCookie },
    headers: { origin: "https://evil.example", authorization: "Bearer fake-token" },
    payload,
  });
  assert.equal(forgedDummyBearer.statusCode, 403, forgedDummyBearer.body);

  // Cross-origin mutation with victim cookie only must be rejected (403).
  const forgedCookieOnly = await app.inject({
    method: "POST",
    url: "/api/progress",
    cookies: { sonder_session: sessionCookie },
    headers: { origin: "capacitor://localhost" },
    payload,
  });
  assert.equal(forgedCookieOnly.statusCode, 403, forgedCookieOnly.body);

  // Cross-origin login from disallowed origin is rejected (403).
  const evilLogin = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { origin: "https://evil.example" },
    payload: { password: "admin-password", token: true },
  });
  assert.equal(evilLogin.statusCode, 403, evilLogin.body);

  // Cross-origin login from allowed origin WITH an existing session cookie is rejected (403).
  const cookieCrossLogin = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    cookies: { sonder_session: sessionCookie },
    headers: { origin: "capacitor://localhost" },
    payload: { password: "admin-password", token: true },
  });
  assert.equal(cookieCrossLogin.statusCode, 403, cookieCrossLogin.body);

  // Cross-origin mutation with valid Bearer token (no cookie) succeeds.
  const tokenLogin = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { origin: "capacitor://localhost" },
    payload: { password: "admin-password", token: true },
  });
  const bearer = tokenLogin.json().token as string;
  const validCross = await app.inject({
    method: "POST",
    url: "/api/progress",
    headers: { origin: "capacitor://localhost", authorization: `Bearer ${bearer}` },
    payload,
  });
  assert.equal(validCross.statusCode, 200, validCross.body);
});

test("CORS preflight, allowed/disallowed origins, and custom CORS_ORIGINS env var", async () => {
  for (const origin of ["capacitor://localhost", "https://localhost", "http://localhost"]) {
    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/api/books",
      headers: { origin },
    });
    assert.equal(preflight.statusCode, 204, origin);
    assert.equal(preflight.headers["access-control-allow-origin"], origin);
    assert.equal(preflight.headers["access-control-allow-credentials"], undefined);
    assert.match(String(preflight.headers["vary"] ?? ""), /\bOrigin\b/i);
    const allowHeaders = String(preflight.headers["access-control-allow-headers"] ?? "");
    for (const h of [
      "Authorization",
      "Content-Type",
      "X-Sonder-User-Id",
      "X-Sonder-Device-Id",
      "X-Sonder-Feedback-Id",
      "X-Sonder-Download",
      "Range",
      "If-Range",
    ]) {
      assert.match(allowHeaders, new RegExp(h, "i"), `${origin} missing ${h}`);
    }
  }

  // Disallowed origin receives no Access-Control-Allow-Origin.
  const disallowedPreflight = await app.inject({
    method: "OPTIONS",
    url: "/api/books",
    headers: { origin: "https://evil.example" },
  });
  assert.equal(disallowedPreflight.statusCode, 204);
  assert.equal(disallowedPreflight.headers["access-control-allow-origin"], undefined);
  assert.match(String(disallowedPreflight.headers["vary"] ?? ""), /\bOrigin\b/i);

  const disallowedGet = await app.inject({
    method: "GET",
    url: "/api/health",
    headers: { origin: "https://evil.example" },
  });
  assert.equal(disallowedGet.statusCode, 200);
  assert.equal(disallowedGet.headers["access-control-allow-origin"], undefined);

  // Custom CORS_ORIGINS works and ignores wildcard '*'.
  process.env.CORS_ORIGINS = "*, https://mobile.example.test/, http://192.168.1.50:8080";
  try {
    const custom = await app.inject({
      method: "OPTIONS",
      url: "/api/books",
      headers: { origin: "https://mobile.example.test" },
    });
    assert.equal(custom.statusCode, 204);
    assert.equal(custom.headers["access-control-allow-origin"], "https://mobile.example.test");

    const stillDisallowed = await app.inject({
      method: "OPTIONS",
      url: "/api/books",
      headers: { origin: "https://other.example.test" },
    });
    assert.equal(stillDisallowed.headers["access-control-allow-origin"], undefined);
  } finally {
    delete process.env.CORS_ORIGINS;
  }
});

test("Android can fetch and confirm a map across origins without widening access", async () => {
  const url = "/api/alignments/mobile-cors-map/map";
  const requestedHeaders = "authorization,x-sonder-device-id,x-sonder-map-version,x-sonder-user-id";
  for (const origin of ["https://localhost", "capacitor://localhost", "http://localhost"]) {
    const preflight = await app.inject({
      method: "OPTIONS",
      url,
      headers: { origin, "access-control-request-method": "GET", "access-control-request-headers": requestedHeaders },
    });
    assert.equal(preflight.statusCode, 204);
    assert.equal(preflight.headers["access-control-allow-origin"], origin);
    const allowed = String(preflight.headers["access-control-allow-headers"]).toLowerCase().split(/\s*,\s*/);
    for (const header of requestedHeaders.split(",")) assert.ok(allowed.includes(header), `${origin} cannot send ${header}`);
  }
  const denied = await app.inject({
    method: "OPTIONS",
    url,
    headers: { origin: "https://untrusted.example", "access-control-request-method": "GET", "access-control-request-headers": requestedHeaders },
  });
  assert.equal(denied.headers["access-control-allow-origin"], undefined);

  const { db } = await import("../server/db.ts");
  const schema = await import("../server/schema.ts");
  const { readerFixture } = await import("./reader-fixture.ts");
  const { ebookFingerprint } = await import("../server/reader.ts");
  const { audioFingerprint } = await import("../server/alignment.ts");
  const ebook = join(temp, "media", "ebooks", "mobile-cors.epub");
  mkdirSync(join(temp, "media", "ebooks"), { recursive: true });
  writeFileSync(ebook, await readerFixture());
  db.insert(schema.works).values({ id: "mobile-cors-work", title: "Fixture", author: "A", description: "", genre: "", year: 2000 }).run();
  db.insert(schema.editions).values({ id: "mobile-cors-edition", workId: "mobile-cors-work", cover: "", narrator: "N", rating: 0, sourceLabel: "test" }).run();
  db.insert(schema.recordings).values({ id: "mobile-cors-recording", editionId: "mobile-cors-edition" }).run();
  db.insert(schema.tracks).values({ id: "mobile-cors-track", recordingId: "mobile-cors-recording", title: "Track", index: 0, duration: 60, source: ebook, sourceType: "local", chapters: [] }).run();
  db.insert(schema.ebookEditions).values({ id: "mobile-cors-ebook", workId: "mobile-cors-work", format: "epub", source: ebook }).run();
  const intervals = [{ paragraphId: "0:0", section: 0, trackId: "mobile-cors-track", start: 1, end: 3, confidence: 1 }];
  const map = {
    id: "mobile-cors-map", ebookId: "mobile-cors-ebook", recordingId: "mobile-cors-recording", status: "ready", progress: 1,
    fingerprint: await ebookFingerprint("mobile-cors-ebook"), audioFingerprint: audioFingerprint("mobile-cors-recording"),
    intervals, createdAt: 1, updatedAt: 1,
  };
  sqlite.prepare("INSERT INTO alignment_jobs(id,ebook_id,recording_id,data,updated_at) VALUES(?,?,?,?,?)")
    .run(map.id, map.ebookId, map.recordingId, JSON.stringify(map), map.updatedAt);

  const origin = "https://localhost";
  const login = await app.inject({ method: "POST", url: "/api/auth/login", headers: { origin }, payload: { password: "admin-password", token: true } });
  assert.equal(login.statusCode, 200, login.body);
  const bearer = `Bearer ${login.json().token}`;
  const headers = { origin, authorization: bearer, "x-sonder-device-id": "fixture-device-0123456789abcdef", "x-sonder-user-id": "1" };
  const first = await app.inject({ url, headers: { ...headers, "x-sonder-map-version": "full" } });
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(first.json().intervals, intervals);
  assert.match(first.json().mapVersion, /^[a-f0-9]{64}$/);
  const version = first.json().mapVersion;
  const confirmed = await app.inject({ url, headers: { ...headers, "x-sonder-map-version": version } });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  assert.deepEqual(confirmed.json(), { unchanged: version });

  for (const authorization of [undefined, "Bearer invalid-token"]) {
    const result = await app.inject({ url, headers: { origin, "x-sonder-map-version": "full", ...(authorization ? { authorization } : {}) } });
    assert.equal(result.statusCode, 401);
  }
  const untrusted = await app.inject({ url, headers: { ...headers, origin: "https://untrusted.example", "x-sonder-map-version": "full" } });
  assert.equal(untrusted.headers["access-control-allow-origin"], undefined);
});

test("X-Sonder-Device-Id header works for device-keep with Bearer auth and rejects invalid ids", async () => {
  const token = (
    await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { password: "admin-password", token: true },
    })
  ).json().token as string;
  const books = (
    await app.inject({ method: "GET", url: "/api/books", headers: { authorization: `Bearer ${token}` } })
  ).json();
  const workId = books[0].workId as string;
  const deviceId = "550e8400-e29b-41d4-a716-446655440000";

  // PUT keep with X-Sonder-Device-Id and no cookie.
  const putRes = await app.inject({
    method: "PUT",
    url: `/api/works/${encodeURIComponent(workId)}/keep`,
    headers: {
      authorization: `Bearer ${token}`,
      "x-sonder-device-id": deviceId,
      origin: "capacitor://localhost",
    },
    payload: {},
  });
  assert.equal(putRes.statusCode, 200, putRes.body);
  assert.equal(putRes.json().on, true);
  assert.equal(putRes.cookies.find((c) => c.name === "sonder_device"), undefined);

  // GET /api/device/keep returns the record for that header device id and sets no cookie.
  const listRes = await app.inject({
    method: "GET",
    url: "/api/device/keep",
    headers: { authorization: `Bearer ${token}`, "x-sonder-device-id": deviceId },
  });
  assert.equal(listRes.statusCode, 200, listRes.body);
  assert.equal(listRes.cookies.find((c) => c.name === "sonder_device"), undefined);
  assert.equal(listRes.json().records.length, 1);
  assert.equal(listRes.json().records[0].workId, workId);
  assert.equal(listRes.json().records[0].on, true);

  // DELETE keep turns it off for that device.
  const delRes = await app.inject({
    method: "DELETE",
    url: `/api/works/${encodeURIComponent(workId)}/keep`,
    headers: {
      authorization: `Bearer ${token}`,
      "x-sonder-device-id": deviceId,
      origin: "capacitor://localhost",
    },
    payload: {},
  });
  assert.equal(delRes.statusCode, 200, delRes.body);
  assert.equal(delRes.json().on, false);

  // Invalid X-Sonder-Device-Id values are rejected with 400.
  for (const bad of ["short", "bad:colon:12345678901234567890", "x".repeat(65), ""]) {
    const res = await app.inject({
      method: "GET",
      url: "/api/device/keep",
      headers: { authorization: `Bearer ${token}`, "x-sonder-device-id": bad },
    });
    assert.equal(res.statusCode, 400, `expected 400 for ${JSON.stringify(bad)}: ${res.body}`);
  }
});

test("X-Sonder-User-Id mismatch returns 409 user_mismatch with Bearer auth", async () => {
  const adminToken = (
    await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { password: "admin-password", token: true },
    })
  ).json().token as string;

  const createUserRes = await app.inject({
    method: "POST",
    url: "/api/users",
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { username: "mobileuser", password: "password123" },
  });
  assert.equal(createUserRes.statusCode, 200, createUserRes.body);
  const mobileUserId = createUserRes.json().id as number;

  const userToken = (
    await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "mobileuser", password: "password123", token: true },
    })
  ).json().token as string;

  const mismatch = await app.inject({
    method: "GET",
    url: "/api/books",
    headers: {
      authorization: `Bearer ${userToken}`,
      "x-sonder-user-id": "1",
      origin: "capacitor://localhost",
    },
  });
  assert.equal(mismatch.statusCode, 409, mismatch.body);
  assert.equal(mismatch.json().code, "user_mismatch");
  assert.equal(mismatch.headers["access-control-allow-origin"], "capacitor://localhost");

  const matching = await app.inject({
    method: "GET",
    url: "/api/books",
    headers: {
      authorization: `Bearer ${userToken}`,
      "x-sonder-user-id": String(mobileUserId),
    },
  });
  assert.equal(matching.statusCode, 200, matching.body);
});
