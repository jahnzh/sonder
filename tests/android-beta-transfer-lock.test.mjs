import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';

test('an interrupted transfer keeps its stage lock until its owned child exits', async () => {
  const dir = tempDir('sonder-beta-transfer-lock-');
  const lock = join(dir, 'transfer.lock');
  const ready = join(dir, 'ready');
  const child = spawn('flock', ['-x', lock, 'sh', '-c', 'printf ready > "$1"; sleep 30', 'sh', ready], {
    detached: true, stdio: 'ignore',
  });
  let stopped = false;
  try {
    for (let i = 0; i < 100 && !existsSync(ready); i++) await delay(20);
    assert.equal(existsSync(ready), true, 'owned transfer child did not start');
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('close', resolve));
    assert.notEqual(spawnSync('flock', ['-n', lock, 'true']).status, 0, 'live child lost the transfer lock');
    process.kill(-child.pid, 'SIGTERM');
    stopped = true;
    let status = 1;
    for (let i = 0; i < 100 && status !== 0; i++) {
      await delay(20);
      status = spawnSync('flock', ['-n', lock, 'true']).status;
    }
    assert.equal(status, 0, 'owned transfer lock did not clear');
  } finally {
    if (!stopped) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
});
