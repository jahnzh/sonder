import { api, ApiError, AccountChanged, accountDatabase, userId } from "./lib";
import type { MapLifecycleDeps } from "./alignment-map-lifecycle";
import type { AlignmentJob } from "./reading-types";

type Summary = Awaited<ReturnType<MapLifecycleDeps["fetchSummary"]>>;
const summaries = new Map<string, Promise<Summary>>();

/** Warming, the reader and Reading sync can join a read. A later poll always goes to the server. */
export function fetchSummary(ebookId: string) {
  const owner = userId();
  const key = `${owner}:${ebookId}`;
  const pending = summaries.get(key);
  if (pending) return pending;
  const request = api<Summary>(`/alignments?ebookId=${encodeURIComponent(ebookId)}&summary=1`)
    .then((result) => {
      if (owner !== userId()) throw new AccountChanged();
      return result;
    })
    .finally(() => {
      if (summaries.get(key) === request) summaries.delete(key);
    });
  summaries.set(key, request);
  return request;
}

export function invalidateSummary(ebookId?: string) {
  if (ebookId === undefined) summaries.clear();
  else summaries.delete(`${userId()}:${ebookId}`);
  for (const [key, entry] of asked) if (!ebookId || entry.ebookId === ebookId) forget(key);
}

/** How long one answer of the map endpoint may be handed from playback warming to the reader or back (#802). */
export const MAP_HANDOVER_MS = 60_000;
type Role = "warming" | "reader";
type Handover = { at: number; by: Role; ebookId?: string; map: Promise<AlignmentJob>; timer: ReturnType<typeof setTimeout> };
const asked = new Map<string, Handover>();
function forget(key: string) {
  clearTimeout(asked.get(key)?.timer);
  asked.delete(key);
}

async function requestMap(jobId: string, cached?: AlignmentJob & { mapVersion?: string }) {
  const version = cached?.mapVersion;
  const result = await api<AlignmentJob | { unchanged: string }>(`/alignments/${encodeURIComponent(jobId)}/map`, {
    cache: "no-store",
    headers: { "X-Sonder-Map-Version": version || "full" },
  });
  if (!("unchanged" in result)) return result;
  if (!cached || !version || version !== result.unchanged) throw new Error("The map could not be confirmed.");
  return cached;
}

/** One handover per answer, for the same account and job run. Keep at most two recent answers. */
export function alignmentMapDeps(role?: Role): MapLifecycleDeps {
  const { owner, db } = accountDatabase();
  return {
    fetchSummary,
    fetchMap: (jobId, cached, expected) => {
      if (owner !== userId()) return Promise.reject(new AccountChanged());
      const ask = () => requestMap(jobId, cached).then((map) => {
        if (owner !== userId()) throw new AccountChanged();
        return map;
      });
      if (!role) return ask();
      const key = JSON.stringify([owner, jobId, expected?.updatedAt, expected?.fingerprint, expected?.audioFingerprint]);
      const kept = asked.get(key);
      if (kept) {
        forget(key);
        if (kept.by !== role && Date.now() - kept.at < MAP_HANDOVER_MS) return kept.map;
      }
      if (asked.size >= 2) forget(asked.keys().next().value!);
      const map = ask();
      const expire = () => {
        if (asked.get(key)?.map === map) forget(key);
      };
      const timer = setTimeout(expire, MAP_HANDOVER_MS);
      timer.unref?.();
      asked.set(key, { at: Date.now(), by: role, ebookId: expected?.ebookId, map, timer });
      map.catch(expire);
      return map;
    },
    store: {
      get: async (key) =>
        (await db.preferences.get(key))?.value as AlignmentJob | undefined,
      put: async (key, value) => {
        await db.preferences.put({ key, value });
      },
      delete: async (key) => {
        await db.preferences.delete(key);
      },
    },
    statusOf: (error) => (error instanceof ApiError ? error.status : undefined),
    isOnline: () => navigator.onLine,
  };
}
