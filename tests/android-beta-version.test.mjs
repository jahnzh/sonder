import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';

const script = resolve('scripts/android-beta-version.py');
const certificate = 'a'.repeat(64);

function fixture({ packageName = 'no.pecori.sonder.beta', signer = certificate, version = 3 } = {}) {
  const dir = tempDir('sonder-beta-version-');
  const keys = join(dir, 'signing');
  const tools = join(dir, 'tools');
  const baseline = join(dir, 'baseline.apk');
  mkdirSync(keys, { mode: 0o700 });
  mkdirSync(tools, { mode: 0o700 });
  writeFileSync(join(keys, 'certificate.sha256'), certificate + '\n', { mode: 0o600 });
  writeFileSync(baseline, 'synthetic APK', { mode: 0o600 });
  writeFileSync(join(tools, 'aapt'), `#!/bin/sh\nprintf "%s\\n" "package: name='${packageName}' versionCode='${version}'"\n`, { mode: 0o700 });
  writeFileSync(join(tools, 'apksigner'), `#!/bin/sh\nprintf '%s\\n' 'Signer #1 certificate SHA-256 digest: ${signer}'\n`, { mode: 0o700 });
  return { dir, keys, tools, baseline, state: join(keys, 'version-code'), ledger: join(dir, 'independent-history') };
}

function allocate(f, initialize = false) {
  const option = initialize === 'adopt' ? '--adopt-history' : '--initialize';
  return spawnSync('python3', [script, f.keys, f.tools, f.ledger, ...(initialize ? [option, f.baseline] : [])], { encoding: 'utf8', timeout: 10000 });
}

test('initializes only from an existing beta APK and allocates newer versions persistently', () => {
  const f = fixture();
  assert.notEqual(allocate(f).status, 0);
  assert.equal(existsSync(f.state), false);
  assert.equal(allocate(f, true).stdout.trim(), '4');
  assert.equal(allocate(f).stdout.trim(), '5');
  assert.equal(readFileSync(f.state, 'utf8'), '5\n');
});

test('never reinitializes after losing the allocated state', () => {
  const f = fixture();
  assert.equal(allocate(f, true).stdout.trim(), '4');
  assert.equal(allocate(f).stdout.trim(), '5');
  rmSync(f.state);
  assert.notEqual(allocate(f).status, 0);
  assert.notEqual(allocate(f, true).status, 0);
  assert.equal(existsSync(f.state), false);
});

test('a missing initialization sentinel cannot be recreated over an existing counter', () => {
  const f = fixture();
  assert.equal(allocate(f, true).stdout.trim(), '4');
  rmSync(join(f.keys, 'version.lock'));
  assert.notEqual(allocate(f).status, 0);
  assert.notEqual(allocate(f, true).status, 0);
  assert.equal(readFileSync(f.state, 'utf8'), '4\n');
});

test('rejects a numerically valid counter rollback after allocating newer versions', () => {
  const f = fixture();
  assert.equal(allocate(f, true).stdout.trim(), '4');
  assert.equal(allocate(f).stdout.trim(), '5');
  writeFileSync(f.state, '3\n');
  assert.notEqual(allocate(f).status, 0);
  assert.notEqual(allocate(f, true).status, 0);
  assert.equal(readFileSync(f.state, 'utf8'), '3\n');
});

test('restoring the entire signing state after a newer allocation cannot reissue a version', () => {
  const f = fixture();
  assert.equal(allocate(f, true).stdout.trim(), '4');
  const backup = join(f.dir, 'old-signing-backup');
  cpSync(f.keys, backup, { recursive: true, preserveTimestamps: true });
  assert.equal(allocate(f).stdout.trim(), '5');
  rmSync(f.keys, { recursive: true });
  cpSync(backup, f.keys, { recursive: true, preserveTimestamps: true });
  chmodSync(f.keys, 0o700);
  assert.notEqual(allocate(f).status, 0);
  assert.notEqual(allocate(f, true).status, 0);
  assert.notEqual(allocate(f, 'adopt').status, 0);
});

test('missing independent history cannot be silently recreated', () => {
  const f = fixture();
  assert.equal(allocate(f, true).stdout.trim(), '4');
  rmSync(f.ledger, { recursive: true });
  assert.notEqual(allocate(f).status, 0);
  assert.notEqual(allocate(f, 'adopt').status, 0);
  assert.notEqual(allocate(f, true).status, 0);
});

