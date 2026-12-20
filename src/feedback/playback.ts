/** Evidence required before restoring a player that feedback itself paused. */
export type FeedbackPlaybackState = {
  request: number;
  generation: number;
  recordingId: string;
  trackId: string;
  position: number;
  paused: boolean;
  visible: boolean;
  sleepExpired: boolean;
};

export function mayRestoreFeedbackPlayback(before: FeedbackPlaybackState, current: FeedbackPlaybackState): boolean {
  return current.paused && current.visible && !current.sleepExpired && before.request === current.request &&
    before.generation === current.generation && before.recordingId === current.recordingId && before.trackId === current.trackId &&
    Number.isFinite(before.position) && Number.isFinite(current.position) && Math.abs(before.position - current.position) <= 0.5;
}
