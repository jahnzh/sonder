import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { startLiveTransport, verifyPrivateListeners } from '../scripts/android-beta-live-transport.mjs';

function fixture() {
  const capability = 'a'.repeat(64);
  const selected = { transport: 'emulator-5554', identity: 'b'.repeat(64), model: 'Fixture emulator' };
  const calls = [], mappings = new Map();
  let config = '', next = 41000, changed = false, running = false, unknownProcess = false, cleanedProfiles = 0, failReverseAt = -1, reverseCount = 0;
  const options = { selectionFile: '/fixture/selection', adbPort: 15037, relayPort: 30010, apiPort: 30011, capability,
    profileId: 'c'.repeat(32), configureAuthorities: mapping => { calls.push(mapping); },
    verifyInstalled: async () => { calls.push('signer'); } };
  const deps = {
    select: () => changed ? { ...selected, identity: 'c'.repeat(64) } : selected,
    verifyListeners: async () => { calls.push('listeners'); },
    pause: async () => {},
    adb(args, extra) {
      calls.push(args);
      const command = args.slice(2);
      if (command[0] === 'reverse' && command[1] === '--no-rebind') {
        if (++reverseCount === failReverseAt) throw Error('fixture failure');
        const port = next++; mappings.set(port, Number(command[3].slice(4))); return `${port}\n`;
      }
      if (command[0] === 'reverse' && command[1] === '--list') {
        return [...mappings].map(([device, host]) => `${selected.transport} tcp:${device} tcp:${host}`).join('\n');
      }
      if (command[0] === 'reverse' && command[1] === '--remove') { mappings.delete(Number(command[2].slice(4))); return ''; }
      if (command.includes('sh') && command.at(-1).includes('pidof')) return unknownProcess ? 'unknown\n' : running ? 'active\n' : 'inactive\n';
      if (command.includes('sh') && command.at(-1).includes('sonder-beta-live-profile-')) { cleanedProfiles++; return ''; }
      if (command.includes('sh') && command.at(-1).includes('test ! -e') && !extra?.input) return '';
      if (command.includes('sh') && extra?.input) { config = extra.input; return ''; }
      if (command.includes('sh') && command.at(-1).includes('if test -f')) return config;
      if (command.includes('rm') && command.at(-1) === 'files/sonder-beta-live.json') { config = ''; return ''; }
      if (command.includes('rm') && command.includes('-f')) return '';
      if (command[0] === 'shell' && command.includes('am')) return '';
      throw Error('Unexpected fixture command');
    },
  };
  return { capability, selected, calls, mappings, options, deps, setConfig: value => { config = value; },
    changeDevice: () => { changed = true; }, restoreDevice: () => { changed = false; }, failReverseAt: value => { failReverseAt = value; },
    setRunning: value => { running = value; }, setUnknownProcess: value => { unknownProcess = value; }, cleanedProfiles: () => cleanedProfiles };
}

test('session listeners must belong to this process and use loopback', async () => {
  const servers = [net.createServer(), net.createServer()];
  try {
    for (const server of servers) await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    assert.doesNotThrow(() => verifyPrivateListeners(servers[0].address().port, servers[1].address().port));
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  }
});

test('verified beta sessions use only selected, owned tunnels and remove them on close', async () => {
  const f = fixture();
  const session = await startLiveTransport(f.options, f.deps);
  assert.deepEqual(f.calls.slice(0, 2), ['listeners', 'signer']);
  assert.equal(session.apiOrigin, 'https://localhost');
  assert.deepEqual(f.calls.find(value => !Array.isArray(value) && value?.relayDevicePort), { relayDevicePort: 41000, apiDevicePort: 41000 });
  assert.equal(f.mappings.size, 1);
  for (const args of f.calls.filter(Array.isArray)) {
    assert.equal(args[1], f.selected.transport);
    assert.equal(args.join(' ').includes(f.capability), false);
  }
  await session.close();
  assert.equal(f.mappings.size, 0);
  assert.equal(f.cleanedProfiles(), 1);
});

