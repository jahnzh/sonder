/**
 * A device copy whose bytes the browser no longer reads (#1082). Its record and sizes look complete, so only a read of
 * the bytes shows it. One failed read says nothing: a browser fails reads in passing. The copy counts as lost only
 * after failed checks at `LASTING_STARTS` starts of Sonder with `LASTING_MS` from the first to the last and no good
 * read between them; until then, and whenever the device cannot tell, the book stays kept.
 */
import type { Download } from "./types";

export const UNREADABLE_KEY_PREFIX = "unreadable-copy:";
export const LASTING_STARTS = 3;
export const LASTING_MS = 24 * 60 * 60 * 1000;

/** The failed checks of one copy; `copy` names it, so a copy saved again starts without them. */
export type UnreadableCopy = { copy: string; starts: number; firstAt: number; lastAt: number };

/** The service worker makes the same name (`public/sw.js`). */
export const copyName = (item: Pick<Download, "generation" | "completedAt">) => item.generation ?? String(item.completedAt);

/** The stored failures of exactly this copy, or null. */
export function failuresOf(item: Pick<Download, "generation" | "completedAt">, value: unknown): UnreadableCopy | null {
  const stored = value as UnreadableCopy | null | undefined;
  if (!stored || stored.copy !== copyName(item)) return null;
  return [stored.starts, stored.firstAt, stored.lastAt].every(Number.isFinite) ? stored : null;
}

/** One more start at which the copy could not be read. A clock set back starts the count again. */
export function failedAgain(item: Pick<Download, "generation" | "completedAt">, value: unknown, now: number): UnreadableCopy {
  const before = failuresOf(item, value);
  if (!before || now < before.lastAt) return { copy: copyName(item), starts: 1, firstAt: now, lastAt: now };
  return { ...before, starts: before.starts + 1, lastAt: now };
}

export const isLasting = (failures: UnreadableCopy | null) =>
  !!failures && failures.starts >= LASTING_STARTS && failures.lastAt - failures.firstAt >= LASTING_MS;

/**
 * Whether every one of a copy's files gives its last byte. A file that is gone rejects or gives nothing, and a file cut
 * short gives nothing there, while their sizes still read as saved. Read as a stream: of a file cut short, Chromium
 * never answers `arrayBuffer()` for a slice past its end.
 */
export async function bytesReadable(files: readonly Blob[]) {
  for (const file of files) {
    const reader = file.slice(file.size - 1).stream().getReader();
    const last = await reader.read().catch(() => null);
    void reader.cancel().catch(() => {});
    if (!last?.value?.byteLength) return false;
  }
  return true;
}
