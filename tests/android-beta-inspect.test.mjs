import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';
import { inspectApks } from '../scripts/android-beta-inspect.mjs';

const cert = 'a'.repeat(64);
function fixture() {
  const root = tempDir('sonder-beta-inspect-');
  const keys = join(root, 'signing');
  mkdirSync(keys, { mode: 0o700 });
  writeFileSync(join(keys, 'certificate.sha256'), cert + '\n', { mode: 0o600 });
  const call = (tool, args) => tool.endsWith('/aapt')
    ? `package: name='no.pecori.sonder.beta' versionCode='${args.at(-1) === 'candidate' ? 4 : 3}'\n`
    : `Signer #1 certificate SHA-256 digest: ${cert}\n`;
  return { root, keys, call };
}

test('checks both APKs against the private persistent beta certificate', () => {
  const f = fixture();
  const report = inspectApks('candidate', 'installed', f.keys, '/tools', f.call);
  assert.equal(report.candidate.version, 4);
  assert.equal(report.installed.version, 3);
});

test('rejects a symlink or nonprivate certificate state', () => {
  const f = fixture();
  const link = join(f.root, 'linked-signing');
  symlinkSync(f.keys, link);
  assert.throws(() => inspectApks('candidate', 'installed', link, '/tools', f.call));
  chmodSync(join(f.keys, 'certificate.sha256'), 0o644);
  assert.throws(() => inspectApks('candidate', 'installed', f.keys, '/tools', f.call));
});
