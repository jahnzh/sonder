import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';
import { abandonedLiveLedgers, createLiveLedger } from '../scripts/android-beta-live-ledger.mjs';
import { acquireBetaDeviceLock } from '../scripts/android-beta-device-lock.mjs';

const selected = { transport: 'emulator-5554', identity: 'a'.repeat(64), model: 'Synthetic emulator' };
const profileId = 'b'.repeat(32);
const emptyState = { config: null, configAttempted: false, profileAttempted: false,
  reverseUncertain: false, launchUncertain: false, temporary: null, mappings: [] };

test('private ownership survives host death and never claims an active or different session', async () => {
  const scratch = tempDir('sonder-live-ledger-');
  const oldDir = mkdtempSync(path.join(scratch, 'sonder-beta-live-env.'));
  const currentDir = mkdtempSync(path.join(scratch, 'sonder-beta-live-env.'));
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  const lock = acquireBetaDeviceLock(tempDir('sonder-beta-lock-'), selected.identity);
  const ledger = createLiveLedger(oldDir, { selected, adbPort: 15386, profileId, pid: child.pid });
  ledger.write(emptyState);
  assert.equal(statSync(path.join(oldDir, 'session.json')).mode & 0o777, 0o600);
  assert.throws(() => abandonedLiveLedgers(scratch, currentDir, selected, 15386, lock), /active/);
  const other = { ...selected, identity: 'c'.repeat(64) };
  const otherLock = acquireBetaDeviceLock(tempDir('sonder-beta-lock-'), other.identity);
  assert.deepEqual(abandonedLiveLedgers(scratch, currentDir, other, 15386, otherLock), []);
  otherLock.release();
  child.kill('SIGTERM');
  await new Promise(resolve => child.once('exit', resolve));
  const candidates = abandonedLiveLedgers(scratch, currentDir, selected, 15386, lock);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].state.profileId, profileId);
  candidates[0].finish();
  assert.deepEqual(abandonedLiveLedgers(scratch, currentDir, selected, 15386, lock), []);
  lock.release();
});

test('unverifiable private ownership files are refused rather than guessed', () => {
  const scratch = tempDir('sonder-live-ledger-');
  const oldDir = mkdtempSync(path.join(scratch, 'sonder-beta-live-env.'));
  const currentDir = mkdtempSync(path.join(scratch, 'sonder-beta-live-env.'));
  const ledger = createLiveLedger(oldDir, { selected, adbPort: 15386, profileId });
  const lock = acquireBetaDeviceLock(tempDir('sonder-beta-lock-'), selected.identity);
  assert.throws(() => ledger.write({ ...emptyState, reverseUncertain: 'yes' }), /invalid/i);
  assert.deepEqual(abandonedLiveLedgers(scratch, currentDir, selected, 15386, lock), []);
  lock.release();
});
