import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { startDisposableApi } from '../scripts/android-beta-test-api.mjs';

function request(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path, method,
      headers: { ...headers, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, res => {
      let text = '';
      res.setEncoding('utf8'); res.on('data', part => { text += part; });
      res.on('end', () => resolve({ status: res.statusCode, body: text, headers: res.headers }));
    });
    req.on('error', reject); req.end(data);
  });
}

test('disposable API uses only synthetic login and bearer-authenticated fixture data', async t => {
  const secret = randomBytes(32).toString('hex');
  const sessionOrigin = 'https://localhost';
  const api = await startDisposableApi({ secret, origin: sessionOrigin });
  t.after(() => api.close());
  const origin = { origin: sessionOrigin, 'x-sonder-beta-session': secret };
  assert.equal((await request(api.port, '/api/auth/login', { method: 'POST', headers: { origin: sessionOrigin },
    body: { username: 'fixture', password: 'fixture-only', token: true } })).status, 403);
  const preflight = await request(api.port, '/api/beta/check', { method: 'OPTIONS', headers: { origin: sessionOrigin,
    'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization,x-sonder-user-id' } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers['access-control-allow-headers'], /x-sonder-user-id/i);
  assert.equal((await request(api.port, '/api/beta/check', { headers: origin })).status, 401);
  assert.equal((await request(api.port, '/api/auth/login', { method: 'POST', headers: origin,
    body: { username: 'fixture', password: 'wrong', token: true } })).status, 401);
  assert.equal((await request(api.port, '/api/auth/status', { headers: { origin: 'https://untrusted.example' } })).status, 403);
  const login = await request(api.port, '/api/auth/login', { method: 'POST', headers: origin,
    body: { username: 'fixture', password: 'fixture-only', token: true } });
  assert.equal(login.status, 200);
  const token = JSON.parse(login.body).token;
  assert.equal(typeof token, 'string');
  const headers = { ...origin, authorization: `Bearer ${token}` };
  const followup = await request(api.port, '/api/beta/check', { headers: { ...headers, 'x-sonder-user-id': '7' } });
  assert.equal(followup.status, 200);
  assert.equal(JSON.parse(followup.body).userHeader, '7');
  assert.equal((await request(api.port, '/api/beta/redirect?port=12345', { headers: origin })).status, 401);
  assert.equal((await request(api.port, '/api/beta/redirect?port=12345', { headers })).status, 302);
  assert.equal(JSON.parse((await request(api.port, '/api/auth/status', { headers })).body).authenticated, true);
  assert.equal((await request(api.port, '/api/anything-else', { headers })).status, 404);
  const mapped = api.port === 45678 ? 45679 : 45678;
  api.setDeviceAuthority(mapped);
  assert.equal((await request(api.port, '/api/beta/check', { headers: { ...headers, host: `127.0.0.1:${mapped}` } })).status, 200);
  assert.equal((await request(api.port, '/api/beta/check', { headers })).status, 403);
  const mappedHeaders = { ...headers, host: `127.0.0.1:${mapped}` };
  const books = await request(api.port, '/api/books', { headers: mappedHeaders });
  const library = await request(api.port, '/api/library', { headers: mappedHeaders });
  assert.equal(books.status, 200); assert.equal(library.status, 200);
  assert.equal(JSON.parse(books.body)[0].title, 'Synthetic Fixture Book');
  assert.equal(JSON.parse(library.body)[0].workId, 'fixture-work');
  for (const source of ['auto', 'server', 'original']) {
    const location = await request(api.port, `/api/media/fixture-track/location?source=${source}`, { headers: mappedHeaders });
    assert.equal(location.status, 200);
    assert.equal(JSON.parse(location.body).source, 'server');
  }
  const sources = await request(api.port, '/api/recordings/fixture-recording/sources', { headers: mappedHeaders });
  assert.equal(sources.status, 200);
  assert.deepEqual(JSON.parse(sources.body).tracks, [{ id: 'fixture-track', server: true, original: false }]);
  const media = await request(api.port, '/api/media/fixture-track', { headers: { ...mappedHeaders, range: 'bytes=0-3' } });
  assert.equal(media.status, 206); assert.equal(media.body, 'RIFF');
  assert.match(media.headers['content-range'] ?? '', /^bytes 0-3\//);
  assert.equal((await request(api.port, '/api/media/fixture-track', { headers: { ...origin, host: `127.0.0.1:${mapped}` } })).status, 401);
  assert.equal((await request(api.port, '/api/auth/logout', { method: 'POST', headers: mappedHeaders })).status, 200);
  assert.equal((await request(api.port, '/api/beta/check', { headers: mappedHeaders })).status, 401);
  const nextLogin = await request(api.port, '/api/auth/login', { method: 'POST', headers: { ...origin, host: `127.0.0.1:${mapped}` },
    body: { username: 'fixture', password: 'fixture-only', token: true } });
  assert.equal(nextLogin.status, 200);
  assert.notEqual(JSON.parse(nextLogin.body).token, token);
});
