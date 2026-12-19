// A private Vite session has no repository Vite proxy, no .env files, and no
// unauthenticated HTTP or WebSocket access. Run it in a sanitized process.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { denyPrivateRequest, isAllowedAssetRequest, isApiPath, startGuardedRelay } from './android-beta-relay.mjs';

export async function startPrivateDevelopment({ root, emptyEnvDir, secret, origin = 'https://localhost', apiPort }) {
  if (apiPort !== undefined && (!Number.isInteger(apiPort) || apiPort < 1024 || apiPort > 65535)) throw Error('Invalid private API port');
  if (!path.isAbsolute(root) || !path.isAbsolute(emptyEnvDir) || !fs.statSync(root).isDirectory()) throw Error('Invalid private development paths');
  const envDir = fs.lstatSync(emptyEnvDir);
  if (!envDir.isDirectory() || envDir.uid !== process.geteuid() || (envDir.mode & 0o777) !== 0o700 || fs.readdirSync(emptyEnvDir).length) {
    throw Error('The private development environment directory must be empty and private');
  }
  if (process.env.VITE_SONDER_ANDROID_BETA !== '1' || Object.keys(process.env).some(key => key.startsWith('VITE_') && key !== 'VITE_SONDER_ANDROID_BETA')) {
    throw Error('The private development process must use a sanitized beta environment');
  }
  let vite;
  let relay;
  let revision = 0;
  try {
    vite = await createServer({
      configFile: false,
      root,
      envDir: emptyEnvDir,
      logLevel: 'error',
      define: { __SONDER_BUILD_ID__: JSON.stringify('private-beta-live') },
      plugins: [{
        name: 'sonder-private-beta-guard',
        enforce: 'pre',
        transformIndexHtml(html) {
          if (!/<\/body\s*>/i.test(html)) throw Error('The private live notice requires a body element');
          return html.replace(/<\/body\s*>/i, '<aside role="status" id="sonder-beta-live-notice" style="position:fixed;z-index:2147483647;bottom:0;left:0;right:0;background:#1d3528;color:white;padding:6px;text-align:center;font:12px sans-serif">Live editing uses temporary test data; saved files and audio are isolated to this session.</aside></body>');
        },
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            const address = server.httpServer?.address();
            const port = address && typeof address !== 'string' ? address.port : 0;
            if (!isAllowedAssetRequest(req, secret, port)) { req.resume(); denyPrivateRequest(res); return; }
            next();
          });
          server.httpServer?.prependListener('upgrade', (_req, socket) => socket.destroy());
          server.httpServer?.prependListener('connect', (_req, socket) => socket.destroy());
        },
      }, react(), tailwindcss()],
      server: {
        host: '127.0.0.1', port: 0, strictPort: true, hmr: false, ws: false, cors: false, proxy: {},
        fs: { strict: true, allow: [root], deny: ['.env', '.env.*', '*.crt', '*.pem', '*.key', '*.p12', '*.jks', '**/.git/**'] },
      },
    });
    await vite.listen();
    const address = vite.httpServer?.address();
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw Error('Private Vite listener is unavailable');
    vite.watcher.on('all', () => { revision++; });
    const agent = new http.Agent({ keepAlive: false });
    relay = await startGuardedRelay(secret, (req, res) => {
      if (req.url === '/__sonder_beta__/revision') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ revision }));
        return;
      }
      const api = apiPort !== undefined && isApiPath(req.url);
      const targetPort = api ? apiPort : address.port;
      const forwarded = { host: `127.0.0.1:${targetPort}`, 'x-sonder-beta-session': secret };
      if (api) for (const name of ['origin', 'authorization', 'content-type', 'content-length', 'x-sonder-device-id',
        'x-sonder-user-id', 'x-sonder-download', 'access-control-request-method', 'access-control-request-headers', 'range', 'accept',
        'if-range', 'if-none-match']) {
        if (req.headers[name] !== undefined) forwarded[name] = req.headers[name];
      }
      const upstream = http.request({ host: '127.0.0.1', port: targetPort, method: req.method, path: req.url,
        agent, headers: forwarded }, response => {
        if (response.statusCode >= 300 && response.statusCode < 400) { response.resume(); res.writeHead(502); res.end(); return; }
        const headers = { 'Cache-Control': 'no-store' };
        for (const name of ['content-type', 'content-length', 'content-encoding', 'content-range', 'accept-ranges',
          'access-control-allow-origin', 'access-control-allow-headers', 'access-control-allow-methods', 'vary',
          'etag', 'last-modified', 'retry-after', 'x-sonder-media-version']) {
          if (response.headers[name] !== undefined) headers[name] = response.headers[name];
        }
        res.writeHead(response.statusCode || 502, headers);
        response.pipe(res);
      });
      upstream.setTimeout(10000, () => upstream.destroy());
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
      if (api) req.pipe(upstream); else upstream.end();
    }, origin, { allowApi: apiPort !== undefined });
    return {
      relayPort: relay.address().port,
      vitePort: address.port,
      setDeviceAuthority: port => relay.setDeviceAuthority(port),
      close: async () => {
        await new Promise(resolve => relay.close(resolve));
        agent.destroy();
        await vite.close();
      },
    };
  } catch (error) {
    if (relay) await new Promise(resolve => relay.close(resolve));
    if (vite) await vite.close();
    throw error;
  }
}
