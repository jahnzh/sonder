// Device and APK checks shared by the private beta updater. Never print ADB output:
// wireless transports and hardware identifiers belong only in the selected file.
import { createHash, randomBytes } from 'node:crypto';
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const PACKAGE = 'no.pecori.sonder.beta';
const TARGET = /^[A-Za-z0-9._:-]{1,200}$/;
const CERTIFICATE = /^[a-f0-9]{64}$/;

export class BetaDeviceError extends Error {}
const fail = message => { throw new BetaDeviceError(message); };

function privateFile(file, maximum = 1024) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.geteuid() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.size > maximum) {
      fail('The selection or APK file is not private and owned by this account.');
    }
    return readFileSync(fd);
  } catch (error) {
    if (error instanceof BetaDeviceError) throw error;
    fail('The private selection or APK file is unavailable.');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function parseTransport(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9._:-]{1,200}\n?$/.test(text)) fail('The selected transport is invalid.');
  const transport = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (!TARGET.test(transport)) fail('The selected transport is invalid.');
  return transport;
}

export function parseSelection(text) {
  let value;
  try { value = JSON.parse(text); } catch { fail('The private device selection is invalid.'); }
  if (!value || value.version !== 1 || typeof value.transport !== 'string' || !TARGET.test(value.transport) ||
      typeof value.identity !== 'string' || !CERTIFICATE.test(value.identity) ||
      typeof value.model !== 'string' || !value.model || value.model.length > 120 || /[\x00-\x1f\x7f]/.test(value.model)) {
    fail('The private device selection is invalid.');
  }
  return value;
}

export function validateDeviceList(transport, output) {
  const lines = output.split(/\r?\n/);
  if (lines.shift()?.trim() !== 'List of devices attached') fail('Could not inspect authorized devices.');
  const states = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 2) fail('Could not inspect authorized devices.');
    if (fields[0] === transport) states.push(fields[1]);
  }
  if (states.length !== 1 || states[0] !== 'device') fail('The selected device is missing, ambiguous, offline or unauthorized.');
}

export function identityOf(value) {
  if (typeof value !== 'string' || !TARGET.test(value) || /^(unknown|unset|null)$/i.test(value)) fail('The selected device did not provide a stable identity.');
  return createHash('sha256').update(value).digest('hex');
}

export function validateApks(candidate, installed, expectedCertificate) {
  if (!CERTIFICATE.test(expectedCertificate) || candidate.package !== PACKAGE || installed.package !== PACKAGE ||
      candidate.certificates?.length !== 1 || installed.certificates?.length !== 1 ||
      candidate.certificates[0] !== expectedCertificate || installed.certificates[0] !== expectedCertificate) {
    fail('The beta package or signing identity does not match.');
  }
  if (!Number.isSafeInteger(candidate.version) || !Number.isSafeInteger(installed.version) ||
      installed.version < 1 || candidate.version <= installed.version || candidate.version > 2100000000) {
    fail('The beta update must have a newer valid version.');
  }
}

export function parseApk(badging, certificates) {
  const line = badging.match(/^package: name='([^']+)' versionCode='([0-9]+)'/m);
  const found = [...certificates.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([0-9a-fA-F]{64})$/gm)].map(match => match[1].toLowerCase());
  if (!line || found.length !== 1) fail('Could not verify the beta APK.');
  return { package: line[1], version: Number(line[2]), certificates: found };
}

function safeEnvironment() {
  const env = { ...process.env };
  for (const name of ['ADB_TRACE', 'ADB_SERVER_SOCKET', 'ANDROID_ADB_SERVER_ADDRESS', 'ANDROID_ADB_SERVER_PORT', 'ANDROID_SERIAL']) delete env[name];
  return env;
}

function execute(command, args, options = {}) {
  return spawnSync(command, args, { env: safeEnvironment(), encoding: 'utf8', timeout: 30000, ...options });
}

function run(command, args, options = {}) {
  const result = execute(command, args, options);
  if (result.error || result.status !== 0) fail('A private device or verification operation failed.');
  return result.stdout ?? '';
}

