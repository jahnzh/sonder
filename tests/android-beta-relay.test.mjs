import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { startGuardedRelay } from '../scripts/android-beta-relay.mjs';

function request(port, { headers = {}, method = 'GET', path = '/asset' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => {
      let body = '';
      res.setEncoding('utf8'); res.on('data', part => { body += part; });
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject); req.end();
  });
}
function rawRequest(port, requestText) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let response = '';
    socket.setTimeout(5000, () => socket.destroy(Error('relay response timed out')));
    socket.on('connect', () => socket.write(requestText));
    socket.on('data', chunk => { response += chunk; });
    socket.on('end', () => resolve(response));
    socket.on('error', reject);
  });
}

test('only authenticated, trusted asset requests reach the loopback relay', async t => {
  const secret = randomBytes(32).toString('hex');
  let delivered = 0;
  const relay = await startGuardedRelay(secret, (_req, res) => { delivered++; res.end('fixture asset'); });
  t.after(() => new Promise(resolve => relay.close(resolve)));
  assert.equal(relay.address().address, '127.0.0.1');
  const port = relay.address().port;
  const auth = { 'x-sonder-beta-session': secret };
  const allowed = await request(port, { headers: { ...auth, origin: 'https://localhost' }, path: '/src/view.tsx?t=1' });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body, 'fixture asset');
  assert.equal(allowed.headers['cache-control'], 'no-store');
  assert.equal((await request(port, { headers: auth, method: 'HEAD' })).status, 200);
  for (const path of ['/tests/android-sign-in-token.test.ts', '/docs/android-sign-in-password.md', '/src/auth/sign-in-token.ts', '/docs/sign/in/password.md']) {
    assert.equal((await request(port, { headers: auth, path })).status, 200);
  }
  for (const options of [
    {},
    { headers: { 'x-sonder-beta-session': '0'.repeat(64) } },
    { headers: { ...auth, origin: 'https://untrusted.example' } },
    { headers: { ...auth, host: `untrusted.example:${port}` } },
    { headers: auth, method: 'POST' },
    { headers: auth, path: '/api/auth/login' },
    { headers: auth, path: '/%61pi/auth/login' },
    { headers: auth, path: '/%2e%2e/asset' },
    { headers: auth, path: '/%252e%252e/asset' },
    { headers: auth, path: '/%00asset' },
    { headers: auth, path: '/.env.local' },
    { headers: auth, path: '/@fs/app/.git/config' },
    { headers: auth, path: '/docs/private-key.md' },
    { headers: auth, path: '/docs/signing-secrets.md' },
    { headers: auth, path: '/android/release-signing-password.txt' },
    { headers: auth, path: '/android/release-signing-passphrase.json' },
    { headers: auth, path: '/docs/sign-in/signing-password.txt' },
    { headers: auth, path: '/assets/private.p12' },
    { headers: auth, path: '//untrusted.example/asset' },
  ]) {
    const denied = await request(port, options);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.includes(secret), false);
  }
  const upgrade = await rawRequest(port, `GET /socket HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nx-sonder-beta-session: ${secret}\r\n\r\n`);
  assert.match(upgrade, /^HTTP\/1\.1 403/);
  const connect = await rawRequest(port, `CONNECT example.test:443 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
  assert.match(connect, /^HTTP\/1\.1 403/);
  assert.equal(delivered, 6);
});

test('invalid capabilities and handler errors do not expose the secret', async t => {
  await assert.rejects(startGuardedRelay('invalid', () => {}));
  const secret = randomBytes(32).toString('hex');
  const relay = await startGuardedRelay(secret, () => { throw Error(secret); });
  t.after(() => new Promise(resolve => relay.close(resolve)));
  const result = await request(relay.address().port, { headers: { 'x-sonder-beta-session': secret } });
  assert.equal(result.status, 502);
  assert.equal(result.body.includes(secret), false);
});

test('the relay accepts only the explicit device-side authority after reverse mapping', async t => {
  const secret = randomBytes(32).toString('hex');
  const relay = await startGuardedRelay(secret, (_req, res) => res.end('fixture'));
  t.after(() => new Promise(resolve => relay.close(resolve)));
  const port = relay.address().port;
  const mapped = port === 45678 ? 45679 : 45678;
  relay.setDeviceAuthority(mapped);
  const auth = { 'x-sonder-beta-session': secret };
  assert.equal((await request(port, { headers: { ...auth, host: `127.0.0.1:${mapped}` } })).status, 200);
  assert.equal((await request(port, { headers: { ...auth, host: `127.0.0.1:${port}` } })).status, 403);
  assert.equal((await request(port, { headers: { ...auth, host: '127.0.0.1:1' } })).status, 403);
  assert.throws(() => relay.setDeviceAuthority(mapped));
});
