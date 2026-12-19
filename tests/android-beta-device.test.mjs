import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';
import { BetaDeviceError, identityOf, inspectOnLeasedHost, installBeta, parseApk, parseTransport, selectDevice, validateApks, validateDeviceList } from '../scripts/android-beta-device.mjs';

const cert = 'a'.repeat(64);
const packageName = 'no.pecori.sonder.beta';
const apk = (version, certificate = cert, name = packageName) => ({ package: name, version, certificates: [certificate] });

function fixture() {
  const dir = tempDir('sonder-beta-device-');
  const transport = join(dir, 'transport');
  const selection = join(dir, 'selection');
  const candidate = join(dir, 'candidate.apk');
  const installed = join(dir, 'installed.apk');
  writeFileSync(transport, 'emulator-5554\n', { mode: 0o600 });
  writeFileSync(candidate, 'synthetic beta apk', { mode: 0o600 });
  const calls = [];
  let state = 'device', serial = 'fixture-hardware-id', model = 'Fixture emulator';
  let packagePath = 'package:/data/app/~~fixture==/no.pecori.sonder.beta-fixture==/base.apk\n';
  const deps = {
    inspectListener: () => {},
    adb(args, options) {
      calls.push(args);
      if (args[0] === 'devices') return `List of devices attached\nemulator-5554\t${state}\n`;
      if (args.at(-1) === 'get-state') return state + '\n';
      if (args.at(-1) === 'ro.serialno') return serial + '\n';
      if (args.at(-1) === 'ro.product.model') return model + '\n';
      if (args.includes('path')) return packagePath;
      if (args.includes('exec-out')) { writeSync(options.stdio[1], Buffer.from('synthetic installed apk')); return ''; }
      if (args.includes('install')) return 'Success\n';
      throw Error('Unexpected fake ADB call');
    },
  };
  return { dir, transport, selection, candidate, installed, calls, deps,
    setState: value => { state = value; }, setSerial: value => { serial = value; }, setModel: value => { model = value; },
    setPackagePath: value => { packagePath = value; } };
}

function choose(f) { selectDevice(f.transport, f.selection, 5037, f.deps); }
function update(f, report = { candidate: apk(4), installed: apk(3), expectedCertificate: cert }) {
  return installBeta({ selectionFile: f.selection, candidateFile: f.candidate, installedFile: f.installed,
    port: 5037, inspect: () => report }, f.deps);
}
function installCalls(f) { return f.calls.filter(args => args.includes('install')); }

test('a selection must be explicit, private and uniquely authorized', () => {
  const f = fixture();
  choose(f);
  const saved = JSON.parse(readFileSync(f.selection, 'utf8'));
  assert.equal(saved.identity, identityOf('fixture-hardware-id'));
  assert.notEqual(saved.identity, 'fixture-hardware-id');
  assert.throws(() => choose(f), BetaDeviceError);
  assert.throws(() => parseTransport('emulator-5554\nother'), BetaDeviceError);
  assert.throws(() => validateDeviceList('emulator-5554', 'List of devices attached\nemulator-5554\tdevice\nemulator-5554\tdevice\n'), BetaDeviceError);
  const g = fixture(); chmodSync(g.transport, 0o644);
  assert.throws(() => choose(g), BetaDeviceError);
});

test('an explicitly selected beta is updated only after package, signer, version and device checks', () => {
  const f = fixture(); choose(f); update(f);
  assert.equal(installCalls(f).length, 1);
  assert.deepEqual(installCalls(f)[0].slice(-3), ['install', '-r', f.candidate]);
  assert.ok(f.calls.filter(args => args.at(-1) === 'ro.serialno').length >= 3);
});

