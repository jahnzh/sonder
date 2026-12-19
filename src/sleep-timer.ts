import type { Track } from "./types";

export type SleepRemaining = number | "chapter" | null;
export const SLEEP_CHOICES = [5, 15, 30, 45, 60] as const;
export type SleepChoice = (typeof SLEEP_CHOICES)[number] | "chapter" | null;
export const SLEEP_FADE_SECONDS = 30;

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

/** All the places at which a seek could make this file's chapter end. */
export function chapterBoundaries(track: Pick<Track, "chapters" | "duration">): number[] {
  const chapters = track.chapters ?? [];
  const boundaries: number[] = [];
  chapters.forEach((chapter, index) => {
    if (index > 0 && chapter.start > 0) boundaries.push(chapter.start);
    const limit = chapters[index + 1]?.start ?? track.duration;
    if (chapter.end !== undefined && chapter.end > chapter.start && chapter.end < limit)
      boundaries.push(chapter.end);
  });
  return [...new Set(boundaries.filter(Number.isFinite))].sort((a, b) => a - b);
}

/** Remaining media time in the current chapter, including explicit continuations in later files. */
export function chapterSleepPlan(tracks: Track[], trackId: string, position: number) {
  const index = tracks.findIndex((track) => track.id === trackId);
  if (index < 0) return null;
  const current = tracks[index];
  if (!(current.duration > 0)) return null;
  const stopAt = chapterStop(current, position);
  let tailSeconds = 0;
  let targetTrackId = current.id;
  let targetPosition = stopAt;
  for (let next = index + 1; next < tracks.length && tracks[next].chapters?.[0]?.continuesPrevious; next++) {
    const track = tracks[next];
    if (!(track.duration > 0)) return null;
    const stop = chapterStop(track, 0);
    tailSeconds += stop ?? track.duration;
    if (stopAt === null) { targetTrackId = track.id; targetPosition = stop; }
    if (stop !== null) break;
  }
  return {
    trackId,
    position: stopAt,
    targetTrackId,
    targetPosition,
    boundaries: chapterBoundaries(current),
    duration: current.duration,
    tailSeconds,
    continues: !!tracks[index + 1]?.chapters?.[0]?.continuesPrevious,
    remaining: Math.max(0, (stopAt ?? current.duration) - position) + (stopAt === null ? tailSeconds : 0),
  };
}
