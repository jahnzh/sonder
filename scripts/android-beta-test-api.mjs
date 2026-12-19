// Disposable loopback API for live beta development. It never opens a database
// or connects to the production service.
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const USER = 'fixture';
const PASSWORD = 'fixture-only';
const SESSION = /^[a-f0-9]{64}$/;
const ORIGIN = 'https://localhost';

function matches(left, right) {
  if (typeof left !== 'string') return false;
  const a = Buffer.from(left); const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function startDisposableApi({ secret, origin }) {
  if (typeof secret !== 'string' || !SESSION.test(secret) || origin !== ORIGIN) throw Error('Invalid disposable API session');
  const token = randomBytes(32).toString('hex');
  let deviceAuthority;
  const server = http.createServer({ maxHeaderSize: 8192 }, (req, res) => {
    const address = server.address();
    const port = deviceAuthority ?? (address && typeof address !== 'string' ? address.port : 0);
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== `127.0.0.1:${port}` ||
        (req.headers.origin !== undefined && req.headers.origin !== origin)) {
      req.resume(); res.writeHead(403, { 'Content-Length': '0', 'Connection': 'close' }); res.end(); return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, x-sonder-device-id, x-sonder-user-id, x-sonder-beta-session');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (!matches(req.headers['x-sonder-beta-session'], secret)) { req.resume(); res.writeHead(403); res.end(); return; }
    const reply = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const authenticated = matches(req.headers.authorization, `Bearer ${token}`);
    if (req.method === 'GET' && req.url === '/api/auth/status') {
      reply(200, authenticated ? { required: true, authenticated: true, user: { id: 7, username: USER, role: 'user' } }
        : { required: true, authenticated: false });
      return;
    }
    if (req.method === 'POST' && req.url === '/api/auth/login') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', part => { body += part; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        try {
          const value = JSON.parse(body);
          if (value.username === USER && value.password === PASSWORD && value.token === true) { reply(200, { ok: true, token }); return; }
        } catch { /* reject malformed fixture credentials */ }
        reply(401, { ok: false });
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/api/beta/check' && authenticated) {
      reply(200, { ok: true, userHeader: req.headers['x-sonder-user-id'] ?? null }); return;
    }
    const redirect = req.method === 'GET' && /^\/api\/beta\/redirect\?port=([0-9]{4,5})$/.exec(req.url ?? '');
    if (redirect && authenticated) {
      const destination = Number(redirect[1]);
      if (destination >= 1024 && destination <= 65535) {
        res.writeHead(302, { Location: `http://127.0.0.1:${destination}/blocked` }); res.end(); return;
      }
    }
    reply(authenticated ? 404 : 401, { ok: false });
  });
  const rejectTunnel = (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  server.on('upgrade', rejectTunnel);
  server.on('connect', rejectTunnel);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  return { port: server.address().port, setDeviceAuthority: port => {
    if (deviceAuthority !== undefined || !Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid disposable API authority');
    deviceAuthority = port;
  }, close: () => new Promise(resolve => server.close(resolve)) };
}
