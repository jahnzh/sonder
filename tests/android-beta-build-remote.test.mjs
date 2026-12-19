import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { tempDir } from './temp-dir.ts';

test('the scoped beta build receives the explicit history-adoption action', () => {
  const root = tempDir('sonder-beta-scoped-build-');
  const bin = join(root, 'bin'), stage = join(root, 'stage'), cache = join(root, 'cache'), work = join(root, 'work');
  for (const dir of [bin, stage, cache, work, join(work, 'scripts'), join(work, 'android')]) mkdirSync(dir);
  for (const name of ['package.json', 'package-lock.json']) writeFileSync(join(work, name), '{}');
  const stub = (name, body) => writeFileSync(join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  stub('rsync', 'exit 0');
  stub('npm', 'if [ "$1" = --version ]; then echo fixture; fi');
  stub('npx', 'exit 0');
  stub('python3', 'printf "%s\\n" "$@" > "$BETA_TEST_ARGUMENTS"; echo 42');
  stub('nice', 'mkdir -p app/build/outputs/apk/beta; printf fixture > app/build/outputs/apk/beta/app-beta-unsigned.apk');
  writeFileSync(join(work, 'scripts/android-beta-sign.sh'), 'exit 0\n');
  const source = readFileSync(resolve('scripts/android-beta-build-remote.sh'), 'utf8');
  const start = source.indexOf('build_workload() {');
  const end = source.indexOf('\n}\n\n# Refuse', start);
  const exportLine = source.match(/^export STAGE CACHE BETA_BASELINE[^\n]*$/m)?.[0];
  assert.ok(start >= 0 && end > start && exportLine);
  const workload = source.slice(start, end + 2);
  const script = `${workload}\nSTAGE="$BETA_TEST_STAGE" CACHE="$BETA_TEST_CACHE" WORK="$BETA_TEST_WORK"\nBETA_BASELINE="$BETA_TEST_STAGE/baseline.apk"\nBETA_HISTORY_ACTION=--adopt-history\n${exportLine}\nbash -euo pipefail -c "$(declare -f build_workload); build_workload"\n`;
  const args = join(root, 'arguments');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, BETA_TEST_STAGE: stage, BETA_TEST_CACHE: cache,
    BETA_TEST_WORK: work, BETA_TEST_ARGUMENTS: args, ANDROID_HOME: join(root, 'sdk') };
  delete env.BETA_HISTORY_ACTION;
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(readFileSync(args, 'utf8').split('\n').includes('--adopt-history'));
});
