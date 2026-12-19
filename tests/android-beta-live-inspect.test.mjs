import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';
import { verifyInstalledBeta } from '../scripts/android-beta-live-inspect.mjs';

const cert = 'a'.repeat(64);
function fixture() {
  const root = tempDir('sonder-live-inspect-');
  const keys = join(root, 'signing');
  mkdirSync(keys, { mode: 0o700 });
  writeFileSync(join(keys, 'certificate.sha256'), cert + '\n', { mode: 0o600 });
  const call = (name) => name.endsWith('/aapt')
    ? "package: name='no.pecori.sonder.beta' versionCode='7'\n"
    : `Signer #1 certificate SHA-256 digest: ${cert}\n`;
  return { root, keys, call };
}

test('live sessions require the installed beta package and private signer', () => {
  const f = fixture();
  assert.doesNotThrow(() => verifyInstalledBeta('fixture.apk', f.keys, '/tools', f.call));
  assert.throws(() => verifyInstalledBeta('fixture.apk', f.keys, '/tools', name => name.endsWith('/aapt')
    ? "package: name='no.pecori.sonder' versionCode='7'\n" : f.call(name)));
  assert.throws(() => verifyInstalledBeta('fixture.apk', f.keys, '/tools', name => name.endsWith('/aapt')
    ? f.call(name) : `Signer #1 certificate SHA-256 digest: ${'b'.repeat(64)}\n`));
  const link = join(f.root, 'linked-signing'); symlinkSync(f.keys, link);
  assert.throws(() => verifyInstalledBeta('fixture.apk', link, '/tools', f.call));
  chmodSync(join(f.keys, 'certificate.sha256'), 0o644);
  assert.throws(() => verifyInstalledBeta('fixture.apk', f.keys, '/tools', f.call));
});
