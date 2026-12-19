// Disposable loopback API for live beta development. It never opens a database
// or connects to the production service.
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const USER = 'fixture';
const PASSWORD = 'fixture-only';
const SESSION = /^[a-f0-9]{64}$/;
const ORIGIN = 'https://localhost';

function fixtureAudio() {
  const data = Buffer.alloc(44 + 32000);
  data.write('RIFF', 0); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24); data.writeUInt32LE(16000, 28); data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(data.length - 44, 40);
  for (let offset = 44; offset < data.length; offset++) data[offset] = (offset * 37) & 255;
  return data;
}

function matches(left, right) {
  if (typeof left !== 'string') return false;
  const a = Buffer.from(left); const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function startDisposableApi({ secret, origin }) {
  if (typeof secret !== 'string' || !SESSION.test(secret) || origin !== ORIGIN) throw Error('Invalid disposable API session');
  let token = randomBytes(32).toString('hex');
  let activeSession = false;
  const metrics = { started: 0, aborted: 0 };
  const track = { id: 'fixture-track', recordingId: 'fixture-recording', title: 'Synthetic chapter', index: 0,
    duration: 2, source: 'fixture', sourceType: 'local', serverAvailable: true };
  const book = { id: 'fixture-recording', workId: 'fixture-work', editionId: 'fixture-edition',
    recordingId: 'fixture-recording', title: 'Synthetic Fixture Book', author: 'Fixture Author', narrator: 'Fixture Narrator',
    description: 'Disposable test data.', cover: '', genre: 'Fixture', duration: 2, rating: 0, year: 2024,
    tracks: [track], inLibrary: true, status: 'unread', addedAt: 1, serverStored: true, sourceLabel: 'Fixture' };
  const recording = { recordingId: book.recordingId, editionId: book.editionId, narrator: book.narrator,
    language: 'en', releaseTitle: null, sourceLabel: book.sourceLabel, cover: '', duration: book.duration,
    tracks: [track], serverStored: true, faults: {}, progress: null, serverCopy: null };
  const work = { workId: book.workId, title: book.title, author: book.author, description: book.description,
    genre: book.genre, year: book.year, cover: '', inLibrary: true, addedAt: 1, finished: false,
    completionOverride: null, chosenRecordingId: book.recordingId, recordings: [recording], chosenEbookId: null,
    ebooks: [], readingSync: [], series: [], mediaState: { state: 'available' }, hardcover: null };
  const audio = fixtureAudio();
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
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (!matches(req.headers['x-sonder-beta-session'], secret)) { req.resume(); res.writeHead(403); res.end(); return; }
    const reply = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const authenticated = activeSession && matches(req.headers.authorization, `Bearer ${token}`);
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
          if (value.username === USER && value.password === PASSWORD && value.token === true) {
            token = randomBytes(32).toString('hex'); activeSession = true; reply(200, { ok: true, token }); return;
          }
        } catch { /* reject malformed fixture credentials */ }
        reply(401, { ok: false });
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/api/auth/logout' && authenticated) {
      activeSession = false; reply(200, { ok: true }); return;
    }
    if (req.method === 'GET' && req.url === '/api/books' && authenticated) { reply(200, [book]); return; }
    if (req.method === 'GET' && req.url === '/api/library' && authenticated) { reply(200, [work]); return; }
    if (req.method === 'GET' && req.url === '/api/works/fixture-work' && authenticated) { reply(200, work); return; }
    if (req.method === 'GET' && req.url === '/api/ebooks' && authenticated) { reply(200, []); return; }
    if (req.method === 'GET' && /^\/api\/media\/fixture-track\/location(?:\?source=(?:auto|server|original))?$/.test(req.url ?? '') && authenticated) {
      reply(200, { source: 'server' }); return;
    }
    if (req.method === 'GET' && req.url === '/api/recordings/fixture-recording/sources' && authenticated) {
      reply(200, { recordingId: 'fixture-recording', faults: {}, managedCopies: 0, serverFiles: 1, originalFiles: 0,
        tracks: [{ id: 'fixture-track', server: true, original: false }] }); return;
    }
    if (req.method === 'GET' && req.url === '/api/beta/metrics' && authenticated) { reply(200, metrics); return; }
    if (req.method === 'GET' && req.url === '/api/media/fixture-track?source=server&delay=1' && authenticated) {
      metrics.started++;
      const timer = setTimeout(() => {
        res.writeHead(206, { 'Content-Type': 'audio/wav', 'Content-Range': `bytes 0-0/${audio.length}`, 'Content-Length': '1' });
        res.end(audio.subarray(0, 1));
      }, 5000);
      res.on('close', () => { clearTimeout(timer); if (!res.writableFinished) metrics.aborted++; });
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && authenticated &&
        /^\/api\/media\/fixture-track(?:\?source=(?:auto|server|original))?$/.test(req.url ?? '')) {
      let start = 0, end = audio.length - 1, status = 200;
      if (req.headers.range !== undefined) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
        if (!match) { res.writeHead(416); res.end(); return; }
        start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), end) : end;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= audio.length) {
          res.writeHead(416); res.end(); return;
        }
        status = 206; res.setHeader('Content-Range', `bytes ${start}-${end}/${audio.length}`);
      }
      res.setHeader('Content-Type', 'audio/wav'); res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', end - start + 1); res.writeHead(status);
      res.end(req.method === 'HEAD' ? undefined : audio.subarray(start, end + 1)); return;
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
