import assert from 'node:assert/strict';
import net from 'node:net';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';
import { betaConfigPublishCommand, betaInspectConfigCommand, betaInspectTemporaryCommand, startLiveTransport, verifyPrivateListeners } from '../scripts/android-beta-live-transport.mjs';

function fixture() {
  const capability = 'a'.repeat(64);
  const selected = { transport: 'emulator-5554', identity: 'b'.repeat(64), model: 'Fixture emulator' };
  const calls = [], mappings = new Map();
  let config = '', next = 41000, changed = false, running = false, unknownProcess = false, cleanedProfiles = 0, failReverseAt = -1, reverseCount = 0;
  const options = { selectionFile: '/fixture/selection', adbPort: 15037, relayPort: 30010, apiPort: 30011, capability,
    profileId: 'c'.repeat(32), configureAuthorities: mapping => { calls.push(mapping); },
    verifyInstalled: async () => { calls.push('signer'); },
    recovery: { acquire: () => ({ release() {} }), assert() {}, abandoned: () => [], create: () => ({ write() {}, finish() {} }) } };
  const deps = {
    select: () => changed ? { ...selected, identity: 'c'.repeat(64) } : selected,
    verifyListeners: async () => { calls.push('listeners'); },
    pause: async () => {},
    ready: () => true,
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
      if (command.includes('sh') && command.at(-1).includes('sonder-beta-live-profile-')) {
        if (command.at(-1).includes('rm -rf')) cleanedProfiles++;
        return '';
      }
      if (command.includes('sh') && command.at(-1).includes('SONDER_CONFIG_STATE')) return config ? `PRESENT\n${config}` : 'ABSENT\n';
      if (command.includes('sh') && command.at(-1).includes('SONDER_TEMP_STATE')) return config ? `PRESENT\n${config}` : 'ABSENT\n';
      if (command.includes('sh') && command.at(-1).includes('SONDER_REMOVE_CONFIG')) {
        if (config !== extra?.input) throw Error('fixture mismatch');
        config = ''; return '';
      }
      if (command.includes('sh') && command.at(-1).includes('SONDER_REMOVE_TEMP')) return '';
      if (command.includes('sh') && command.at(-1).includes('files/.sonder-beta-live-')) return '';
      if (command.includes('sh') && command.at(-1).includes('test ! -e') && !extra?.input) return '';
      if (command.includes('sh') && extra?.input) { config = extra.input; return ''; }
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
  const launch = f.calls.find(args => Array.isArray(args) && args.includes('am') && args.includes('start'));
  assert.deepEqual(launch.slice(2, 5), ['shell', 'am', 'start']);
  for (const args of f.calls.filter(Array.isArray)) {
    assert.equal(args[1], f.selected.transport);
    assert.equal(args.join(' ').includes(f.capability), false);
  }
  await session.close();
  assert.equal(f.mappings.size, 0);
  assert.equal(f.cleanedProfiles(), 1);
});

test('only privileged debugging callers can enter the beta live launcher', () => {
  const manifest = readFileSync(new URL('../android/app/src/beta/AndroidManifest.xml', import.meta.url), 'utf8');
  const entry = manifest.match(/<activity\s+[^>]*android:name="\.BetaLiveLauncherActivity"[^>]*\/>/)?.[0] ?? '';
  assert.match(entry, /android:exported="true"/);
  assert.match(entry, /android:permission="android\.permission\.DUMP"/);
});