export function verifyAdbListener(port) {
  const value = Number(port);
  if (!Number.isInteger(value) || value < 1024 || value > 65535) fail('The ADB server port is invalid.');
  const rows = run('ss', ['-H', '-ltnp', 'sport', '=', `:${value}`]).trim().split('\n').filter(Boolean);
  if (!rows.length) fail('The private ADB server is not running.');
  let ipv4 = false;
  for (const row of rows) {
    const fields = row.trim().split(/\s+/);
    const local = fields[3] ?? '';
    if (local.startsWith('127.0.0.1:')) ipv4 = true;
    else if (!local.startsWith('[::1]:')) fail('ADB must listen on loopback only.');
    const pids = [...row.matchAll(/pid=(\d+)/g)].map(match => match[1]);
    if (!pids.length) fail('Could not verify the private ADB listener.');
    for (const pid of pids) {
      try {
        if (readFileSync(`/proc/${pid}/comm`, 'utf8').trim() !== 'adb') fail('Could not verify the private ADB listener.');
        const trace = readFileSync(`/proc/${pid}/environ`).toString().split('\0').find(item => item.startsWith('ADB_TRACE='));
        if (trace && !['ADB_TRACE=', 'ADB_TRACE=0'].includes(trace)) fail('ADB tracing must be disabled.');
      } catch (error) {
        if (error instanceof BetaDeviceError) throw error;
        fail('Could not verify the private ADB listener.');
      }
    }
  }
  if (!ipv4) fail('The private ADB listener is unavailable on loopback.');
  return value;
}

function adb(port, args, options) {
  return run('adb', ['-H', '127.0.0.1', '-P', String(port), ...args], options);
}

export function readSelectedDevice(selectionFile, port, dependencies = {}) {
  const selection = parseSelection(privateFile(selectionFile).toString('utf8'));
  const inspectListener = dependencies.inspectListener ?? verifyAdbListener;
  const call = dependencies.adb ?? ((args, options) => adb(port, args, options));
  inspectListener(port);
  validateDeviceList(selection.transport, call(['devices']));
  if (call(['-s', selection.transport, 'get-state']).trim() !== 'device') fail('The selected device is not authorized.');
  const identity = identityOf(call(['-s', selection.transport, 'shell', 'getprop', 'ro.serialno']).trim());
  const model = call(['-s', selection.transport, 'shell', 'getprop', 'ro.product.model']).trim();
  if (identity !== selection.identity || model !== selection.model) fail('The selected device identity does not match.');
  return selection;
}

