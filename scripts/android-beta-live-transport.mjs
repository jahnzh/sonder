// A live session can only touch the explicitly selected, already verified beta.
// Identifiers and the session capability stay in memory and never enter output.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readSelectedDevice } from './android-beta-device.mjs';

const PACKAGE = 'no.pecori.sonder.beta';
const CAPABILITY = /^[a-f0-9]{64}$/;

function adb(port, args, options = {}) {
  const env = { ...process.env };
  for (const name of ['ADB_TRACE', 'ADB_SERVER_SOCKET', 'ANDROID_ADB_SERVER_ADDRESS', 'ANDROID_ADB_SERVER_PORT', 'ANDROID_SERIAL']) delete env[name];
  const result = spawnSync('adb', ['-H', '127.0.0.1', '-P', String(port), ...args], {
    env, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024, ...options,
  });
  if (result.error || result.status !== 0) throw Error('The private beta device operation failed.');
  return result.stdout ?? '';
}

function validPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function verifyPrivateListeners(relayPort, apiPort) {
  for (const port of [relayPort, apiPort]) {
    const result = spawnSync('ss', ['-H', '-ltnp', 'sport', '=', `:${port}`], { encoding: 'utf8', timeout: 10000 });
    if (result.error || result.status !== 0) throw Error('A private beta listener could not be verified.');
    const rows = result.stdout.trim().split('\n').filter(Boolean);
    if (!rows.length) throw Error('A private beta listener is unavailable.');
    for (const row of rows) {
      const local = row.trim().split(/\s+/)[3] ?? '';
      const pids = [...row.matchAll(/pid=(\d+)/g)].map(match => Number(match[1]));
      if ((!local.startsWith('127.0.0.1:') && !local.startsWith('[::1]:')) || !pids.length || pids.some(pid => pid !== process.pid)) {
        throw Error('A beta listener is not private to this session.');
      }
    }
  }
}

/** Caller must verify the installed beta package and signer before this session. */
export async function startLiveTransport({ selectionFile, adbPort, relayPort, apiPort, capability, verifyInstalled }, dependencies = {}) {
  if (!selectionFile || !validPort(adbPort) || !validPort(relayPort) || !validPort(apiPort) || relayPort === apiPort ||
      typeof capability !== 'string' || !CAPABILITY.test(capability) || typeof verifyInstalled !== 'function') {
    throw Error('Invalid private beta session.');
  }
  const select = dependencies.select ?? (() => readSelectedDevice(selectionFile, adbPort));
  const call = dependencies.adb ?? ((args, options) => adb(adbPort, args, options));
  const selected = select();
  try {
    await (dependencies.verifyListeners ?? verifyPrivateListeners)(relayPort, apiPort);
    await verifyInstalled(selected);
  } catch { throw Error('The private beta session verification failed.'); }
  const sameDevice = () => {
    const current = select();
    if (current.transport !== selected.transport || current.identity !== selected.identity || current.model !== selected.model) {
      throw Error('The selected beta device changed.');
    }
  };
  const target = args => ['-s', selected.transport, ...args];
  const mappings = [];
  let config = null;
  let configAttempted = false;
  let temporary = null;
  let reverseUncertain = false;
  let closed = false;
  async function close() {
    if (closed) return;
    let failed = reverseUncertain;
    try {
      sameDevice();
      if (configAttempted) {
        try {
          const current = call(target(['shell', 'run-as', PACKAGE, 'sh', '-c', "'if test -f files/sonder-beta-live.json; then cat files/sonder-beta-live.json; fi'"]));
          if (current === config) call(target(['shell', 'run-as', PACKAGE, 'rm', 'files/sonder-beta-live.json']));
          else if (current !== '') failed = true;
          if (current === config || current === '') configAttempted = false;
          if (temporary) { call(target(['shell', 'run-as', PACKAGE, 'rm', '-f', `files/${temporary}`])); temporary = null; }
        } catch { failed = true; }
      }
      for (const mapping of [...mappings].reverse()) {
        try {
          sameDevice();
          const rows = call(target(['reverse', '--list'])).split(/\r?\n/).map(row => row.trim().split(/\s+/));
          if (rows.some(row => row.length === 3 && row[0] === selected.transport && row[1] === `tcp:${mapping.device}` && row[2] === `tcp:${mapping.host}`)) {
            call(target(['reverse', '--remove', `tcp:${mapping.device}`]));
            mappings.splice(mappings.indexOf(mapping), 1);
          } else failed = true;
        } catch { failed = true; }
      }
    } catch { failed = true; }
    if (failed) throw Error('The private beta session could not be fully cleaned up.');
    closed = true;
  }
  try {
    sameDevice();
    call(target(['shell', 'run-as', PACKAGE, 'sh', '-c', "'test ! -e files/sonder-beta-live.json'"]));
    for (const host of [relayPort, apiPort]) {
      sameDevice();
      reverseUncertain = true;
      const value = call(target(['reverse', '--no-rebind', 'tcp:0', `tcp:${host}`])).trim();
      const device = Number(value);
      if (!/^\d+$/.test(value) || !validPort(device) || mappings.some(mapping => mapping.device === device)) {
        throw Error('The private beta tunnel could not be created.');
      }
      mappings.push({ host, device });
      reverseUncertain = false;
    }
    config = JSON.stringify({ version: 1, relayPort: mappings[0].device, apiPort: mappings[1].device, capability }) + '\n';
    temporary = `.sonder-beta-live-${randomBytes(8).toString('hex')}`;
    const write = `'umask 077; test ! -e files/sonder-beta-live.json || exit 1; cat > files/${temporary} && mv files/${temporary} files/sonder-beta-live.json'`;
    sameDevice();
    configAttempted = true;
    call(target(['shell', '-T', 'run-as', PACKAGE, 'sh', '-c', write]), { input: config });
    sameDevice();
    call(target(['shell', 'am', 'force-stop', PACKAGE]));
    sameDevice();
    const started = call(target(['shell', 'am', 'start', '-n', `${PACKAGE}/no.pecori.sonder.MainActivity`]));
    if (/(?:^|\n)Error:/i.test(started)) throw Error('The private beta activity could not start.');
    return { apiOrigin: `http://127.0.0.1:${mappings[1].device}`, close };
  } catch (error) {
    try { await close(); } catch { throw Error('The private beta session failed and requires cleanup.'); }
    throw error;
  }
}