test('adopts verified original history once and rejects a damaged watermark or marker', () => {
  const f = fixture({ version: 7 });
  writeFileSync(join(f.keys, 'version.lock'), '', { mode: 0o600 });
  writeFileSync(f.state, '7\n', { mode: 0o600 });
  assert.equal(allocate(f, 'adopt').stdout.trim(), '8');
  writeFileSync(join(f.keys, 'version.lock'), '');
  assert.notEqual(allocate(f).status, 0);
  assert.equal(readFileSync(f.state, 'utf8'), '8\n');
  writeFileSync(join(f.keys, 'version.lock'), '8\n');
  rmSync(join(f.keys, 'version-initialized'));
  assert.notEqual(allocate(f).status, 0);
});

test('rejecting an older signed baseline leaves history adoption retryable', () => {
  const f = fixture({ version: 6 });
  writeFileSync(join(f.keys, 'version.lock'), '', { mode: 0o600 });
  writeFileSync(f.state, '7\n', { mode: 0o600 });
  assert.notEqual(allocate(f, 'adopt').status, 0);
  assert.equal(existsSync(join(f.keys, 'external-version-history')), false);
  assert.equal(existsSync(f.ledger), false);
  writeFileSync(join(f.tools, 'aapt'), '#!/bin/sh\nprintf "%s\\n" "package: name=\'no.pecori.sonder.beta\' versionCode=\'7\'"\n', { mode: 0o700 });
  assert.equal(allocate(f, 'adopt').stdout.trim(), '8');
});

for (const options of [
  { packageName: 'no.pecori.sonder' },
  { signer: 'b'.repeat(64) },
  { version: 0 },
]) {
  test(`rejects an invalid baseline ${Object.keys(options)[0]}`, () => {
    const f = fixture(options);
    assert.notEqual(allocate(f, true).status, 0);
    assert.equal(existsSync(f.state), false);
  });
}

test('rejects nonprivate and corrupted version state', () => {
  const f = fixture();
  assert.equal(allocate(f, true).stdout.trim(), '4');
  writeFileSync(f.state, '3\n', { mode: 0o600 });
  chmodSync(f.state, 0o644);
  assert.notEqual(allocate(f).status, 0);
  chmodSync(f.state, 0o600);
  writeFileSync(f.state, 'invalid\n');
  assert.notEqual(allocate(f).status, 0);
  assert.equal(readFileSync(f.state, 'utf8'), 'invalid\n');
});

test('refuses a symlink in place of the version state', () => {
  const f = fixture();
  assert.equal(allocate(f, true).stdout.trim(), '4');
  rmSync(f.state);
  const target = join(f.keys, 'other');
  writeFileSync(target, '3\n', { mode: 0o600 });
  symlinkSync(target, f.state);
  assert.notEqual(allocate(f).status, 0);
  assert.equal(readFileSync(target, 'utf8'), '3\n');
});

test('rejects multiple baseline signers and an exhausted counter', () => {
  const f = fixture();
  writeFileSync(join(f.tools, 'apksigner'), `#!/bin/sh\nprintf '%s\\n' 'Signer #1 certificate SHA-256 digest: ${certificate}' 'Signer #2 certificate SHA-256 digest: ${certificate}'\n`, { mode: 0o700 });
  assert.notEqual(allocate(f, true).status, 0);
  assert.equal(existsSync(f.state), false);
  assert.equal(allocate(fixture(), true).stdout.trim(), '4');
  writeFileSync(join(f.tools, 'apksigner'), `#!/bin/sh\nprintf '%s\\n' 'Signer #1 certificate SHA-256 digest: ${certificate}'\n`, { mode: 0o700 });
  assert.equal(allocate(f, true).stdout.trim(), '4');
  writeFileSync(f.state, '2100000000\n', { mode: 0o600 });
  assert.notEqual(allocate(f).status, 0);
  assert.equal(readFileSync(f.state, 'utf8'), '2100000000\n');
});

test('concurrent allocations stay unique even when the clock does not advance', async () => {
  const f = fixture();
  assert.equal(allocate(f, true).stdout.trim(), '4');
  const versions = await Promise.all(Array.from({ length: 8 }, () => new Promise((done, reject) => {
    const child = spawn('python3', [script, f.keys, f.tools, f.ledger]);
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', part => { output += part; });
    child.on('error', reject);
    child.on('close', status => status === 0 ? done(Number(output.trim())) : reject(Error('allocation failed')));
  })));
  assert.deepEqual(versions.sort((a, b) => a - b), [5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(readFileSync(f.state, 'utf8'), '12\n');
});