test('a failed signer or listener check performs no device mutation', async () => {
  for (const name of ['verifyInstalled', 'verifyListeners']) {
    const f = fixture();
    if (name === 'verifyInstalled') f.options[name] = async () => { throw Error('fixture refusal'); };
    else f.deps[name] = async () => { throw Error('fixture refusal'); };
    await assert.rejects(startLiveTransport(f.options, f.deps));
    assert.equal(f.calls.filter(Array.isArray).length, 0);
  }
});

test('a replaced session file is preserved while owned tunnels are removed', async () => {
  const f = fixture();
  const session = await startLiveTransport(f.options, f.deps);
  f.setConfig('another session');
  await assert.rejects(session.close(), /could not be fully cleaned up/);
  assert.equal(f.mappings.size, 0);
  assert.equal(f.calls.some(args => Array.isArray(args) && args.includes('rm') && args.at(-1) === 'files/sonder-beta-live.json'), false);
});

test('a device identity change prevents cleanup from touching another device', async () => {
  const f = fixture();
  const session = await startLiveTransport(f.options, f.deps);
  const before = f.calls.length;
  f.changeDevice();
  await assert.rejects(session.close(), /could not be fully cleaned up/);
  assert.equal(f.calls.length, before);
  f.restoreDevice();
  await session.close();
  assert.equal(f.mappings.size, 0);
});

test('an uncertain tunnel failure reports incomplete cleanup without guessing a mapping', async () => {
  const f = fixture();
  f.failReverseAt(1);
  await assert.rejects(startLiveTransport(f.options, f.deps), /requires cleanup/);
  assert.equal(f.mappings.size, 0);
  assert.equal(f.calls.filter(args => Array.isArray(args) && args.includes('--remove')).length, 0);
});


test('live profile cleanup waits for its process and retries without deleting another profile', async () => {
  const f = fixture();
  const session = await startLiveTransport(f.options, f.deps);
  f.setRunning(true);
  await assert.rejects(session.close(), /could not be fully cleaned up/);
  assert.equal(f.cleanedProfiles(), 0);
  assert.equal(f.mappings.size, 0);
  f.setRunning(false);
  await session.close();
  assert.equal(f.cleanedProfiles(), 1);
  const cleanup = f.calls.find(args => Array.isArray(args) && args.at(-1).includes('sonder-beta-live-profile-')).at(-1);
  assert.match(cleanup, /test ! -L/);
  assert.ok(cleanup.includes(`app_webview_sonder_live_${f.options.profileId}`));
  assert.ok(cleanup.includes(`files/sonder-beta-live-profile-${f.options.profileId}`));
  assert.ok(cleanup.includes(`files/sonder-beta-live-data-${f.options.profileId}`));
});

test('an existing live process prevents a second session before tunnel creation', async () => {
  const f = fixture();
  f.setRunning(true);
  await assert.rejects(startLiveTransport(f.options, f.deps), /already active/);
  assert.equal(f.mappings.size, 0);
});


test('an unverifiable process state preserves its owned profile for inspection', async () => {
  const f = fixture();
  const session = await startLiveTransport(f.options, f.deps);
  f.setUnknownProcess(true);
  await assert.rejects(session.close(), /could not be fully cleaned up/);
  assert.equal(f.cleanedProfiles(), 0);
  f.setUnknownProcess(false);
  await session.close();
  assert.equal(f.cleanedProfiles(), 1);
});


test('a failed authority setup removes the single confirmed session mapping', async () => {
  const f = fixture();
  f.options.configureAuthorities = () => { throw Error('fixture authority refusal'); };
  await assert.rejects(startLiveTransport(f.options, f.deps), /fixture authority refusal/);
  assert.equal(f.mappings.size, 0);
  assert.equal(f.calls.filter(args => Array.isArray(args) && args.includes('--remove')).length, 1);
});
