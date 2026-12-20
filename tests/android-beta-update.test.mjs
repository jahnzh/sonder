import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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
  // CI runs from a source archive. Give the wrapper a real, isolated index.
  const checkout = join(root, 'checkout');
  const run = (args, overrides = {}) => {
    if (!existsSync(checkout)) {
      mkdirSync(join(checkout, 'scripts'), { recursive: true });
      for (const file of ['android-beta-update.sh', 'android-beta-source.py', 'android-host-lease.py',
        'android-emulator-processes.sh', 'android-beta-device.mjs', 'android-beta-build-remote.sh']) {
        copyFileSync(resolve('scripts', file), join(checkout, 'scripts', file));
      }
      assert.equal(spawnSync('git', ['init', '-q', checkout]).status, 0);
      assert.equal(spawnSync('git', ['-C', checkout, 'add', 'scripts']).status, 0);
    }
    return spawnSync('bash', [join(checkout, 'scripts/android-beta-update.sh'), ...args], {
      cwd: checkout, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 10000,
    });
  };
  return { root, marker, run };
}

test('refuses missing scratch or an existing APK before touching the device', () => {
  const f = fixture();
  const output = join(f.root, 'existing.apk');
  writeFileSync(output, 'existing', { mode: 0o600 });
  assert.notEqual(f.run(['--update', 'selection', output], { SONDER_BETA_SCRATCH: '' }).status, 0);
  assert.notEqual(f.run(['--update', 'selection', output]).status, 0);
  assert.equal(readFileSync(output, 'utf8'), 'existing');
  assert.equal(existsSync(f.marker), false);
});

test('refuses a nonprivate baseline before touching the device', () => {
  const f = fixture();
  const baseline = join(f.root, 'baseline.apk');
  writeFileSync(baseline, 'fixture', { mode: 0o644 });
  chmodSync(baseline, 0o644);
  assert.notEqual(f.run(['--update', 'selection', join(f.root, 'next.apk'), '--initialize', baseline]).status, 0);
  assert.equal(existsSync(f.marker), false);
});

test('refuses an unapproved filesystem before touching the device', () => {
  const f = fixture();
  assert.notEqual(f.run(['--update', 'selection', join(f.root, 'next.apk')], { STUB_BAD_MOUNT: '1' }).status, 0);
  assert.equal(existsSync(f.marker), false);
});

