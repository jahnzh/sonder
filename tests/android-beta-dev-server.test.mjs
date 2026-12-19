import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';
import { startPrivateDevelopment } from '../scripts/android-beta-dev-server.mjs';

function request(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers }, res => {
      let body = '';
      res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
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
  assert.match((await request(session.relayPort, '/', auth)).body, /offline files and native audio are unavailable/i);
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