test('configuration publication is atomic and never replaces another session', () => {
  const root = tempDir('sonder-live-publish-');
  mkdirSync(path.join(root, 'files'));
  const config = path.join(root, 'files/sonder-beta-live.json');
  const temporary = '.sonder-beta-live-0123456789abcdef';
  const run = () => spawnSync('sh', ['-c', betaConfigPublishCommand(temporary).slice(1, -1)], { cwd: root, input: 'new fixture', encoding: 'utf8' });
  writeFileSync(config, 'existing fixture');
  assert.notEqual(run().status, 0);
  assert.equal(readFileSync(config, 'utf8'), 'existing fixture');
  const root2 = tempDir('sonder-live-publish-');
  mkdirSync(path.join(root2, 'files'));
  const target = path.join(root2, 'other');
  writeFileSync(target, 'preserve');
  symlinkSync(target, path.join(root2, 'files', temporary));
  const refused = spawnSync('sh', ['-c', betaConfigPublishCommand(temporary).slice(1, -1)], { cwd: root2, input: 'new fixture', encoding: 'utf8' });
  assert.notEqual(refused.status, 0);
  assert.equal(readFileSync(target, 'utf8'), 'preserve');
  const root3 = tempDir('sonder-live-publish-');
  mkdirSync(path.join(root3, 'files'));
  const created = spawnSync('sh', ['-c', betaConfigPublishCommand(temporary).slice(1, -1)], { cwd: root3, input: 'new fixture', encoding: 'utf8' });
  assert.equal(created.status, 0);
  assert.equal(readFileSync(path.join(root3, 'files/sonder-beta-live.json'), 'utf8'), 'new fixture');
  assert.equal(lstatSync(path.join(root3, 'files/sonder-beta-live.json')).isSymbolicLink(), true);
  assert.equal(readlinkSync(path.join(root3, 'files/sonder-beta-live.json')), temporary);
  assert.equal(readFileSync(path.join(root3, 'files', temporary), 'utf8'), 'new fixture');
  const read = spawnSync('sh', ['-c', betaInspectConfigCommand(temporary).slice(1, -1)], { cwd: root3, encoding: 'utf8' });
  assert.equal(read.status, 0);
  assert.equal(read.stdout, 'PRESENT\nnew fixture');
});

test('session config reads reject foreign, dangling and indirect links', () => {
  const root = tempDir('sonder-live-read-');
  const files = path.join(root, 'files'); mkdirSync(files);
  const temporary = '.sonder-beta-live-0123456789abcdef';
  const other = '.sonder-beta-live-fedcba9876543210';
  const config = path.join(files, 'sonder-beta-live.json');
  const read = name => spawnSync('sh', ['-c', betaInspectConfigCommand(name).slice(1, -1)], { cwd: root, encoding: 'utf8' });
  assert.equal(read(null).stdout, 'ABSENT\n');
  writeFileSync(config, 'foreign');
  assert.equal(read(temporary).stdout, 'FOREIGN\n');
  assert.equal(readFileSync(config, 'utf8'), 'foreign');
  const cases = [
    { target: temporary, actual: other, state: 'FOREIGN\n' },
    { target: '../outside', actual: temporary, state: 'FOREIGN\n' },
    { target: temporary, actual: temporary, state: 'DANGLING\n' },
  ];
  for (const { target, actual, state } of cases) {
    const dir = tempDir('sonder-live-read-case-'); mkdirSync(path.join(dir, 'files'));
    symlinkSync(target, path.join(dir, 'files/sonder-beta-live.json'));
    const result = spawnSync('sh', ['-c', betaInspectConfigCommand(actual).slice(1, -1)], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.stdout, state);
  }
  const mismatched = tempDir('sonder-live-wrong-owner-'); mkdirSync(path.join(mismatched, 'files'));
  writeFileSync(path.join(mismatched, 'files', other), 'other session');
  symlinkSync(other, path.join(mismatched, 'files/sonder-beta-live.json'));
  const wrongOwner = spawnSync('sh', ['-c', betaInspectConfigCommand(temporary).slice(1, -1)], { cwd: mismatched, encoding: 'utf8' });
  assert.equal(wrongOwner.stdout, 'FOREIGN\n');
  assert.equal(readFileSync(path.join(mismatched, 'files', other), 'utf8'), 'other session');
  const linked = tempDir('sonder-live-indirect-'); mkdirSync(path.join(linked, 'files'));
  writeFileSync(path.join(linked, 'secret'), 'foreign');
  symlinkSync('../secret', path.join(linked, 'files', temporary));
  symlinkSync(temporary, path.join(linked, 'files/sonder-beta-live.json'));
  const indirect = spawnSync('sh', ['-c', betaInspectConfigCommand(temporary).slice(1, -1)], { cwd: linked, encoding: 'utf8' });
  assert.equal(indirect.stdout, 'FOREIGN\n');
});

