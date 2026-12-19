import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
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
  return { keys, tools, baseline, state: join(keys, 'version-code') };
}

function allocate(f, baseline = f.baseline) {
  return spawnSync('python3', [script, f.keys, f.tools, baseline], { encoding: 'utf8', timeout: 10000 });
}

test('initializes only from an existing beta APK and allocates newer versions persistently', () => {
  const f = fixture();
  assert.notEqual(allocate(f, '').status, 0);
  assert.equal(existsSync(f.state), false);
  assert.equal(allocate(f).stdout.trim(), '4');
  assert.equal(allocate(f, '').stdout.trim(), '5');
  assert.equal(readFileSync(f.state, 'utf8'), '5\n');
});

for (const options of [
  { packageName: 'no.pecori.sonder' },
  { signer: 'b'.repeat(64) },
  { version: 0 },
]) {
  test(`rejects an invalid baseline ${Object.keys(options)[0]}`, () => {
    const f = fixture(options);
    assert.notEqual(allocate(f).status, 0);
    assert.equal(existsSync(f.state), false);
  });
}

test('rejects nonprivate and corrupted version state', () => {
  const f = fixture();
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
  const target = join(f.keys, 'other');
  writeFileSync(target, '3\n', { mode: 0o600 });
  symlinkSync(target, f.state);
  assert.notEqual(allocate(f).status, 0);
  assert.equal(readFileSync(target, 'utf8'), '3\n');
});

test('rejects multiple baseline signers and an exhausted counter', () => {
  const f = fixture();
  writeFileSync(join(f.tools, 'apksigner'), `#!/bin/sh\nprintf '%s\\n' 'Signer #1 certificate SHA-256 digest: ${certificate}' 'Signer #2 certificate SHA-256 digest: ${certificate}'\n`, { mode: 0o700 });
  assert.notEqual(allocate(f).status, 0);
  assert.equal(existsSync(f.state), false);
  writeFileSync(f.state, '2100000000\n', { mode: 0o600 });
  assert.notEqual(allocate(f).status, 0);
  assert.equal(readFileSync(f.state, 'utf8'), '2100000000\n');
});

test('concurrent allocations stay unique even when the clock does not advance', async () => {
  const f = fixture();
  assert.equal(allocate(f).stdout.trim(), '4');
  const versions = await Promise.all(Array.from({ length: 8 }, () => new Promise((done, reject) => {
    const child = spawn('python3', [script, f.keys, f.tools, '']);
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', part => { output += part; });
    child.on('error', reject);
    child.on('close', status => status === 0 ? done(Number(output.trim())) : reject(Error('allocation failed')));
  })));
  assert.deepEqual(versions.sort((a, b) => a - b), [5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(readFileSync(f.state, 'utf8'), '12\n');
});
