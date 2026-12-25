// Playback is also known by its time moving on, not only by the browser's `playing` event.
//
// WebKit can leave that event out: after a jump to a place it has not read yet, `play()` is followed by `waiting`
// and the seek, then the audio runs on and `playing` never comes. The button and the lock screen, which followed the
// event alone, went on showing a paused book.
//
// One `timeupdate` proves nothing, since the seek itself moves the time and reports it. So the first time read after
// the seek landed is only where counting starts; the time has to move on from there more than once, and by
// `RUNNING_SECONDS` in all.

/** What has been read since the watch began; null while nothing is looked for: playing is known, or the file failed. */
export type RunWatch = { from: number | null; last: number; moves: number } | null;

/** How far, in seconds of the book, the time moves on from the landing place before the book counts as playing. */
export const RUNNING_SECONDS = 0.5;
/** How many times it has to be seen moving on. */
export const RUNNING_MOVES = 2;

/** Playing is not known (a new file, a pause, a wait) or its place moved: counting starts at the next time read. */
export const watchRun = (): RunWatch => ({ from: null, last: 0, moves: 0 });

export type RunRead = {
  paused: boolean;
  ended: boolean;
  /** A seek is on its way, or a load's place is not reached yet. */
  moving: boolean;
  currentTime: number;
};

export function runStep(watch: RunWatch, read: RunRead): { watch: RunWatch; running: boolean } {
  if (!watch) return { watch, running: false };
  if (read.paused || read.ended || read.moving || !Number.isFinite(read.currentTime))
    return { watch: watchRun(), running: false };
  const at = read.currentTime;
  if (watch.from === null || at < watch.last) return { watch: { from: at, last: at, moves: 0 }, running: false };
  if (at === watch.last) return { watch, running: false };
  const next = { from: watch.from, last: at, moves: watch.moves + 1 };
  return next.moves >= RUNNING_MOVES && at - watch.from >= RUNNING_SECONDS
    ? { watch: null, running: true }
    : { watch: next, running: false };
}
