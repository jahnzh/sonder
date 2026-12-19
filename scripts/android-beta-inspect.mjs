// Run on the leased Android host to check both APKs against the persistent beta certificate.
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseApk, validateApks } from './android-beta-device.mjs';

function expectedCertificate(keyDir) {
  const dir = lstatSync(keyDir);
  if (!dir.isDirectory() || dir.uid !== process.geteuid() || (dir.mode & 0o777) !== 0o700) throw Error('Beta signing state is not private.');
  const fd = openSync(path.join(keyDir, 'certificate.sha256'), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.geteuid() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.size > 128) {
      throw Error('Beta signing state is not private.');
    }
    const value = readFileSync(fd, 'utf8').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(value)) throw Error('Beta signing state is invalid.');
    return value;
  } finally { closeSync(fd); }
}

function checked(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024 });
  if (result.error || result.status !== 0) throw Error('Could not verify the beta APK.');
  return result.stdout;
}

export function inspectApks(candidate, installed, keyDir, toolDir, call = checked) {
  const expected = expectedCertificate(keyDir);
  const read = file => parseApk(call(path.join(toolDir, 'aapt'), ['dump', 'badging', file]),
    call(path.join(toolDir, 'apksigner'), ['verify', '--print-certs', file]));
  const report = { candidate: read(candidate), installed: read(installed), expectedCertificate: expected };
  validateApks(report.candidate, report.installed, report.expectedCertificate);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4 || !process.env.ANDROID_HOME) throw Error('Expected two APKs and the Android SDK.');
    const keys = path.join(homedir(), '.local/share/sonder-beta/signing');
    const tools = path.join(process.env.ANDROID_HOME, 'build-tools/35.0.0');
    console.log(JSON.stringify(inspectApks(process.argv[2], process.argv[3], keys, tools)));
  } catch {
    console.error('Could not verify the installed and candidate beta packages.');
    process.exitCode = 1;
  }
}
