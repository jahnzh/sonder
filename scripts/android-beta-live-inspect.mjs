// Verify an installed APK against the persistent beta-only signing identity.
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseApk } from './android-beta-device.mjs';

function certificate(keyDir) {
  const dir = lstatSync(keyDir);
  if (!dir.isDirectory() || dir.uid !== process.geteuid() || (dir.mode & 0o777) !== 0o700) throw Error('Private beta state unavailable');
  const fd = openSync(path.join(keyDir, 'certificate.sha256'), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.geteuid() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.size > 128) throw Error('Private beta state unavailable');
    const value = readFileSync(fd, 'utf8').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(value)) throw Error('Private beta state unavailable');
    return value;
  } finally { closeSync(fd); }
}

function checked(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024 });
  if (result.error || result.status !== 0) throw Error('Could not verify installed beta');
  return result.stdout;
}

export function verifyInstalledBeta(apk, keyDir, toolDir, call = checked) {
  const expected = certificate(keyDir);
  const info = parseApk(call(path.join(toolDir, 'aapt'), ['dump', 'badging', apk]),
    call(path.join(toolDir, 'apksigner'), ['verify', '--print-certs', apk]));
  if (info.package !== 'no.pecori.sonder.beta' || !Number.isSafeInteger(info.version) || info.version < 1 ||
      info.certificates.length !== 1 || info.certificates[0] !== expected) throw Error('Could not verify installed beta');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const apk = process.argv[2];
    if (process.argv.length !== 3 || !process.env.ANDROID_HOME || !/^\/home\/jahn\/sonder-ci-tmp\/sonder-beta-live-check\.[A-Za-z0-9]+\/installed\.apk$/.test(apk)) throw Error();
    verifyInstalledBeta(apk, path.join(homedir(), '.local/share/sonder-beta/signing'), path.join(process.env.ANDROID_HOME, 'build-tools/35.0.0'));
    console.log('Installed beta identity verified.');
  } catch {
    console.error('Could not verify the installed beta identity.');
    process.exitCode = 1;
  }
}
