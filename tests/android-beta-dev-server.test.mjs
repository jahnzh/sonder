import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';
import { startPrivateDevelopment } from '../scripts/android-beta-dev-server.mjs';
import { startDisposableApi } from '../scripts/android-beta-test-api.mjs';

function request(port, path, headers = {}, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers, method }, res => {
      let body = '';
      res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject); req.end(body);
  });
}
function upgrade(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let response = '';
    socket.setTimeout(5000, () => socket.destroy(Error('upgrade timed out')));
    socket.on('connect', () => socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`));
    socket.on('data', chunk => { response += chunk; });
    socket.on('close', () => resolve(response));
    socket.on('error', reject);
  });
}

test('private Vite denies direct clients and serves authenticated edits without repo env or API proxy', async t => {
  for (const key of Object.keys(process.env)) if (key.startsWith('VITE_')) delete process.env[key];
  process.env.VITE_SONDER_ANDROID_BETA = '1';
  const base = tempDir('sonder-private-vite-');
  const root = join(base, 'app');
  const envDir = join(base, 'empty-env');
  mkdirSync(root, { mode: 0o700 });
  mkdirSync(envDir, { mode: 0o700 });
  writeFileSync(join(root, 'index.html'), '<html><body><script type="module" src="/app.js"></script></body></html>');
  writeFileSync(join(root, '.env'), 'VITE_PRIVATE_CANARY=synthetic-never-expose\n');
  const file = join(root, 'app.js');
  writeFileSync(file, 'export const message = "first-fixture"; export const hidden = import.meta.env.VITE_PRIVATE_CANARY;');
  const secret = randomBytes(32).toString('hex');
  const session = await startPrivateDevelopment({ root, emptyEnvDir: envDir, secret });
  t.after(() => session.close());
  const auth = { 'x-sonder-beta-session': secret };
  assert.equal((await request(session.vitePort, '/app.js')).status, 403);
  assert.equal((await request(session.relayPort, '/app.js')).status, 403);
  assert.equal((await request(session.relayPort, '/api/auth/login', auth)).status, 403);
  assert.equal((await request(session.vitePort, '/api/auth/login', auth)).status, 403);
  assert.equal((await request(session.relayPort, '/app.js', { ...auth, origin: 'https://untrusted.example' })).status, 403);
  assert.doesNotMatch(await upgrade(session.vitePort), /^HTTP\/1\.1 101/);
  const first = await request(session.relayPort, '/app.js', auth);
  assert.equal(first.status, 200);
  assert.match(first.body, /first-fixture/);
  assert.doesNotMatch(first.body, /synthetic-never-expose/);
  assert.match((await request(session.relayPort, '/', auth)).body, /saved files and audio are isolated to this session/i);
  const previous = JSON.parse((await request(session.relayPort, '/__sonder_beta__/revision', auth)).body).revision;
  await new Promise(resolve => setTimeout(resolve, 100));
  writeFileSync(file, 'export const message = "second-fixture";');
  const deadline = Date.now() + 10000;
  let revision = previous;
  while (revision <= previous && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
    revision = JSON.parse((await request(session.relayPort, '/__sonder_beta__/revision', auth)).body).revision;
  }
  assert.ok(revision > previous, 'an edit advances the private revision');
  const second = await request(session.relayPort, '/app.js', auth);
  assert.equal(second.status, 200);
  assert.match(second.body, /second-fixture/);
  writeFileSync(join(root, 'index.html'), '<html><main>missing body</main></html>');
  assert.notEqual((await request(session.relayPort, '/', auth)).status, 200);
});


test('one mapped relay authenticates assets and routes a separate disposable API', async t => {
  for (const key of Object.keys(process.env)) if (key.startsWith('VITE_')) delete process.env[key];
  process.env.VITE_SONDER_ANDROID_BETA = '1';
  const base = tempDir('sonder-private-multiplex-');
  const root = join(base, 'app'), envDir = join(base, 'empty-env');
  mkdirSync(root, { mode: 0o700 }); mkdirSync(envDir, { mode: 0o700 });
  writeFileSync(join(root, 'index.html'), '<html><body>fixture</body></html>');
  const secret = randomBytes(32).toString('hex');
  const api = await startDisposableApi({ secret, origin: 'https://localhost' });
  const session = await startPrivateDevelopment({ root, emptyEnvDir: envDir, secret, apiPort: api.port });
  t.after(async () => { await session.close(); await api.close(); });
  const devicePort = session.relayPort === 45678 ? 45679 : 45678;
  session.setDeviceAuthority(devicePort);
  const authority = { host: `127.0.0.1:${devicePort}` };
  const auth = { ...authority, origin: 'https://localhost', 'x-sonder-beta-session': secret };
  const loginBody = JSON.stringify({ username: 'fixture', password: 'fixture-only', token: true });
  const loginHeaders = { ...auth, 'content-type': 'application/json', 'content-length': Buffer.byteLength(loginBody) };
  assert.equal((await request(session.relayPort, '/api/auth/login', { ...authority, 'content-type': 'application/json', 'content-length': Buffer.byteLength(loginBody) }, { method: 'POST', body: loginBody })).status, 403);
  assert.equal((await request(session.relayPort, '/api/auth/login', { ...loginHeaders, host: `127.0.0.1:${session.relayPort}` }, { method: 'POST', body: loginBody })).status, 403);
  assert.equal((await request(session.relayPort, '/', auth)).status, 200);
  const login = await request(session.relayPort, '/api/auth/login', loginHeaders, { method: 'POST', body: loginBody });
  assert.equal(login.status, 200);
  const token = JSON.parse(login.body).token;
  const user = { ...auth, authorization: `Bearer ${token}`, 'x-sonder-user-id': '7' };
  const check = await request(session.relayPort, '/api/beta/check', user);
  assert.equal(check.status, 200);
  assert.equal(JSON.parse(check.body).userHeader, '7');
  const media = await request(session.relayPort, '/api/media/fixture-track', { ...user, range: 'bytes=0-3' });
  assert.equal(media.status, 206); assert.equal(media.body, 'RIFF');
  assert.match(media.headers['content-range'] ?? '', /^bytes 0-3\//);
  const slow = http.request({ host: '127.0.0.1', port: session.relayPort,
    path: '/api/media/fixture-track?source=server&delay=1', headers: { ...user, range: 'bytes=0-0' } });
  slow.on('error', () => {}); slow.end();
  t.after(() => slow.destroy());
  let metrics;
  for (let attempt = 0; attempt < 50; attempt++) {
    const reply = await request(session.relayPort, '/api/beta/metrics', user);
    if (reply.status === 200) metrics = JSON.parse(reply.body);
    if (metrics?.started === 1) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(metrics?.started, 1);
  slow.destroy();
  for (let attempt = 0; attempt < 50; attempt++) {
    metrics = JSON.parse((await request(session.relayPort, '/api/beta/metrics', user)).body);
    if (metrics.aborted === 1) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(metrics.aborted, 1);
  const preflight = await request(session.relayPort, '/api/beta/check', { ...auth,
    'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization,x-sonder-user-id' }, { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers['access-control-allow-headers'] ?? '', /x-sonder-user-id/i);
  assert.equal((await request(session.relayPort, '/api/beta/check', user, { method: 'TRACE' })).status, 403);
  const oversized = 'x'.repeat(65537);
  assert.equal((await request(session.relayPort, '/api/auth/login', { ...auth, 'content-length': Buffer.byteLength(oversized) }, { method: 'POST', body: oversized })).status, 403);
  assert.equal((await request(session.relayPort, '/api/beta/redirect?port=12345', user)).status, 502);
  assert.equal((await request(session.relayPort, '/api/%2e%2e/private', user)).status, 403);
  assert.equal((await request(api.port, '/api/beta/check')).status, 403);
});
