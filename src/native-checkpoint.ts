import type { NativePlaybackCheckpoint } from "./audio-backend";
import type { Progress } from "./types";

/** A start waits this long for the Android service to tell its place; without an answer it goes on from the saved one. */
export const CHECKPOINT_TIMEOUT_MS = 1000;

/** A native stop belongs only to its original account and server and must be newer than both saves. */
export function recoverNativeCheckpoint(checkpoint: NativePlaybackCheckpoint | null, current: Progress | undefined,
                                        owner: number, origin: string): Progress | null {
  if (!checkpoint || checkpoint.userId !== owner || checkpoint.serverOrigin !== origin ||
      !checkpoint.recordingId || !checkpoint.trackId || !Number.isFinite(checkpoint.position) || checkpoint.position < 0 ||
      !Number.isFinite(checkpoint.duration) || checkpoint.duration < 0 || !Number.isFinite(checkpoint.updatedAt) ||
      checkpoint.updatedAt <= (current?.updatedAt ?? 0)) return null;
  return { recordingId: checkpoint.recordingId, trackId: checkpoint.trackId, position: checkpoint.position,
    duration: checkpoint.duration, updatedAt: checkpoint.updatedAt };
}
