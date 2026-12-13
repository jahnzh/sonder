import type { Track } from "./types";

export type SleepRemaining = number | "chapter" | null;
export const SLEEP_CHOICES = [5, 15, 30, 45, 60] as const;
export type SleepChoice = (typeof SLEEP_CHOICES)[number] | "chapter" | null;

export function sleepShown(seconds: SleepRemaining) {
  if (seconds === "chapter") return seconds;
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(60, Math.ceil(seconds / 60));
}

export function formatSleep(shown: number | "chapter"): string {
  if (shown === "chapter") return "End of chapter";
  return shown <= 0 ? "Off" : `${shown} min`;
}

// A chapter can end before the next marker. In the gap, aim for the next
// marker. Leave the end of the file to the media element's ended event.
export function chapterStop(track: Pick<Track, "chapters" | "duration">, position: number): number | null {
  const { chapters, duration } = track;
  if (!chapters?.length) return null;
  const next = chapters.findIndex(({ start }, index) => index > 0 && start > position);
  const marker = chapters[next]?.start;
  const end = chapters[next < 0 ? chapters.length - 1 : next - 1].end;
  if (end !== undefined && end > position && (marker !== undefined ? end < marker : end < duration)) return end;
  return marker ?? null;
}
