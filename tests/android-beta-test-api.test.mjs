import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { startDisposableApi } from '../scripts/android-beta-test-api.mjs';

function request(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path, method,
      headers: { ...headers, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, res => {
      let text = '';
      res.setEncoding('utf8'); res.on('data', part => { text += part; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject); req.end(data);
  });
}

test('disposable API uses only synthetic login and bearer-authenticated fixture data', async t => {
  const api = await startDisposableApi();
  t.after(() => api.close());
  const origin = { origin: 'https://localhost' };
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
  assert.equal((await request(api.port, '/api/beta/check', { headers })).status, 200);
  assert.equal((await request(api.port, '/api/beta/redirect?port=12345', { headers: origin })).status, 401);
  assert.equal((await request(api.port, '/api/beta/redirect?port=12345', { headers })).status, 302);
  assert.equal(JSON.parse((await request(api.port, '/api/auth/status', { headers })).body).authenticated, true);
  assert.equal((await request(api.port, '/api/anything-else', { headers })).status, 404);
});
