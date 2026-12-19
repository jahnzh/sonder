import fs from "node:fs";
import path from "node:path";

// tsx creates a Unix socket beneath TMPDIR. Leave room for a long uid and pid,
// including on platforms with a smaller socket-path limit than Linux.
const SOCKET_SUFFIX = path.join("s-XXXXXX", "tsx-4294967295", "4294967295.pipe");
const MAX_SOCKET_PATH_BYTES = 100;

/** Make a private short directory on the same filesystem as the requested temp root. */
export function shortTempDir(root) {
  let parent = fs.realpathSync(root);
  const device = fs.statSync(parent).dev;
  for (;;) {
    if (Buffer.byteLength(path.join(parent, SOCKET_SUFFIX)) <= MAX_SOCKET_PATH_BYTES) {
      try {
        return fs.mkdtempSync(path.join(parent, "s-"));
      } catch (error) {
        if (!["EACCES", "EPERM", "EROFS"].includes(error.code)) throw error;
      }
    }
    const next = path.dirname(parent);
    if (next === parent || fs.statSync(next).dev !== device) {
      throw new Error("No sufficiently short writable temporary directory exists on the selected filesystem.");
    }
    parent = next;
  }
}
