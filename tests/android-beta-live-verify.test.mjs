import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';

function fixture() {
  const root = tempDir('sonder-beta-live-verify-');
  const repo = join(root, 'repo'), bin = join(root, 'bin'), scratch = join(root, 'scratch');
  for (const dir of [repo, bin, scratch, join(repo, 'scripts')]) mkdirSync(dir);
  for (const name of ['android-beta-live-verify.sh', 'android-beta-source.py', 'android-host-lease.py', 'android-beta-device.mjs',
    'android-beta-live-capture.mjs', 'android-beta-live-inspect.mjs', 'android-emulator-processes.sh']) {
    copyFileSync(resolve('scripts', name), join(repo, 'scripts', name));
  }
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  assert.equal(spawnSync('git', ['-C', repo, 'add', '.']).status, 0);
  const operations = join(root, 'operations');
  writeFileSync(join(bin, 'findmnt'), '#!/bin/sh\necho /mnt/usb_4t_1\n', { mode: 0o700 });
  writeFileSync(join(bin, 'node'), '#!/bin/sh\nprintf "capture\\n" >> "$STUB_OPERATIONS"\nprintf "synthetic beta apk" > "$3"\nchmod 600 "$3"\n', { mode: 0o700 });
  writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env python3
import os,sys
command=' '.join(sys.argv[1:])
if 'bash -s' in command: print('0')
elif 'transfer-inspect-finished' in command and 'flock -x' in command and os.environ.get('STUB_VERIFY_FAIL')=='1': sys.exit(1)
elif 'transfer-helpers-finished' in command and 'flock -x' in command and os.environ.get('STUB_UNCERTAIN')=='1': sys.exit(255)
elif 'test -f' in command and 'transfer-helpers-finished' in command and os.environ.get('STUB_UNCERTAIN')=='1': sys.exit(1)
`, { mode: 0o700 });
  const lease = join(root, 'lease.py');
  writeFileSync(lease, ["import os", "def tool_fleet_resources(): return {'hosts': {'lisa': {'reachable': True, 'memory_mib': {'available': 8192}}}}",
    "def tool_advisory_lease(payload):", "    with open(os.environ['STUB_OPERATIONS'], 'a') as out: out.write(payload['action']+'\\n')",
    "    return {'acquired': True} if payload['action']=='acquire' else {'released': True}", ''].join('\n'));
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SONDER_BETA_SCRATCH: scratch,
    SONDER_ANDI_OPS_MODULE: lease, STUB_OPERATIONS: operations };
  const run = (overrides = {}) => spawnSync('bash', [join(repo, 'scripts/android-beta-live-verify.sh'), 'private-selection'], {
    cwd: repo, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 10000,
  });
  return { root, repo, operations, run };
}

test('live verification captures one selected beta twice and releases its host reservation', () => {
  const f = fixture();
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(f.operations, 'utf8').trim().split('\n'), ['capture', 'acquire', 'capture', 'release']);
});

test('a rejected signer releases a completed host reservation', () => {
  const f = fixture();
  assert.notEqual(f.run({ STUB_VERIFY_FAIL: '1' }).status, 0);
  assert.deepEqual(readFileSync(f.operations, 'utf8').trim().split('\n'), ['capture', 'acquire', 'release']);
});

test('an uncertain transfer retains its host reservation', () => {
  const f = fixture();
  assert.notEqual(f.run({ STUB_UNCERTAIN: '1' }).status, 0);
  assert.deepEqual(readFileSync(f.operations, 'utf8').trim().split('\n'), ['capture', 'acquire']);
});

test('live verification rejects indexed signing credentials before capture or transfer', () => {
  const f = fixture();
  const secretName = join(f.repo, 'android/release-signing-password.txt');
  mkdirSync(dirname(secretName)); writeFileSync(secretName, 'synthetic');
  assert.equal(spawnSync('git', ['-C', f.repo, 'add', '.']).status, 0);
  assert.notEqual(f.run().status, 0);
  assert.equal(existsSync(f.operations), false);
});
