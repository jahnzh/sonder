import { SLEEP_FADE_SECONDS } from "./sleep-timer";

/** A short timer uses its whole duration instead of starting partway through a fade. */
export function fadeWindow(seconds: number): number {
  return Math.max(0.001, Math.min(SLEEP_FADE_SECONDS, seconds));
}

export function fadeTarget(remaining: number, window: number): number {
  return Math.max(0, Math.min(1, remaining / Math.max(0.001, window)));
}

/**
 * Adjusts the media element, never the device volume. A listener's volume changes become the new
 * full-volume level, and restoring it while playing is ramped to avoid a jump after cancellation.
 */
export class SleepFade {
  private intended: number;
  private applied: number;
  private gain = 1;
  private last: number | null = null;

  constructor(private readonly audio: Pick<HTMLAudioElement, "volume" | "paused">) {
    this.intended = this.applied = audio.volume;
  }

  /** Returns true while gain is still moving toward the requested level. */
  update(target: number, now: number): boolean {
    const observed = this.audio.volume;
    if (Math.abs(observed - this.applied) > 0.00001) this.intended = observed;
    const elapsed = this.last === null ? 0 : Math.max(0, now - this.last);
    this.last = now;
    const desired = Math.max(0, Math.min(1, target));
    // Move at most the full range in half a second after a seek, extension or cancellation.
    const step = elapsed / 500;
    this.gain = this.audio.paused ? desired : Math.max(this.gain - step, Math.min(this.gain + step, desired));
    const volume = Math.max(0, Math.min(1, this.intended * this.gain));
    if (Math.abs(observed - volume) > 0.00001) {
      try { this.audio.volume = volume; } catch { /* Some browsers do not expose an adjustable element volume. */ }
    }
    this.applied = this.audio.volume;
    return Math.abs(this.gain - desired) > 0.00001;
  }

  restore(): void {
    if (Math.abs(this.audio.volume - this.applied) > 0.00001) this.intended = this.audio.volume;
    try { this.audio.volume = this.intended; } catch { /* Element volume may be fixed by the browser. */ }
    this.applied = this.audio.volume;
    this.gain = 1;
    this.last = null;
  }
}