function simulateRunner(f) {
  const bin = join(f.root, 'bin');
  const operations = join(f.root, 'operations');
  const apk = join(f.root, 'synthetic.apk');
  const lease = join(f.root, 'lease.py');
  writeFileSync(apk, 'synthetic beta package', { mode: 0o600 });
  writeFileSync(join(bin, 'node'), '#!/bin/sh\nprintf "%s\\n" "$2" >> "$STUB_OPERATIONS"\nif [ "$2" = update ] && [ "${STUB_REQUIRE_PRIVATE_PHASE:-}" = 1 ] && [ "$(stat -c %a "$7")" != 600 ]; then echo "The phase file is not private" >&2; exit 1; fi\nif [ "$2" = update ] && [ -n "${STUB_UPDATE_FAILURE:-}" ]; then if [ -n "${7:-}" ]; then if [ "$STUB_UPDATE_FAILURE" = pending ]; then printf "pending transfer-candidate-finished\\n" > "$7"; else printf "local\\n" > "$7"; fi; fi; exit 1; fi\nexit 0\n', { mode: 0o700 });
  writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env python3
import os, pathlib, re, shutil, subprocess, sys
command = ' '.join(sys.argv[1:])
if 'bash -s' in command:
    print('0')
elif os.environ.get('STUB_REAL_ENOSPC') == '1' and 'transfer-source-finished' in command and 'flock -x' in command:
    stage = os.environ['STUB_REMOTE_STAGE']
    pathlib.Path(stage).mkdir(mode=0o700)
    pathlib.Path(stage, 'transfer.lock').touch(mode=0o600)
    command = re.sub(r'/home/jahn/sonder-ci-tmp/sonder-beta-stage\\.[A-Za-z0-9]+', stage, command.split('lisa ', 1)[1])
    env = dict(os.environ, LD_PRELOAD=os.environ['STUB_ENOSPC_SHIM'], BETA_TEST_ENOSPC_ROOT=stage, BETA_TEST_ENOSPC_LOG=os.environ['STUB_ENOSPC_LOG'])
    result = subprocess.run(['/bin/bash', '-c', command], stdin=sys.stdin, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    sys.exit(result.returncode)
elif os.environ.get('STUB_REAL_ENOSPC') == '1' and 'flock -n' in command and 'test -f' not in command:
    sys.exit(subprocess.run(['flock', '-n', os.path.join(os.environ['STUB_REMOTE_STAGE'], 'transfer.lock'), 'true']).returncode)
elif os.environ.get('STUB_REAL_ENOSPC') == '1' and 'python3 -' in command:
    shutil.rmtree(os.environ['STUB_REMOTE_STAGE'])
    with open(os.environ['STUB_OPERATIONS'], 'a') as out: out.write('stage-removed\\n')
elif 'test -f' in command and 'transfer-' in command:
    if 'transfer-finished' in command or ('transfer-device-finished' in command and os.environ.get('STUB_UPDATE_FAILURE')) or ('transfer-candidate-finished' in command and os.environ.get('STUB_UPDATE_FAILURE') == 'pending') or os.environ.get('STUB_TRANSFER_PENDING') == '1' or os.environ.get('STUB_INODE_EXHAUSTED') == '1' or ('flock -n' in command and os.environ.get('STUB_TRANSFER_LOCKED') == '1'): sys.exit(1)
elif 'flock -n' in command and os.environ.get('STUB_TRANSFER_LOCKED') == '1':
    sys.exit(1)
elif 'transfer-output-finished' in command:
    if 'flock -x' not in command: sys.exit(90)
    with open(os.environ['STUB_FAKE_APK'], 'rb') as source: sys.stdout.buffer.write(source.read())
elif any(('transfer-' + name + '-finished') in command for name in ['source', 'baseline', 'extract']):
    if 'flock -x' not in command: sys.exit(90)
    if ('transfer-' + os.environ.get('STUB_TRANSFER_FAIL', 'none') + '-finished') in command: sys.exit(255 if os.environ.get('STUB_TRANSFER_PENDING') == '1' else 1)
elif 'tar -xzf' in command and os.environ.get('STUB_TRANSFER_FAIL') == 'extract':
    sys.exit(1)
elif 'android-beta-build-remote.sh' in command:
    with open(os.environ['STUB_OPERATIONS'], 'a') as out: out.write('build\\n')
    if os.environ.get('STUB_BUILD_FAIL') == '1': sys.exit(1)
`, { mode: 0o700 });
  writeFileSync(join(bin, 'scp'), `#!/usr/bin/env python3
import os, shutil, sys
source, target = sys.argv[-2:]
if (source.endswith('source.tgz') and os.environ.get('STUB_TRANSFER_FAIL') == 'source') or (source.endswith('baseline.apk') and os.environ.get('STUB_TRANSFER_FAIL') == 'baseline'):
    sys.exit(1)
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

test('a completed marker with a still-held transfer lock retains the lease', () => {
  const f = fixture();
  const simulation = simulateRunner(f);
  const result = f.run(['--build-only', join(f.root, 'failed.apk')], {
    ...simulation.env, STUB_TRANSFER_FAIL: 'source', STUB_TRANSFER_LOCKED: '1',
  });
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(simulation.operations, 'utf8').trim().split('\n').includes('release'), false);
});

test('a confirmed failed transfer cleans up when inode exhaustion also prevents its marker', () => {
  const f = fixture();
  const simulation = simulateRunner(f);
  const result = f.run(['--build-only', join(f.root, 'failed.apk')], {
    ...simulation.env, STUB_TRANSFER_FAIL: 'source', STUB_INODE_EXHAUSTED: '1',
  });
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(simulation.operations, 'utf8').trim().split('\n').includes('release'), true);
});

