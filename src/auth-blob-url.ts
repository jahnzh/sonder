// Authenticated Blob URL resolver for native-mode <img>/<audio>/export elements that cannot attach
// `Authorization: Bearer` headers directly (ADR 0028). On web (`!isNativeApp()`), callers stay untouched.
import { useEffect, useState } from "react";
import { isApiRequestUrl, isNativeApp, onAuthContextChange } from "./api-config";

export const DEFAULT_MAX_AUTH_BLOB_ENTRIES = 128;

let maxEntries = DEFAULT_MAX_AUTH_BLOB_ENTRIES;
let generation = 0;
// Insertion order tracks LRU: oldest entry is first, most recently used is last.
const cache = new Map<string, string>();
const inFlight = new Map<string, Promise<string | null>>();

/** Test-only helper to configure the LRU cache capacity. */
export function setAuthBlobCacheLimitForTesting(limit: number): void {
  maxEntries = Math.max(1, Math.floor(limit));
}

function revokeSafe(blobUrl: string): void {
  try {
    URL.revokeObjectURL(blobUrl);
  } catch {
    // Ignore revoke failures in environments without full URL support.
  }
}

export function clearAuthBlobUrls(): void {
  generation++;
  for (const blobUrl of cache.values()) revokeSafe(blobUrl);
  cache.clear();
  inFlight.clear();
}

onAuthContextChange(clearAuthBlobUrls);

function touch(key: string, value: string): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined || oldestKey === key) break;
    const evicted = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (evicted) revokeSafe(evicted);
  }
}

/**
 * Fetches an authenticated API URL via `fetch()` (so the `src/lib.ts` wrapper attaches Bearer headers),
 * creates a `blob:` URL, and caches it in a bounded LRU cache with in-flight deduplication.
 * Returns `null` on network error or non-OK response without caching failures.
 */
export function resolveAuthBlobUrl(url: string): Promise<string | null> {
  const cached = cache.get(url);
  if (cached) {
    touch(url, cached);
    return Promise.resolve(cached);
  }
  const existing = inFlight.get(url);
  if (existing) return existing;

  const startedGen = generation;
  let promise!: Promise<string | null>;
  promise = (async () => {
    try {
      const response = await fetch(url);
      if (!response.ok) return null;
      const blob = await response.blob();
      const blobUrl = URL.createObjectURL(blob);
      if (generation !== startedGen) {
        revokeSafe(blobUrl);
        return null;
      }
      touch(url, blobUrl);
      return blobUrl;
    } catch {
      return null;
    } finally {
      if (inFlight.get(url) === promise) inFlight.delete(url);
    }
  })();

  inFlight.set(url, promise);
  return promise;
}

/**
 * Resolves a media/image URL for an HTML element.
 * On web (`!isNativeApp()`), or when `url` is empty or not an API URL, returns `url` synchronously.
 * In native mode for API URLs, returns `undefined` while fetching and the `blob:` URL once resolved.
 */
export function useAuthMediaUrl(url: string | null | undefined): string | null | undefined {
  const needsAuthBlob = !!url && isNativeApp() && isApiRequestUrl(url);
  const [resolved, setResolved] = useState<string | undefined>(() =>
    needsAuthBlob && url ? cache.get(url) : undefined,
  );

  useEffect(() => {
    if (!needsAuthBlob || !url) {
      setResolved(undefined);
      return;
    }
    const cached = cache.get(url);
    if (cached) {
      touch(url, cached);
      setResolved(cached);
      return;
    }
    let cancelled = false;
    setResolved(undefined);
    void resolveAuthBlobUrl(url).then((next) => {
      if (!cancelled) setResolved(next ?? undefined);
    });
    return () => {
      cancelled = true;
    };
  }, [needsAuthBlob, url]);

  return needsAuthBlob ? resolved : url;
}
