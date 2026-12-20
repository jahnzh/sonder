import { randomBytes } from "node:crypto";
import { constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, closeSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mediaMountProblem, mediaRoot } from "./storage.ts";

export const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
export const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 256 * 1024;
export const MAX_UPLOAD_BYTES = MAX_AUDIO_BYTES + MAX_SCREENSHOT_BYTES + MAX_SNAPSHOT_BYTES + 64 * 1024;
const KEY = /^[0-9a-f]{32}$/;

export type AudioMime = "audio/webm" | "audio/ogg" | "audio/mp4" | "audio/wav" | "audio/mpeg";
export type ScreenshotMime = "image/jpeg" | "image/png" | "image/webp";
const audioExt: Record<AudioMime, string> = {
  "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/wav": "wav", "audio/mpeg": "mp3",
};
const screenshotExt: Record<ScreenshotMime, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** Trust the file's signature, never the supplied filename or Content-Type. */
export function sniffAudio(b: Uint8Array): AudioMime | null {
  const h = Buffer.from(b.subarray(0, 16));
  if (h.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return "audio/webm";
  if (h.subarray(0, 4).toString() === "OggS") return "audio/ogg";
  if (h.subarray(4, 8).toString() === "ftyp") return "audio/mp4";
  if (h.subarray(0, 4).toString() === "RIFF" && h.subarray(8, 12).toString() === "WAVE") return "audio/wav";
  if (h.subarray(0, 3).toString() === "ID3" || (h.length >= 2 && h[0] === 0xff && (h[1] & 0xe0) === 0xe0)) return "audio/mpeg";
  return null;
}

export function sniffScreenshot(b: Uint8Array): ScreenshotMime | null {
  const h = Buffer.from(b.subarray(0, 16));
  if (h.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (h.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (h.subarray(0, 4).toString() === "RIFF" && h.subarray(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}

/** Verify the mounted volume on every operation, including cleanup; never fall back to the root disk. */
function root(create = false): string {
  if (process.env.NODE_ENV === "production" && process.env.REQUIRE_MEDIA_MOUNT === "false")
    throw Object.assign(new Error("Voice feedback requires the verified media drive."), { statusCode: 503 });
  const problem = mediaMountProblem();
  if (problem) throw Object.assign(new Error(problem), { statusCode: 503 });
  const base = realpathSync(mediaRoot);
  const dir = join(base, "feedback-media");
  if (create && !existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
  if (existsSync(dir)) {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(dir) !== dir)
      throw new Error("The private feedback folder is not safe to use.");
    if ((st.mode & 0o077) !== 0) throw new Error("The private feedback folder must not be accessible to other users.");
  }
  return dir;
}

function folder(key: string, create = false): string {
  if (!KEY.test(key)) throw new Error("Invalid feedback attachment key.");
  const dir = join(root(create), key);
  if (create) mkdirSync(dir, { mode: 0o700 });
  if (existsSync(dir)) {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) !== 0)
      throw new Error("The private feedback attachment folder is not safe to use.");
  }
  return dir;
}

function saveFile(path: string, bytes: Uint8Array) {
  const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); } finally { closeSync(fd); }
}

export function saveFeedbackMedia(audio: Uint8Array, audioMime: AudioMime, screenshot?: Uint8Array, screenshotMime?: ScreenshotMime): string {
  const key = randomBytes(16).toString("hex");
  const dir = folder(key, true);
  try {
    saveFile(join(dir, `audio.${audioExt[audioMime]}`), audio);
    if (screenshot && screenshotMime) saveFile(join(dir, `screenshot.${screenshotExt[screenshotMime]}`), screenshot);
    return key;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Fixed server-generated names and no-follow opens prevent filenames or symlinks escaping the private folder. */
export function openFeedbackMedia(key: string, kind: "audio" | "screenshot", mime: string): number | null {
  const ext = kind === "audio" ? audioExt[mime as AudioMime] : screenshotExt[mime as ScreenshotMime];
  if (!ext || !KEY.test(key)) return null;
  const dir = folder(key);
  if (!existsSync(dir)) return null;
  const path = join(dir, `${kind}.${ext}`);
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) { closeSync(fd); return null; }
    return fd;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function removeFeedbackAudio(key: string, mime: string): void {
  const ext = audioExt[mime as AudioMime];
  if (!ext || !KEY.test(key)) return;
  const path = join(folder(key), `audio.${ext}`);
  try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export function removeFeedbackMedia(key: string): void {
  if (!KEY.test(key)) return;
  rmSync(folder(key), { recursive: true, force: true });
}

/** Clean up interrupted uploads and account deletions, leaving new uploads time to finish committing. */
export function removeOrphanFeedbackMedia(referenced: Set<string>, olderThan: number): void {
  const dir = root();
  if (!existsSync(dir)) return;
  for (const key of readdirSync(dir)) {
    if (!KEY.test(key) || referenced.has(key)) continue;
    const path = join(dir, key);
    const st = lstatSync(path);
    if (st.isDirectory() && !st.isSymbolicLink() && st.mtimeMs < olderThan) rmSync(path, { recursive: true, force: true });
  }
}
