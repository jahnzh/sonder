import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { isTransportFailure } from '../src/device-fallback.ts';

// Execute the actual document-start shim packaged in the beta, with a private
// in-memory transport in place of Android. Device verification exercises the
// same path through WebView and the native cancellable connection.
const java = readFileSync(new URL('../android/app/src/beta/java/no/pecori/sonder/BetaLiveClient.java', import.meta.url), 'utf8');
const section = java.split('private static final String FETCH_SHIM = ')[1]?.split('    private final Bridge bridge;')[0];
if (!section) throw Error('Live fetch shim is unavailable');
const code = [...section.replace(' + PROBE + ', ' + "/__sonder_beta_probe" + ').matchAll(/"(?:\\.|[^"\\])*"/g)]
  .map(match => JSON.parse(match[0])).join('');

function setup(transport) {
  const calls = [];
  const window = { fetch: transport, Capacitor: { nativePromise: async (plugin, method, options) => {
    calls.push({ plugin, method, options });
    if (method === 'cancel') return {};
    return { status: 200, body: '{"ok":true}', headers: { 'content-type': 'application/json' } };
  } } };
  vm.runInNewContext(code, { window, location: { origin: 'https://localhost', pathname: '/' },
    Request, Response, URL, DOMException, Uint8Array, crypto: webcrypto });
  return { window, calls };
}

test('ordinary media fetch preserves binary bytes, status, range headers and source authority', async () => {
  let sent;
  const bytes = new Uint8Array([0, 127, 128, 255]);
  const { window } = setup(async request => {
    sent = request;
    return new Response(bytes, { status: 206, headers: { 'content-type': 'audio/wav', 'content-range': 'bytes 2-5/10' } });
  });
  const response = await window.fetch('https://localhost/api/media/fixture-track?source=server',
    { headers: { range: 'bytes=2-5', authorization: 'Bearer synthetic' } });
  const proxy = new URL(sent.url);
  assert.equal(proxy.origin, 'https://localhost');
  assert.equal(proxy.pathname, '/_capacitor_http_interceptor_');
  assert.equal(proxy.searchParams.get('u'), 'https://localhost/api/media/fixture-track?source=server');
  assert.match(proxy.searchParams.get('id'), /^[a-f0-9]{32}$/);
  assert.equal(sent.headers.get('range'), 'bytes=2-5');
  assert.equal(sent.headers.get('authorization'), 'Bearer synthetic');
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-type'), 'audio/wav');
  assert.equal(response.headers.get('content-range'), 'bytes 2-5/10');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
});

test('the actual device fallback probe requests one byte and propagates cancellation', async () => {
  let oneByte;
  const healthy = setup(async request => {
    oneByte = request.headers.get('range');
    return new Response(new Uint8Array([82]), { status: 206, headers: { 'content-type': 'audio/wav' } });
  });
  assert.equal(await isTransportFailure('https://localhost/api/media/fixture-track?source=server', healthy.window.fetch, 1000), false);
  assert.equal(oneByte, 'bytes=0-0');
  let slowRequest;
  const slow = setup(request => new Promise((_resolve, reject) => {
    slowRequest = request;
    request.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  }));
  const start = Date.now();
  assert.equal(await isTransportFailure('https://localhost/api/media/fixture-track?source=server', slow.window.fetch, 30), true);
  assert.ok(Date.now() - start < 1000);
  assert.equal(slowRequest.headers.get('range'), 'bytes=0-0');
  assert.equal(slow.calls.length, 1);
  assert.equal(slow.calls[0].method, 'cancel');
  assert.equal(slow.calls[0].options.id, new URL(slowRequest.url).searchParams.get('id'));
});
