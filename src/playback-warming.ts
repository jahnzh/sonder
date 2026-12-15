type Connection = {
  saveData?: boolean;
  metered?: boolean;
  type?: string;
  effectiveType?: string;
};

export function mayWarmText({ onLine, connection }: { onLine: boolean; connection?: Connection }) {
  return onLine && !connection?.saveData && !connection?.metered && connection?.type !== "cellular" &&
    !["slow-2g", "2g"].includes(connection?.effectiveType ?? "");
}

/** Two seconds of playback, allowing up to 4x speed and a timeupdate of slack. */
export function stablePlayback(start: number, now: number) {
  return now > start && now - start <= 9;
}

export type SleepTimer = { kind: "clock"; deadline: number } | { kind: "chapter"; stopAt: number | null } | null;

export function continuesAtBoundary(timer: SleepTimer, sameChapter: boolean, arrival: number) {
  if (!timer) return true;
  if (timer.kind === "clock") return timer.deadline > arrival;
  return timer.stopAt === null && sameChapter;
}