test('injected ENOSPC on archive and exit marker still releases the verified owned run', () => {
  const f = fixture();
  const simulation = simulateRunner(f);
  const shim = join(f.root, 'enospc.so');
  const log = join(f.root, 'faults');
  const remote = join(f.root, 'remote-stage');
  const compiler = spawnSync('cc', ['-shared', '-fPIC', '-o', shim, resolve('tests/fixtures/android-beta-enospc.c'), '-ldl'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(compiler.status, 0, compiler.stderr);
  const result = f.run(['--build-only', join(f.root, 'failed.apk')], {
    ...simulation.env, STUB_REAL_ENOSPC: '1', STUB_REMOTE_STAGE: remote, STUB_ENOSPC_SHIM: shim, STUB_ENOSPC_LOG: log,
  });
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(log, 'utf8'), 'am');
  assert.equal(existsSync(remote), false);
  assert.deepEqual(readFileSync(simulation.operations, 'utf8').trim().split('\n'), ['acquire', 'stage-removed', 'release']);
});

test('one command coordinates a build and updates only after the build succeeds', () => {
  const f = fixture();
  const simulation = simulateRunner(f);
  const output = join(f.root, 'new.apk');
  const run = f.run(['--update', 'private-selection', output], simulation.env);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(readFileSync(output, 'utf8'), 'synthetic beta package');
  assert.deepEqual(readFileSync(simulation.operations, 'utf8').trim().split('\n'), ['verify', 'acquire', 'build', 'update', 'release']);
});

test('the full updater creates its phase file privately under an inherited default ACL', () => {
  const f = fixture();
  const acl = `import ctypes,sys
lib=ctypes.CDLL('libacl.so.1',use_errno=True)
lib.acl_from_text.argtypes=[ctypes.c_char_p]; lib.acl_from_text.restype=ctypes.c_void_p
lib.acl_set_file.argtypes=[ctypes.c_char_p,ctypes.c_int,ctypes.c_void_p]; lib.acl_set_file.restype=ctypes.c_int
lib.acl_free.argtypes=[ctypes.c_void_p]
value=lib.acl_from_text(b'u::rwx,g::rwx,o::rwx')
if not value or lib.acl_set_file(sys.argv[1].encode(),0x4000,value): raise OSError(ctypes.get_errno(),'could not set fixture ACL')
lib.acl_free(value)
`;
  const configured = spawnSync('python3', ['-c', acl, f.root], { encoding: 'utf8', timeout: 10000 });
  assert.equal(configured.status, 0, configured.stderr);
  const simulation = simulateRunner(f);
  const result = f.run(['--update', 'private-selection', join(f.root, 'acl.apk')], { ...simulation.env, STUB_REQUIRE_PRIVATE_PHASE: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(simulation.operations, 'utf8').trim().split('\n'), ['verify', 'acquire', 'build', 'update', 'release']);
});

for (const stage of ['source', 'baseline', 'extract']) {
  for (const pending of [false, true]) {
    test(`${stage} transfer failure ${pending ? 'retains an uncertain lease' : 'cleans a verified completed run'}`, () => {
      const f = fixture();
      const simulation = simulateRunner(f);
      const baseline = join(f.root, 'baseline.apk');
      writeFileSync(baseline, 'synthetic baseline', { mode: 0o600 });
      const output = join(f.root, 'failed.apk');
      const result = f.run(['--build-only', output, '--initialize', baseline], {
        ...simulation.env, STUB_TRANSFER_FAIL: stage, STUB_TRANSFER_PENDING: pending ? '1' : '0',
      });
      assert.notEqual(result.status, 0);
      assert.equal(existsSync(output), false);
      const operations = readFileSync(simulation.operations, 'utf8').trim().split('\n');
      assert.equal(operations.includes('release'), !pending, result.stderr);
      assert.equal(operations.includes('build'), false);
    });
  }
}

test('a failed build releases its lease without updating the device', () => {
  const f = fixture();
  const simulation = simulateRunner(f);
  const output = join(f.root, 'new.apk');
  const run = f.run(['--update', 'private-selection', output], { ...simulation.env, STUB_BUILD_FAIL: '1' });
  assert.notEqual(run.status, 0);
  assert.equal(existsSync(output), false);
  assert.deepEqual(readFileSync(simulation.operations, 'utf8').trim().split('\n'), ['verify', 'acquire', 'build', 'release']);
});

for (const failure of ['disconnect', 'inspection-rejected']) {
  test(`a ${failure} after the build releases the verified owned reservation`, () => {
    const f = fixture();
    const simulation = simulateRunner(f);
    const output = join(f.root, 'candidate.apk');
    const result = f.run(['--update', 'private-selection', output], { ...simulation.env, STUB_UPDATE_FAILURE: failure });
    assert.notEqual(result.status, 0);
    assert.deepEqual(readFileSync(simulation.operations, 'utf8').trim().split('\n'), ['verify', 'acquire', 'build', 'update', 'release']);
  });
}

test('an uncertain installed-package transfer still retains its reservation', () => {
  const f = fixture();
  const simulation = simulateRunner(f);
  const result = f.run(['--update', 'private-selection', join(f.root, 'candidate.apk')], { ...simulation.env, STUB_UPDATE_FAILURE: 'pending' });
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(simulation.operations, 'utf8').trim().split('\n').includes('release'), false);
});

test('build-only never reads a selection or invokes ADB, while updates require opt-in', () => {
  const f = fixture();
  const simulation = simulateRunner(f);
  const output = join(f.root, 'build-only.apk');
  const run = f.run(['--build-only', output], simulation.env);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(readFileSync(output, 'utf8'), 'synthetic beta package');
  assert.deepEqual(readFileSync(simulation.operations, 'utf8').trim().split('\n'), ['acquire', 'build', 'release']);
  assert.notEqual(f.run(['private-selection', join(f.root, 'implicit.apk')], simulation.env).status, 0);
});

test('rejects indexed signing material before making an archive or contacting the host', () => {
  for (const filename of ['signing.properties', 'release-signing-config.json', 'android/release-signing-password.txt', 'android/release-signing-passphrase.json', 'android/keystore-passwd.txt', 'android/signing-credential.json', 'android/signing-token.json', 'android/release-keypass.txt', 'keys/alias-passphrase.txt', 'docs/sign-in/signing-password.txt', 'docs/sign/in/signing/password.md', 'tests/android-sign-in-sign-password.ts', 'src/auth/sign.in.keystore.secret.txt', 'private_key.txt', 'docs/private-key.md', 'docs/signing-secrets.md', 'fixture.PEM', 'nested/private.key', 'release.p12', 'release.jks', 'certificate.crt', 'id_ed25519']) {
    const f = fixture();
    const repo = join(f.root, 'repo');
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    copyFileSync(script, join(repo, 'scripts/android-beta-update.sh'));
    const verifier = resolve('scripts/android-beta-source.py');
    if (existsSync(verifier)) copyFileSync(verifier, join(repo, 'scripts/android-beta-source.py'));
    const file = join(repo, filename);
    mkdirSync(resolve(file, '..'), { recursive: true });
    writeFileSync(file, 'synthetic');
    for (const name of ['tar', 'ssh', 'scp']) {
      writeFileSync(join(f.root, 'bin', name), '#!/bin/sh\nprintf accessed > "$STUB_DEVICE_MARKER"\nexit 99\n', { mode: 0o700 });
    }
    assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
    assert.equal(spawnSync('git', ['-C', repo, 'add', '.']).status, 0);
    const result = spawnSync('bash', [join(repo, 'scripts/android-beta-update.sh'), '--build-only', join(f.root, 'out.apk')], {
      cwd: repo, env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, SONDER_BETA_SCRATCH: f.root, STUB_DEVICE_MARKER: f.marker }, encoding: 'utf8', timeout: 10000,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /signing material/i, filename);
    assert.equal(existsSync(f.marker), false);
  }
});

test('rejects an indexed path redirected through a symlink before contacting the host', () => {
  const f = fixture();
  const repo = join(f.root, 'repo');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(join(repo, 'tracked'));
  copyFileSync(script, join(repo, 'scripts/android-beta-update.sh'));
  copyFileSync(resolve('scripts/android-beta-source.py'), join(repo, 'scripts/android-beta-source.py'));
  writeFileSync(join(repo, 'tracked/ordinary.txt'), 'safe source');
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  assert.equal(spawnSync('git', ['-C', repo, 'add', '.']).status, 0);
  rmSync(join(repo, 'tracked'), { recursive: true });
  const other = join(f.root, 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'ordinary.txt'), 'private synthetic fixture');
  symlinkSync(other, join(repo, 'tracked'));
  const result = spawnSync('bash', [join(repo, 'scripts/android-beta-update.sh'), '--build-only', join(f.root, 'out.apk')], {
    cwd: repo, env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, SONDER_BETA_SCRATCH: f.root, STUB_DEVICE_MARKER: f.marker }, encoding: 'utf8', timeout: 10000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /linked or non-directory parent/i);
  assert.equal(existsSync(f.marker), false);
});

