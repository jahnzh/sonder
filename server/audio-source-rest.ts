import type { SeriesAudioSearchDeps } from "./series-audio.ts";

/** A source declined the request. Retrying the same query immediately won't help. */
export class AudioSourceBlocked extends Error {}

export function sourceBlocked(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error instanceof AudioSourceBlocked || ("code" in error && error.code === "ECONNREFUSED")
    || (error instanceof AggregateError && error.errors.some(sourceBlocked)) || sourceBlocked(error.cause);
}

type Source = "AudioBookBay" | "Prowlarr";

/** One deadline per source across the queue, but only failures seen by this job affect its outcome. */
export class AudioSourceRest {
  private until = new Map<Source, number>();

  forJob(base: SeriesAudioSearchDeps, now: () => number, restMs: number): SeriesAudioSearchDeps {
    const missing = new Set<Source>();
    const ask = async <T>(source: Source, request: () => Promise<T>): Promise<T> => {
      if ((this.until.get(source) ?? 0) <= now()) {
        try {
          return await request();
        } catch (error) {
          if (sourceBlocked(error)) this.until.set(source, now() + restMs);
          // A sibling request may already have put this source to rest.
          else if ((this.until.get(source) ?? 0) <= now()) throw error;
        }
      }
      missing.add(source);
      throw new AudioSourceBlocked(`${source} could not be reached.`);
    };
    return {
      ...base,
      abbSearch: (query, page) => ask("AudioBookBay", () => base.abbSearch(query, page)),
      abbMagnetLink: (id) => ask("AudioBookBay", () => base.abbMagnetLink(id)),
      prowlarrSearch: (query) => ask("Prowlarr", () => base.prowlarrSearch(query)),
      // Check each HTTP link separately, even when a local hash masks the download failure.
      prowlarrMagnetLink: (id) => base.prowlarrMagnetLink(id, (download) => ask("Prowlarr", download)),
      checkEmptySearch: () => {
        if (!missing.size) return;
        const sources = [...missing];
        throw Object.assign(new Error(`${sources.join(" and ")} could not be reached.`), {
          retryAt: Math.max(...sources.map((source) => this.until.get(source)!)),
        });
      },
    };
  }
}
