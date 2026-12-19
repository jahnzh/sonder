import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';

const script = resolve('scripts/android-beta-update.sh');
function fixture() {
  const root = tempDir('sonder-beta-update-');
  const bin = join(root, 'bin');
  const marker = join(root, 'device-accessed');
  mkdirSync(bin);
  writeFileSync(join(bin, 'node'), '#!/bin/sh\nprintf accessed > "$STUB_DEVICE_MARKER"\nexit 99\n', { mode: 0o700 });
  writeFileSync(join(bin, 'findmnt'), '#!/bin/sh\nif [ "${STUB_BAD_MOUNT:-}" = 1 ]; then echo /; else echo /mnt/usb_4t_1; fi\n', { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SONDER_BETA_SCRATCH: root, STUB_DEVICE_MARKER: marker };
  const run = (args, overrides = {}) => spawnSync('bash', [script, ...args], {
    cwd: resolve('.'), env: { ...env, ...overrides }, encoding: 'utf8', timeout: 10000,
  });
  return { root, marker, run };
}

test('refuses missing scratch or an existing APK before touching the device', () => {
  const f = fixture();
  const output = join(f.root, 'existing.apk');
  writeFileSync(output, 'existing', { mode: 0o600 });
  assert.notEqual(f.run(['selection', output], { SONDER_BETA_SCRATCH: '' }).status, 0);
  assert.notEqual(f.run(['selection', output]).status, 0);
  assert.equal(readFileSync(output, 'utf8'), 'existing');
  assert.equal(existsSync(f.marker), false);
});

test('refuses a nonprivate baseline before touching the device', () => {
  const f = fixture();
  const baseline = join(f.root, 'baseline.apk');
  writeFileSync(baseline, 'fixture', { mode: 0o644 });
  chmodSync(baseline, 0o644);
  assert.notEqual(f.run(['selection', join(f.root, 'next.apk'), baseline]).status, 0);
  assert.equal(existsSync(f.marker), false);
});

test('refuses an unapproved filesystem before touching the device', () => {
  const f = fixture();
  assert.notEqual(f.run(['selection', join(f.root, 'next.apk')], { STUB_BAD_MOUNT: '1' }).status, 0);
  assert.equal(existsSync(f.marker), false);
});

function simulateRunner(f) {
  const bin = join(f.root, 'bin');
  const operations = join(f.root, 'operations');
  const apk = join(f.root, 'synthetic.apk');
  const lease = join(f.root, 'lease.py');
  writeFileSync(apk, 'synthetic beta package', { mode: 0o600 });
  writeFileSync(join(bin, 'node'), '#!/bin/sh\nprintf "%s\\n" "$2" >> "$STUB_OPERATIONS"\nexit 0\n', { mode: 0o700 });
  writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env python3
import os, sys
command = ' '.join(sys.argv[1:])
if 'bash -s' in command:
    print('0')
elif 'android-beta-build-remote.sh' in command:
    with open(os.environ['STUB_OPERATIONS'], 'a') as out: out.write('build\\n')
    if os.environ.get('STUB_BUILD_FAIL') == '1': sys.exit(1)
`, { mode: 0o700 });
  writeFileSync(join(bin, 'scp'), `#!/usr/bin/env python3
import os, shutil, sys
source, target = sys.argv[-2:]
if source.startswith('lisa:') and source.endswith('/signed.apk'):
    shutil.copyfile(os.environ['STUB_FAKE_APK'], target)
`, { mode: 0o700 });
  writeFileSync(lease, `import os
def tool_fleet_resources():
    return {'hosts': {'lisa': {'reachable': True, 'memory_mib': {'available': 8192}}}}
def tool_advisory_lease(payload):
    with open(os.environ['STUB_OPERATIONS'], 'a') as out: out.write(payload['action'] + '\\n')
    return {'acquired': True} if payload['action'] == 'acquire' else {'released': True}
`);
  return { operations, env: { STUB_OPERATIONS: operations, STUB_FAKE_APK: apk, SONDER_ANDI_OPS_MODULE: lease } };
}

test('one command coordinates a build and updates only after the build succeeds', () => {
  const f = fixture();
  const simulation = simulateRunner(f);
  const output = join(f.root, 'new.apk');
  const run = f.run(['private-selection', output], simulation.env);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(readFileSync(output, 'utf8'), 'synthetic beta package');
  assert.deepEqual(readFileSync(simulation.operations, 'utf8').trim().split('\n'), ['verify', 'acquire', 'build', 'update', 'release']);
});

test('a failed build releases its lease without updating the device', () => {
  const f = fixture();
  const simulation = simulateRunner(f);
  const output = join(f.root, 'new.apk');
  const run = f.run(['private-selection', output], { ...simulation.env, STUB_BUILD_FAIL: '1' });
  assert.notEqual(run.status, 0);
  assert.equal(existsSync(output), false);
  assert.deepEqual(readFileSync(simulation.operations, 'utf8').trim().split('\n'), ['verify', 'acquire', 'build', 'release']);
});