test('permits ordinary design and Android signing documentation in the source list', () => {
  const f = fixture();
  const repo = join(f.root, 'repo');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(join(repo, 'docs'));
  mkdirSync(join(repo, 'tests'));
  copyFileSync(script, join(repo, 'scripts/android-beta-update.sh'));
  copyFileSync(resolve('scripts/android-beta-source.py'), join(repo, 'scripts/android-beta-source.py'));
  writeFileSync(join(repo, 'scripts/android-signing-helper.ts'), 'export const helper = true;');
  for (const name of ['designing-a-layout.md', 'android-signing-guide.md', 'android-auth-token.md', 'release-password-reset.md']) {
    writeFileSync(join(repo, 'docs', name), 'ordinary documentation');
  }
  for (const name of ['android-password-reset.test.ts', 'release-auth-token.test.ts']) {
    writeFileSync(join(repo, 'tests', name), 'ordinary test');
  }
  for (const name of ['tests/android-sign-in-token.test.ts', 'docs/android-sign-in-password.md', 'src/auth/sign-in-token.ts',
    'docs/sign_in_token.md', 'docs/sign.in.password.md', 'docs/sign in token.md', 'docs/sign/in/password.md']) {
    const file = join(repo, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'ordinary authentication');
  }
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  assert.equal(spawnSync('git', ['-C', repo, 'add', '.']).status, 0);
  writeFileSync(join(f.root, 'bin', 'tar'), '#!/bin/sh\nprintf archived > "$STUB_DEVICE_MARKER"\nexit 99\n', { mode: 0o700 });
  const result = spawnSync('bash', [join(repo, 'scripts/android-beta-update.sh'), '--build-only', join(f.root, 'out.apk')], {
    cwd: repo, env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, SONDER_BETA_SCRATCH: f.root, STUB_DEVICE_MARKER: f.marker }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(existsSync(f.marker), true, result.stderr);
  assert.equal(readFileSync(f.marker, 'utf8'), 'archived');
});
