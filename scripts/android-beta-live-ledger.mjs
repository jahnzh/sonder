// Private, durable ownership records for an explicitly selected beta session.
// They contain session capabilities and device selections: never print them.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseSelection } from './android-beta-device.mjs';
import { assertBetaDeviceLock } from './android-beta-device-lock.mjs';

const PREFIX = 'sonder-beta-live-env.';
const NAME = 'session.json';
const validPort = port => Number.isInteger(port) && port >= 1024 && port <= 65535;
const fail = () => { throw Error('The private beta recovery record is invalid.'); };

function privateDirectory(directory) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.geteuid() || (stat.mode & 0o777) !== 0o700) fail();
}

function validate(record) {
  if (!record || record.version !== 1 || !Number.isSafeInteger(record.pid) || record.pid < 1 ||
      !validPort(record.adbPort) || !/^[a-f0-9]{32}$/.test(record.profileId ?? '') ||
      !(record.temporary === null || /^\.sonder-beta-live-[a-f0-9]{16}$/.test(record.temporary ?? '')) ||
      !Array.isArray(record.mappings) || record.mappings.length > 1 ||
      record.mappings.some(item => !item || !validPort(item.device) || !validPort(item.host))) fail();
  for (const key of ['configAttempted', 'profileAttempted', 'reverseUncertain', 'launchUncertain']) {
    if (typeof record[key] !== 'boolean') fail();
  }
  if (record.operationProtocol !== undefined && record.operationProtocol !== 1) fail();
  try { parseSelection(JSON.stringify({ ...record.selected, version: 1 })); } catch { fail(); }
  if (record.config !== null) {
    if (typeof record.config !== 'string' || record.config.length > 2048) fail();
    try {
      const config = JSON.parse(record.config);
      if (config.version !== 1 || config.profileId !== record.profileId || !/^[a-f0-9]{64}$/.test(config.capability ?? '') ||
          !validPort(config.relayPort) || config.apiPort !== config.relayPort || record.mappings.length !== 1 ||
          config.relayPort !== record.mappings[0].device) fail();
    } catch { fail(); }
  }
  if (record.configAttempted && record.config === null || record.launchUncertain && !record.profileAttempted) fail();
  return record;
}

function readPrivate(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.geteuid() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.size > 8192) fail();
    return validate(JSON.parse(readFileSync(fd, 'utf8')));
  } catch { fail(); }
  finally { if (fd !== undefined) closeSync(fd); }
}

function writePrivate(directory, value) {
  privateDirectory(directory);
  const temporary = path.join(directory, `.session-${randomBytes(12).toString('hex')}`);
  let fd;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, JSON.stringify(value) + '\n');
    fsyncSync(fd); closeSync(fd); fd = undefined;
    renameSync(temporary, path.join(directory, NAME));
    const dirfd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try { fsyncSync(dirfd); } finally { closeSync(dirfd); }
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export function createLiveLedger(directory, { selected, adbPort, profileId, pid = process.pid }) {
  privateDirectory(directory);
  const fixed = { version: 1, pid, selected, adbPort, profileId };
  return {
    directory,
    write: state => writePrivate(directory, validate({ ...state, ...fixed })),
    finish: () => { try { unlinkSync(path.join(directory, NAME)); } catch (error) { if (error.code !== 'ENOENT') throw error; } },
  };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; return true; }
}

export function abandonedLiveLedgers(scratch, currentDir, selected, adbPort, lock) {
  assertBetaDeviceLock(lock, selected.identity);
  const result = [];
  for (const name of readdirSync(scratch)) {
    if (!name.startsWith(PREFIX)) continue;
    const directory = path.join(scratch, name);
    if (directory === currentDir) continue;
    privateDirectory(directory);
    let record;
    try { lstatSync(path.join(directory, NAME)); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    record = readPrivate(path.join(directory, NAME));
    if (record.adbPort !== adbPort || record.selected.transport !== selected.transport ||
        record.selected.identity !== selected.identity || record.selected.model !== selected.model) continue;
    if (alive(record.pid)) throw Error('Another private beta session is active.');
    let expected = JSON.stringify(record);
    result.push({
      directory,
      state: record,
      write() {
        assertBetaDeviceLock(lock, selected.identity);
        if (JSON.stringify(readPrivate(path.join(directory, NAME))) !== expected) throw Error('The private beta recovery record changed.');
        validate(record);
        writePrivate(directory, record);
        expected = JSON.stringify(record);
      },
      finish() {
        assertBetaDeviceLock(lock, selected.identity);
        if (JSON.stringify(readPrivate(path.join(directory, NAME))) !== expected) throw Error('The private beta recovery record changed.');
        unlinkSync(path.join(directory, NAME));
        try { rmdirSync(directory); } catch (error) { if (error.code !== 'ENOTEMPTY') throw error; }
      },
    });
  }
  return result;
}
