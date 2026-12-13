import type { Track } from "./types";

export type SleepTimer = number | "chapter" | null;
export const SLEEP_CHOICES = [5, 15, 30, 45, 60] as const;

export function sleepShown(seconds: SleepTimer) {
  if (seconds === "chapter") return seconds;
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(60, Math.ceil(seconds / 60));
}

export function formatSleep(shown: number | "chapter"): string {
  if (shown === "chapter") return "End of chapter";
  return shown <= 0 ? "Off" : `${shown} min`;
}

// The player treats the first chapter as current even before its title marker.
// The last one ends with the file. Only the media element knows its true duration.
export function chapterStop(chapters: Track["chapters"], position: number): number | null {
  return chapters?.find(({ start }, index) => index > 0 && start > position)?.start ?? null;
}
