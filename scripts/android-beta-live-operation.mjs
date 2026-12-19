// A short-lived guardian holds the selected-device lock across each ADB
// mutation and writes a private receipt even if its parent is killed.
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { betaDeviceLockFd } from './android-beta-device-lock.mjs';

const SELF = fileURLToPath(import.meta.url);
const PENDING = 'operation.json';
const KINDS = new Set(['reverse-create', 'config-publish', 'launch', 'remove-config', 'remove-temp', 'remove-reverse', 'profile-cleanup']);
const idOk = id => /^[a-f0-9]{32}$/.test(id ?? '');
const fail = () => { throw Error('The private beta operation cannot be verified.'); };

function directoryOk(directory) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.geteuid() || (stat.mode & 0o777) !== 0o700) fail();
}

function writeNew(file, value) {
  let fd;
  try {
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, JSON.stringify(value) + '\n'); fsyncSync(fd);
  } finally { if (fd !== undefined) closeSync(fd); }
  const parent = openSync(path.dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

function readPrivate(file, max = 16384) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.geteuid() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.size > max) fail();
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { if (fd !== undefined) closeSync(fd); }
}

function exists(file) {
  try { lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function validate(value) {
  if (!value || value.version !== 1 || !idOk(value.id) || !KINDS.has(value.kind) ||
      !Number.isInteger(value.port) || value.port < 1024 || value.port > 65535 ||
      !Array.isArray(value.args) || value.args.length > 32 || value.args.some(arg => typeof arg !== 'string' || arg.length > 4096) ||
      !(value.input === null || value.input === 'config') ||
      !(value.host === null || Number.isInteger(value.host) && value.host >= 1024 && value.host <= 65535)) fail();
  return value;
}

function name(id, part) { if (!idOk(id)) fail(); return `.operation-${id}.${part}`; }

export function prepareLiveOperation(directory, { kind, port, args, input = null, host = null }) {
  directoryOk(directory);
  const operation = validate({ version: 1, id: randomBytes(16).toString('hex'), kind, port, args, input, host });
  writeNew(path.join(directory, PENDING), operation);
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
  return operation;
}

export function inspectLiveOperation(directory) {
  directoryOk(directory);
  const file = path.join(directory, PENDING);
  if (!exists(file)) return null;
  const operation = validate(readPrivate(file));
  const startedPath = path.join(directory, name(operation.id, 'started'));
  const receiptPath = path.join(directory, name(operation.id, 'receipt'));
  const started = exists(startedPath) ? readPrivate(startedPath) : null;
  const receipt = exists(receiptPath) ? readPrivate(receiptPath, 2 * 1024 * 1024) : null;
  if (started && (started.version !== 1 || started.id !== operation.id)) fail();
  if (receipt && (receipt.version !== 1 || receipt.id !== operation.id ||
      !(receipt.status === null || Number.isInteger(receipt.status)) || typeof receipt.stdout !== 'string' || receipt.stdout.length > 1500000)) fail();
  return { operation, started: !!started, receipt };
}

export function finishLiveOperation(directory, operation) {
  const current = inspectLiveOperation(directory);
  if (!current || current.operation.id !== operation.id) fail();
  unlinkSync(path.join(directory, PENDING));
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
  for (const part of ['started', 'receipt']) {
    try { unlinkSync(path.join(directory, name(operation.id, part))); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export function executeLiveOperation(lock, identity, directory, operation) {
  const fd = betaDeviceLockFd(lock, identity);
  const result = spawnSync(process.execPath, [SELF, '--guard', directory, operation.id], {
    env: process.env, stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 45000,
  });
  const current = inspectLiveOperation(directory);
  if (result.error || result.status !== 0 || !current || current.operation.id !== operation.id || !current.receipt || current.receipt.status !== 0) fail();
  return Buffer.from(current.receipt.stdout, 'base64').toString('utf8');
}

function guard(directory, id) {
  directoryOk(directory);
  const operation = validate(readPrivate(path.join(directory, PENDING)));
  if (operation.id !== id || !fstatSync(3).isFile()) fail();
  let input;
  if (operation.input === 'config') {
    const ledger = readPrivate(path.join(directory, 'session.json'));
    if (typeof ledger.config !== 'string' || ledger.config.length > 2048) fail();
    input = ledger.config;
  }
  writeNew(path.join(directory, name(id, 'started')), { version: 1, id });
  const env = { ...process.env };
  for (const name of ['ADB_TRACE', 'ADB_SERVER_SOCKET', 'ANDROID_ADB_SERVER_ADDRESS', 'ANDROID_ADB_SERVER_PORT', 'ANDROID_SERIAL']) delete env[name];
  const result = spawnSync('adb', ['-H', '127.0.0.1', '-P', String(operation.port), ...operation.args], {
    env, input, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe', 3],
  });
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  writeNew(path.join(directory, name(id, 'receipt')), {
    version: 1, id, status: result.error ? null : result.status, stdout: Buffer.from(stdout).toString('base64'),
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF && process.argv[2] === '--guard') {
  try { guard(process.argv[3], process.argv[4]); }
  catch { process.exitCode = 1; }
}
