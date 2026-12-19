#!/usr/bin/env node
// A private, disposable beta session. The bundled app remains the fallback.
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startLiveTransport } from './android-beta-live-transport.mjs';
import { abandonedLiveLedgers, createLiveLedger } from './android-beta-live-ledger.mjs';
import { acquireBetaDeviceLock, assertBetaDeviceLock } from './android-beta-device-lock.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let envDir, development, api, session;
let stopping = false;
let resolveStop;
const stopped = new Promise(resolve => { resolveStop = resolve; });
const stop = () => { if (!stopping) { stopping = true; resolveStop(); } };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  if (process.argv.length !== 4 || process.argv[2] !== '--device' || !process.argv[3] || !process.env.SONDER_BETA_SCRATCH) {
    throw Error('Expected an explicitly selected beta device and external scratch.');
  }
  const selection = process.argv[3];
  const scratch = realpathSync(process.env.SONDER_BETA_SCRATCH);
  const mount = spawnSync('findmnt', ['-n', '-o', 'TARGET', '-T', scratch], { encoding: 'utf8', timeout: 10000 });
  if (mount.status !== 0 || mount.stdout.trim() !== '/mnt/usb_4t_1' || !statSync(scratch).isDirectory()) {
    throw Error('The private beta scratch directory is unavailable.');
  }
  const adbPort = Number(process.env.SONDER_BETA_ADB_PORT || 5037);
  if (!Number.isInteger(adbPort) || adbPort < 1024 || adbPort > 65535) throw Error('The private ADB port is invalid.');
  for (const key of Object.keys(process.env)) if (key.startsWith('VITE_')) delete process.env[key];
  process.env.VITE_SONDER_ANDROID_BETA = '1';
  envDir = mkdtempSync(path.join(scratch, 'sonder-beta-live-env.'));
  const capability = randomBytes(32).toString('hex');
  const profileId = randomBytes(16).toString('hex');
  const sessionOrigin = 'https://localhost';
  const { startPrivateDevelopment } = await import('./android-beta-dev-server.mjs');
  const { startDisposableApi } = await import('./android-beta-test-api.mjs');
  api = await startDisposableApi({ secret: capability, origin: sessionOrigin });
  development = await startPrivateDevelopment({ root, emptyEnvDir: envDir, secret: capability, origin: sessionOrigin, apiPort: api.port });
  if (stopping) throw Error('The private beta session was stopped.');
  session = await startLiveTransport({ selectionFile: selection, adbPort, relayPort: development.relayPort, isStopped: () => stopping,
    recovery: {
      acquire: selected => acquireBetaDeviceLock('/mnt/usb_4t_1/.sonder-beta-live-locks', selected.identity),
      assert: (lock, selected) => assertBetaDeviceLock(lock, selected.identity),
      abandoned: (selected, lock) => abandonedLiveLedgers(scratch, envDir, selected, adbPort, lock),
      create: (selected, lock) => {
        assertBetaDeviceLock(lock, selected.identity);
        return createLiveLedger(envDir, { selected, adbPort, profileId });
      },
    },
    apiPort: api.port, capability, profileId, configureAuthorities: ({ relayDevicePort, apiDevicePort }) => {
      if (apiDevicePort !== relayDevicePort) throw Error('The private relay mapping is inconsistent.');
      development.setDeviceAuthority(relayDevicePort);
    }, verifyInstalled: async () => {
      const result = spawnSync('bash', [path.join(root, 'scripts/android-beta-live-verify.sh'), selection], {
        cwd: root, env: process.env, encoding: 'utf8', timeout: 600000, maxBuffer: 1024 * 1024,
      });
      if (result.status !== 0 && /inspection cleanup is unconfirmed/i.test(result.stderr ?? '')) {
        console.error('Private beta inspection cleanup is unconfirmed; the owned host reservation remains.');
      }
      if (result.error || result.status !== 0) throw Error('The installed beta signer could not be verified.');
    } });
  if (stopping) throw Error('The private beta session was stopped.');
  console.log(`Private beta live session is ready. Fixture server: ${session.apiOrigin}`);
  console.log('Use the disposable fixture account: fixture / fixture-only. Press Ctrl+C to stop.');
  await stopped;
} catch (error) {
  if (error instanceof Error && /requires cleanup/i.test(error.message)) console.error('The private beta session requires device cleanup.');
  else console.error('The private beta live session could not start or verify its target.');
  process.exitCode = 1;
} finally {
  if (session) {
    try { await session.close(); } catch { console.error('The private beta session requires device cleanup.'); process.exitCode = 1; }
  }
  if (development) await development.close().catch(() => { process.exitCode = 1; });
  if (api) await api.close().catch(() => { process.exitCode = 1; });
  // A retained ownership record is the only safe way to recover after an
  // interrupted or unconfirmed device operation on the next selected run.
  if (envDir && !existsSync(path.join(envDir, 'session.json'))) rmSync(envDir, { recursive: true, force: true });
}