for (const scenario of [
  { name: 'an offline target', setup: f => f.setState('offline') },
  { name: 'an unauthorized target', setup: f => f.setState('unauthorized') },
  { name: 'a different device identity', setup: f => f.setSerial('another-fixture-device') },
  { name: 'a different model', setup: f => f.setModel('Another model') },
  { name: 'a stable package', report: { candidate: apk(4, cert, 'no.pecori.sonder'), installed: apk(3), expectedCertificate: cert } },
  { name: 'a changed signer', report: { candidate: apk(4, 'b'.repeat(64)), installed: apk(3), expectedCertificate: cert } },
  { name: 'an equal version', report: { candidate: apk(3), installed: apk(3), expectedCertificate: cert } },
  { name: 'an older version', report: { candidate: apk(2), installed: apk(3), expectedCertificate: cert } },
]) {
  test(`refuses ${scenario.name} without installing`, () => {
    const f = fixture(); choose(f); scenario.setup?.(f);
    assert.throws(() => update(f, scenario.report), BetaDeviceError);
    assert.equal(installCalls(f).length, 0);
  });
}

test('rejects multiple signers and invalid APK metadata', () => {
  assert.throws(() => validateApks({ ...apk(4), certificates: [cert, cert] }, apk(3), cert), BetaDeviceError);
  assert.throws(() => parseApk("package: name='no.pecori.sonder.beta' versionCode='4'", ''), BetaDeviceError);
});

test('refuses a missing target and unsafe or split installed packages', () => {
  assert.throws(() => validateDeviceList('emulator-5554', 'List of devices attached\n'), BetaDeviceError);
  for (const bad of [
    'package:/data/app/../elsewhere/base.apk\n',
    'package:/data/app/fixture/base.apk\npackage:/data/app/fixture/split.apk\n',
    'package:/data/app/fixture/base.apk;command\n',
  ]) {
    const f = fixture(); choose(f); f.setPackagePath(bad);
    assert.throws(() => update(f), BetaDeviceError);
    assert.equal(installCalls(f).length, 0);
  }
});

test('refuses an APK or target changed during inspection', () => {
  for (const change of [f => writeFileSync(f.candidate, 'changed'), f => f.setSerial('changed-hardware')]) {
    const f = fixture(); choose(f);
    assert.throws(() => installBeta({ selectionFile: f.selection, candidateFile: f.candidate, installedFile: f.installed,
      port: 5037, inspect: () => { change(f); return { candidate: apk(4), installed: apk(3), expectedCertificate: cert }; } }, f.deps), BetaDeviceError);
    assert.equal(installCalls(f).length, 0);
  }
});

test('leased inspection holds the owned transfer lock and records completed inspection', () => {
  const f = fixture();
  writeFileSync(f.installed, 'synthetic installed apk', { mode: 0o600 });
  const calls = [], phases = [];
  const report = { candidate: apk(4), installed: apk(3), expectedCertificate: cert };
  const result = inspectOnLeasedHost(f.candidate, f.installed, '/home/jahn/sonder-ci-tmp/sonder-beta-stage.fixture01', phase => phases.push(phase), (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, stdout: calls.length === 3 ? JSON.stringify(report) : '' };
  });
  assert.deepEqual(result, report);
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.command, 'ssh');
    assert.match(call.args.at(-1), /flock -x/);
  }
  assert.equal(calls[0].options.input.toString(), 'synthetic beta apk');
  assert.equal(calls[1].options.input.toString(), 'synthetic installed apk');
  assert.match(calls[2].args.at(-1), /transfer-inspection-finished/);
  assert.deepEqual(phases, ['pending transfer-candidate-finished\n', 'local\n', 'pending transfer-installed-finished\n', 'local\n', 'pending transfer-inspection-finished\n', 'local\n']);
});

test('a rejected inspection completes locally while a disconnected transfer remains uncertain', () => {
  for (const scenario of [{ failAt: 3, status: 1, final: 'local\n' }, { failAt: 1, status: 255, final: 'pending transfer-candidate-finished\n' }]) {
    const f = fixture();
    writeFileSync(f.installed, 'synthetic installed apk', { mode: 0o600 });
    const phases = [];
    let count = 0;
    assert.throws(() => inspectOnLeasedHost(f.candidate, f.installed, '/home/jahn/sonder-ci-tmp/sonder-beta-stage.fixture01',
      phase => phases.push(phase), () => ({ status: ++count === scenario.failAt ? scenario.status : 0, stdout: '' })), BetaDeviceError);
    assert.equal(phases.at(-1), scenario.final);
  }
});