export function selectDevice(transportFile, selectionFile, port, dependencies = {}) {
  const transport = parseTransport(privateFile(transportFile).toString('utf8'));
  const inspectListener = dependencies.inspectListener ?? verifyAdbListener;
  const call = dependencies.adb ?? ((args, options) => adb(port, args, options));
  inspectListener(port);
  validateDeviceList(transport, call(['devices']));
  if (call(['-s', transport, 'get-state']).trim() !== 'device') fail('The selected device is not authorized.');
  const identity = identityOf(call(['-s', transport, 'shell', 'getprop', 'ro.serialno']).trim());
  const model = call(['-s', transport, 'shell', 'getprop', 'ro.product.model']).trim();
  const value = parseSelection(JSON.stringify({ version: 1, transport, identity, model }));
  try { writeFileSync(selectionFile, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' }); }
  catch { fail('Could not create a new private device selection.'); }
}

export function captureInstalled(selection, port, destination, dependencies = {}) {
  const call = dependencies.adb ?? ((args, options) => adb(port, args, options));
  const output = call(['-s', selection.transport, 'shell', 'pm', 'path', PACKAGE]).trim().split(/\r?\n/);
  const prefix = 'package:/data/app/';
  const relative = output.length === 1 && output[0].startsWith(prefix) ? output[0].slice(prefix.length) : '';
  const parts = relative.split('/');
  if (parts.length < 2 || parts.at(-1) !== 'base.apk' ||
      parts.some(part => !/^[A-Za-z0-9._~+=-]+$/.test(part) || part === '.' || part === '..')) {
    fail('An existing, unsplit beta installation is required.');
  }
  const file = output[0].slice('package:'.length);
  let fd;
  try {
    fd = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    call(['-s', selection.transport, 'exec-out', 'cat', file], { encoding: null, stdio: ['ignore', fd, 'pipe'], timeout: 120000 });
  } catch (error) {
    if (error instanceof BetaDeviceError) throw error;
    fail('Could not inspect the installed beta package.');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function installBeta({ selectionFile, candidateFile, installedFile, port, inspect }, dependencies = {}) {
  const candidate = privateFile(candidateFile, 256 * 1024 * 1024);
  const checksum = createHash('sha256').update(candidate).digest('hex');
  const selected = readSelectedDevice(selectionFile, port, dependencies);
  captureInstalled(selected, port, installedFile, dependencies);
  const report = inspect(candidateFile, installedFile);
  validateApks(report.candidate, report.installed, report.expectedCertificate);
  const check = readSelectedDevice(selectionFile, port, dependencies);
  if (check.transport !== selected.transport || check.identity !== selected.identity ||
      createHash('sha256').update(privateFile(candidateFile, 256 * 1024 * 1024)).digest('hex') !== checksum) {
    fail('The selected device or beta APK changed during verification.');
  }
  const call = dependencies.adb ?? ((args, options) => adb(port, args, options));
  const output = call(['-s', check.transport, 'install', '-r', candidateFile], { timeout: 120000 });
  if (!/^Success\s*$/m.test(output)) fail('The beta update did not complete.');
}

function writeDevicePhase(file, value) {
  if (path.basename(file) !== 'device-phase' || !/^sonder-beta-run\.[A-Za-z0-9]+$/.test(path.basename(path.dirname(file))) ||
      !/^(?:local|pending transfer-(?:candidate|installed|inspection)-finished)\n$/.test(value)) {
    fail('The private device phase is invalid.');
  }
  let fd, temporary;
  try {
    const parent = lstatSync(path.dirname(file));
    if (!parent.isDirectory() || parent.uid !== process.geteuid() || (parent.mode & 0o777) !== 0o700) throw Error();
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.geteuid() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1) throw Error();
    closeSync(fd); fd = undefined;
    temporary = `${file}.${randomBytes(8).toString('hex')}`;
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    if (writeSync(fd, value) !== Buffer.byteLength(value)) throw Error();
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    renameSync(temporary, file); temporary = undefined;
    fd = openSync(path.dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
    fsyncSync(fd);
  } catch { fail('Could not record private device progress.'); }
  finally {
    if (fd !== undefined) closeSync(fd);
    if (temporary) { try { unlinkSync(temporary); } catch { /* keep cleanup conservative */ } }
  }
}

export function inspectOnLeasedHost(candidate, installed, stage, phase, executor = execute) {
  if (!/^\/home\/jahn\/sonder-ci-tmp\/sonder-beta-stage\.[A-Za-z0-9]+$/.test(stage)) fail('The private build stage is invalid.');
  if (typeof phase !== 'function') fail('The private device phase is invalid.');
  const remoteCandidate = `${stage}/candidate-update.apk`;
  const remoteInstalled = `${stage}/installed-update.apk`;
  const ssh = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'lisa'];
  const remoteRun = (marker, command, options) => {
    phase(`pending ${marker}\n`);
    const result = executor('ssh', [...ssh, command], options);
    if (!result.error && Number.isInteger(result.status) && result.status >= 0 && result.status < 124) phase('local\n');
    if (result.error || result.status !== 0) fail('A private device or verification operation failed.');
    return result.stdout ?? '';
  };
  for (const [local, remote, marker] of [[candidate, remoteCandidate, 'transfer-candidate-finished'], [installed, remoteInstalled, 'transfer-installed-finished']]) {
    const bytes = privateFile(local, 256 * 1024 * 1024);
    const checksum = createHash('sha256').update(bytes).digest('hex');
    const script = `trap "touch ${stage}/${marker}" EXIT; umask 077; cat > ${remote}; echo "${checksum}  ${remote}" | sha256sum -c --status`;
    remoteRun(marker, `umask 077; flock -x '${stage}/transfer.lock' bash -ec '${script}'`, { input: bytes, timeout: 120000 });
  }
  const marker = 'transfer-inspection-finished';
  const script = `trap "touch ${stage}/${marker}" EXIT; source ~/.profile >/dev/null 2>&1 || true; export ANDROID_HOME=\${ANDROID_HOME:-$HOME/Android/Sdk}; node ${stage}/source/scripts/android-beta-inspect.mjs ${remoteCandidate} ${remoteInstalled}`;
  const output = remoteRun(marker, `umask 077; flock -x '${stage}/transfer.lock' bash -lc '${script}'`, { timeout: 120000 });
  try { return JSON.parse(output); } catch { fail('Could not verify the beta APKs on the leased host.'); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action, first, second, third, fourth, fifth] = process.argv.slice(2);
    const port = Number(process.env.SONDER_BETA_ADB_PORT || 5037);
    if (action === 'select' && first && second && !third) {
      selectDevice(first, second, port);
      console.log('The explicitly selected authorized device was saved privately.');
    } else if (action === 'verify' && first && !second) {
      readSelectedDevice(first, port);
      console.log('The selected device is available and authorized.');
    } else if (action === 'update' && first && second && third && fourth && fifth && process.argv.length === 8) {
      installBeta({ selectionFile: first, candidateFile: second, installedFile: third, port,
        inspect: (candidate, installed) => inspectOnLeasedHost(candidate, installed, fourth, value => writeDevicePhase(fifth, value)) });
      console.log('The selected beta installation was updated in place.');
    } else {
      fail('Select a private device or invoke the beta update through the build command.');
    }
  } catch (error) {
    console.error(error instanceof BetaDeviceError ? error.message : 'The private device operation failed.');
    process.exitCode = 1;
  }
}
