// An OS-held, crash-released lock serializes all live operations on one device.
// Lock files stay in this private external directory so their inode cannot be
// replaced while another process holds it.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';

const held = new WeakMap();

export function acquireBetaDeviceLock(root, identity) {
  if (!path.isAbsolute(root) || !/^[a-f0-9]{64}$/.test(identity ?? '')) throw Error('Invalid private beta device lock.');
  try { mkdirSync(root, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const directory = lstatSync(root);
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.geteuid() ||
      (directory.mode & 0o777) !== 0o700) throw Error('The private beta lock directory is unavailable.');
  const name = createHash('sha256').update('sonder-beta-live-device:').update(identity).digest('hex');
  const file = path.join(root, name);
  let fd;
  try {
    fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.geteuid() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1) {
      throw Error('The private beta device lock is unavailable.');
    }
    // flock(2) is attached to the shared open file description. The child
    // acquires it on our descriptor; the parent retains it until close or death.
    const result = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 10000 });
    if (result.error || result.status !== 0) throw Error('Another private beta session is active.');
    const current = lstatSync(file);
    if (current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1) {
      throw Error('The private beta device lock changed.');
    }
    const token = {
      release() {
        const entry = held.get(token);
        if (!entry) return;
        held.delete(token); closeSync(entry.fd);
      },
    };
    held.set(token, { fd, file, stat, identity });
    fd = undefined;
    return token;
  } finally { if (fd !== undefined) closeSync(fd); }
}

export function assertBetaDeviceLock(token, identity) {
  const entry = held.get(token);
  if (!entry || entry.identity !== identity) throw Error('The private beta device lock is not held.');
  try {
    const open = fstatSync(entry.fd), current = lstatSync(entry.file);
    if (current.isSymbolicLink() || current.dev !== open.dev || current.ino !== open.ino || open.nlink !== 1) throw Error();
  } catch { throw Error('The private beta device lock is not held.'); }
}

/** Child operations inherit this same open description until their work ends. */
export function betaDeviceLockFd(token, identity) {
  assertBetaDeviceLock(token, identity);
  return held.get(token).fd;
}