test('session inspection distinguishes absent, dangling, empty, unreadable and foreign state', () => {
  const root = tempDir('sonder-live-inspect-'); const files = path.join(root, 'files'); mkdirSync(files);
  const name = '.sonder-beta-live-0123456789abcdef', stage = path.join(files, name), link = path.join(files, 'sonder-beta-live.json');
  const inspect = command => spawnSync('sh', ['-c', command.slice(1, -1)], { cwd: root, encoding: 'utf8' }).stdout;
  assert.equal(inspect(betaInspectConfigCommand(name)), 'ABSENT\n');
  assert.equal(inspect(betaInspectTemporaryCommand(name)), 'ABSENT\n');
  symlinkSync(name, link);
  assert.equal(inspect(betaInspectConfigCommand(name)), 'DANGLING\n');
  writeFileSync(stage, '');
  assert.equal(inspect(betaInspectConfigCommand(name)), 'EMPTY\n');
  assert.equal(inspect(betaInspectTemporaryCommand(name)), 'EMPTY\n');
  writeFileSync(stage, 'fixture');
  assert.equal(inspect(betaInspectConfigCommand(name)), 'PRESENT\nfixture');
  assert.equal(inspect(betaInspectTemporaryCommand(name)), 'PRESENT\nfixture');
  const bin = path.join(root, 'bin'); mkdirSync(bin);
  writeFileSync(path.join(bin, 'readlink'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const failedReadlink = spawnSync('sh', ['-c', betaInspectConfigCommand(name).slice(1, -1)],
    { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } });
  assert.equal(failedReadlink.stdout, 'UNREADABLE\n');
  if (process.geteuid() !== 0) {
    chmodSync(stage, 0);
    assert.equal(inspect(betaInspectConfigCommand(name)), 'UNREADABLE\n');
    assert.equal(inspect(betaInspectTemporaryCommand(name)), 'UNREADABLE\n');
    chmodSync(stage, 0o600);
  }
  unlinkSync(link); symlinkSync('foreign-target', link);
  assert.equal(inspect(betaInspectConfigCommand(name)), 'FOREIGN\n');
  assert.equal(readFileSync(stage, 'utf8'), 'fixture');
});

test('concurrent atomic publications have one winner and preserve an existing directory', async () => {
  const root = tempDir('sonder-live-publish-race-'); mkdirSync(path.join(root, 'files'));
  const names = ['.sonder-beta-live-aaaaaaaaaaaaaaaa', '.sonder-beta-live-bbbbbbbbbbbbbbbb'];
  const children = names.map((name, index) => {
    const child = spawn('sh', ['-c', betaConfigPublishCommand(name).slice(1, -1)], { cwd: root, stdio: ['pipe', 'ignore', 'ignore'] });
    const done = once(child, 'close'); child.stdin.end(`fixture-${index}`); return done;
  });
  const codes = (await Promise.all(children)).map(([code]) => code);
  assert.equal(codes.filter(code => code === 0).length, 1);
  const winner = codes.indexOf(0);
  const config = path.join(root, 'files/sonder-beta-live.json');
  assert.equal(readlinkSync(config), names[winner]);
  assert.equal(readFileSync(config, 'utf8'), `fixture-${winner}`);

  const other = tempDir('sonder-live-publish-directory-'); mkdirSync(path.join(other, 'files'));
  const existing = path.join(other, 'files/sonder-beta-live.json'); mkdirSync(existing);
  const refused = spawnSync('sh', ['-c', betaConfigPublishCommand(names[0]).slice(1, -1)], { cwd: other, input: 'fixture', encoding: 'utf8' });
  assert.notEqual(refused.status, 0);
  assert.equal(lstatSync(existing).isDirectory(), true);
  const dangling = tempDir('sonder-live-publish-dangling-'); mkdirSync(path.join(dangling, 'files'));
  const existingLink = path.join(dangling, 'files/sonder-beta-live.json');
  symlinkSync('foreign', existingLink);
  const refusedLink = spawnSync('sh', ['-c', betaConfigPublishCommand(names[0]).slice(1, -1)], { cwd: dangling, input: 'fixture', encoding: 'utf8' });
  assert.notEqual(refusedLink.status, 0);
  assert.equal(readlinkSync(existingLink), 'foreign');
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

test('a replaced session file and tunnel remain until ownership is clear', async () => {
  const f = fixture();
  const session = await startLiveTransport(f.options, f.deps);
  f.setConfig('another session');
  await assert.rejects(session.close(), /could not be fully cleaned up/);
  assert.equal(f.mappings.size, 1);
  assert.equal(f.calls.some(args => Array.isArray(args) && args.at(-1)?.includes('SONDER_REMOVE_CONFIG')), false);
  f.setConfig('');
  await session.close();
  assert.equal(f.mappings.size, 0);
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

test('readiness waits for the native rendered and authenticated session marker', async () => {
  const f = fixture();
  let checks = 0;
  f.deps.ready = () => ++checks >= 4;
  const session = await startLiveTransport(f.options, f.deps);
  assert.equal(checks, 4);
  await session.close();
});

test('stopping during the bridge probe waits past its timeout and delayed process exit', async () => {
  const f = fixture();
  let stopped = false, waits = 0;
  f.options.isStopped = () => stopped;
  f.deps.ready = () => false;
  f.deps.pause = async () => {
    waits++;
    if (waits === 1) { stopped = true; f.setRunning(true); }
    if (waits === 66) f.setRunning(false);
  };
  await assert.rejects(startLiveTransport(f.options, f.deps), /stopped/);
  assert.equal(waits, 66);
  assert.equal(f.cleanedProfiles(), 1);
  assert.equal(f.mappings.size, 0);
});

test('a session that never proves rendering and API readiness fails closed', async () => {
  const f = fixture();
  f.deps.ready = () => false;
  await assert.rejects(startLiveTransport(f.options, f.deps), /did not become ready/);
  assert.equal(f.cleanedProfiles(), 1);
  assert.equal(f.mappings.size, 0);
});

test('confirmed stale ownership is recovered before a new selected-device session', async () => {
  const f = fixture();
  const oldConfig = JSON.stringify({ version: 1, relayPort: 42000, apiPort: 42000, capability: 'd'.repeat(64), profileId: 'e'.repeat(32) }) + '\n';
  f.setConfig(oldConfig); f.mappings.set(42000, 30012);
  let recovered = false;
  f.options.recovery.abandoned = () => [{
    state: { profileId: 'e'.repeat(32), config: oldConfig, configAttempted: true, profileAttempted: true,
      reverseUncertain: false, launchUncertain: false, temporary: '.sonder-beta-live-eeeeeeeeeeeeeeee', mappings: [{ device: 42000, host: 30012 }] },
    write() {}, finish() { recovered = true; },
  }];
  const session = await startLiveTransport(f.options, f.deps);
  assert.equal(recovered, true);
  assert.equal(f.mappings.has(42000), false);
  assert.equal(f.mappings.size, 1);
  await session.close();
});

test('ambiguous or replaced stale sessions are not touched', async () => {
  for (const ambiguous of [true, false]) {
    const f = fixture();
    f.setConfig('another session'); f.mappings.set(42000, 30012);
    const state = { profileId: 'e'.repeat(32), config: 'owned session', configAttempted: true, profileAttempted: true,
      reverseUncertain: ambiguous, launchUncertain: false, temporary: null, mappings: [{ device: 42000, host: 30012 }] };
    f.options.recovery.abandoned = () => [{ state, finish() { throw Error('must not finish'); } }];
    await assert.rejects(startLiveTransport(f.options, f.deps));
    assert.equal(f.mappings.get(42000), 30012);
    assert.equal(f.calls.some(args => Array.isArray(args) && args.includes('--remove')), false);
    assert.equal(f.cleanedProfiles(), 0);
  }
});
