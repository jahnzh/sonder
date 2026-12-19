// Loopback-only transport for a private beta development session. The secret is
// supplied at runtime; never put it in an APK, URL, response, or log.
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';

const TRUSTED_ORIGIN = 'https://localhost';
const CAPABILITY = /^[a-f0-9]{64}$/;

function authorized(value, expected) {
  if (typeof value !== 'string' || !CAPABILITY.test(value)) return false;
  return timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(expected, 'hex'));
}

function assetPath(raw) {
  if (typeof raw !== 'string' || raw.length > 4096 || !raw.startsWith('/') || raw.startsWith('//')) return false;
  const path = raw.split('?', 1)[0];
  if (/[\\\x00-\x1f\x7f]/.test(path) || /%(?:2f|5c|2e|25)/i.test(path)) return false;
  const parts = path.split('/');
  if (parts.some(part => part === '.' || part === '..')) return false;
  let decoded;
  try { decoded = decodeURIComponent(path); } catch { return false; }
  const decodedParts = decoded.split('/');
  const words = decoded.toLowerCase().split(/[-_./\s]+/).filter(Boolean);
  const signingContext = words.some(word => ['signing', 'keystore', 'key', 'keys'].includes(word)) ||
    words.some((word, index) => word === 'sign' && !['in', 'on'].includes(words[index + 1]));
  const signIn = words.some((word, index) => word === 'sign' && ['in', 'on'].includes(words[index + 1]));
  const credential = words.some(word => ['password', 'passwords', 'passphrase', 'passphrases', 'passwd', 'passcode', 'pwd',
    'credential', 'credentials', 'secret', 'secrets', 'token', 'tokens', 'pin', 'keypass', 'storepass', 'keypassword', 'storepassword'].includes(word));
  const bareCredential = /^(?:passwords?|passphrases?|passwd|passcode|pwd|credentials?)(?:\..*)?$/i.test(decodedParts.at(-1)) && !(signIn && !signingContext);
  return !/[\\\x00-\x1f\x7f]/.test(decoded) &&
    !/(?:^|\/)\.(?:env(?:\.|$)|git(?:\/|$)|ssh(?:\/|$)|android(?:\/|$))/i.test(decoded) &&
    !/\.(?:pem|key|p12|pfx|pkcs12|jks|keystore|pk8|der|crt|cer|cert|p7b|p7c|p7m|asc|gpg|jceks|bks|sks|uber|p8|kdb|kdbx|mobileprovision)$/i.test(decoded) &&
    !/(?:^|\/|[-_.])(?:keystore|private[-_.]?key|signing[-_.]?(?:secrets?|credentials?|config|keys?)|secrets?[-_.]?signing)(?:\/|[-_.]|$)/i.test(decoded) &&
    !/(?:^|\/|[-_.])(?:keypass|storepass|keypassword|storepassword|(?:signing|keystore|key)(?:password|passphrase|passwd|passcode|pwd|credential|secret|token))(?:\/|[-_.]|$)/i.test(decoded) &&
    !bareCredential && !(signingContext && credential) &&
    decoded !== '/api' && !decoded.startsWith('/api/') &&
    decoded !== '/__open-in-editor' && !decoded.startsWith('/__open-in-editor/');
}

export function denyPrivateRequest(res) {
  res.writeHead(403, { 'Cache-Control': 'no-store', 'Content-Length': '0' });
  res.end();
}

export function isAllowedAssetRequest(req, secret, port, origin = TRUSTED_ORIGIN) {
  return typeof secret === 'string' && CAPABILITY.test(secret) && Number.isInteger(port) &&
    req.socket.remoteAddress === '127.0.0.1' && req.headers.host === `127.0.0.1:${port}` &&
    (req.headers.origin === undefined || req.headers.origin === origin) &&
    authorized(req.headers['x-sonder-beta-session'], secret) &&
    (req.method === 'GET' || req.method === 'HEAD') && assetPath(req.url) &&
    (req.headers['content-length'] === undefined || req.headers['content-length'] === '0') &&
    req.headers['transfer-encoding'] === undefined;
}


export function isApiPath(raw) {
  if (typeof raw !== 'string' || raw.length > 4096 || !/^\/api(?:\/|\?|$)/.test(raw)) return false;
  const path = raw.split('?', 1)[0];
  if (/[\\\x00-\x1f\x7f]/.test(path) || /%(?:2f|5c|2e|25)/i.test(path)) return false;
  let decoded;
  try { decoded = decodeURIComponent(path); } catch { return false; }
  return !/[\\\x00-\x1f\x7f]/.test(decoded) &&
    !decoded.split('/').some(part => part === '.' || part === '..');
}

export function isAllowedApiRequest(req, secret, port, origin = TRUSTED_ORIGIN) {
  if (typeof secret !== 'string' || !CAPABILITY.test(secret) || !Number.isInteger(port) ||
      req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== `127.0.0.1:${port}` ||
      (req.headers.origin !== undefined && req.headers.origin !== origin) ||
      !authorized(req.headers['x-sonder-beta-session'], secret) || !isApiPath(req.url) ||
      !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(req.method) ||
      req.headers['transfer-encoding'] !== undefined) return false;
  const length = req.headers['content-length'];
  if (length !== undefined && (!/^(?:0|[1-9][0-9]*)$/.test(length) || Number(length) > 65536)) return false;
  return !['GET', 'HEAD', 'OPTIONS'].includes(req.method) || length === undefined || length === '0';
}

/** Start the session listener on IPv4 loopback only. */
export async function startGuardedRelay(secret, onRequest, origin = TRUSTED_ORIGIN, { allowApi = false } = {}) {
  if (typeof secret !== 'string' || !CAPABILITY.test(secret) || typeof onRequest !== 'function' || typeof origin !== 'string') throw Error('Invalid private relay configuration');
  let deviceAuthority;
  const server = http.createServer({ maxHeaderSize: 8192 }, (req, res) => {
    const address = server.address();
    const port = deviceAuthority ?? (address && typeof address !== 'string' ? address.port : 0);
    if (!isAllowedAssetRequest(req, secret, port, origin) && !(allowApi && isAllowedApiRequest(req, secret, port, origin))) {
      req.resume(); denyPrivateRequest(res); return;
    }
    res.setHeader('Cache-Control', 'no-store');
    Promise.resolve().then(() => onRequest(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(502, { 'Cache-Control': 'no-store' });
      res.end();
    });
  });
  const rejectUpgrade = (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  server.on('upgrade', rejectUpgrade);
  server.on('connect', rejectUpgrade);
  server.on('clientError', (_error, socket) => socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  server.setDeviceAuthority = port => {
    if (deviceAuthority !== undefined || !Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid private relay authority');
    deviceAuthority = port;
  };
  return server;
}
