import { api, localDB, userId, accountDatabase, AccountChanged, patientApi, copyUnreadable } from "./lib";
import { isNativeApp } from "./api-config";
import { notReached } from "./connection";
import { getOfflineBackend } from "./offline-backend";
import { KEPT_COPY_WAIT_MS, within } from "./within";
import { deliveryPlan, sourcesFromCache, type DeliveryPlan, type LocalFacts } from "./delivery-plan";
import type {
  Book,
  Track,
  PlaybackSourceChoice,
  RecordingSources,
  MediaFault,
} from "./types";
export {
  canFallBackToDevice,
  fallbackNotice,
  isTransportFailure,
  offlinePreference,
  type StreamRequest,
} from "./device-fallback";
export const sourceKey = (id: string) => `playback-source:${id}`;
export const deviceFaultKey = (id: string) => `device-fault:${id}`;
export async function preferredSource(
  id: string,
): Promise<PlaybackSourceChoice> {
  return (
    ((await localDB.preferences.get(sourceKey(id)))
      ?.value as PlaybackSourceChoice) || "auto"
  );
}
export async function setPreferredSource(
  id: string,
  value: PlaybackSourceChoice,
) {
  invalidateWarmSources();
  await localDB.preferences.put({ key: sourceKey(id), value });
}
export async function deviceFault(id: string) {
  return (await localDB.preferences.get(deviceFaultKey(id)))?.value as
    MediaFault | undefined;
}
// Last known sources for a recording, without asking the server.
export async function cachedRecordingSources(
  book: Book,
): Promise<RecordingSources> {
  const key = `recording-sources:${book.recordingId}`;
  return (
    ((await localDB.preferences.get(key))?.value as RecordingSources) || {
      recordingId: book.recordingId,
      faults: book.faults || {},
      managedCopies: 0,
      serverFiles: book.tracks.filter(
        (track) => track.serverAvailable || track.sourceType === "local",
      ).length,
      originalFiles: book.tracks.filter((track) => track.sourceType !== "local")
        .length,
      tracks: book.tracks.map((track) => ({
        id: track.id,
        server: track.serverAvailable || track.sourceType === "local",
        original: track.sourceType !== "local",
      })),
    }
  );
}
// Only a predicted file transition can consume a warm answer. Opening Sources
// or changing a fault always gets a fresh read. No media bytes are requested.
type WarmSources = {
  owner: number;
  recording: string;
  track: string;
  expires: number;
  answer: Promise<RecordingSources>;
};
let warm: WarmSources | undefined;
function invalidateWarmSources() {
  warm = undefined;
}
if (typeof window !== "undefined" && window.addEventListener) {
  for (const event of ["offline", "online", "sonder:downloads-changed", "sonder:library-changed", "sonder:authenticated"])
    window.addEventListener(event, invalidateWarmSources);
}

const sourcesRequest = (recording: string) =>
  patientApi<RecordingSources>(`/recordings/${encodeURIComponent(recording)}/sources`);

export function warmNextSources(book: Book, next: Track) {
  const owner = userId();
  if (!navigator.onLine || (warm?.track === next.id && warm.owner === owner && Date.now() < warm.expires)) return;
  // Touch only the next file's record. playbackInput rechecks it and all
  // preferences when it actually needs the file.
  void localDB.downloads.get(next.id).catch(() => {});
  const answer = sourcesRequest(book.recordingId);
  warm = { owner, recording: book.recordingId, track: next.id, expires: Date.now() + 4000, answer };
  void answer.catch(() => {
    if (warm?.answer === answer) invalidateWarmSources();
  });
}

type AskedSources = { sources: RecordingSources | null; reached: boolean };
// Asks the server, whatever the browser says about the network. `onReachable` runs when it answered.
async function askRecordingSources(
  book: Book,
  onReachable?: () => void,
  entering?: Track,
): Promise<AskedSources> {
  const { owner, db } = accountDatabase();
  const predicted = warm;
  invalidateWarmSources();
  try {
    const ready = predicted && predicted.owner === owner && predicted.recording === book.recordingId &&
      predicted.track === entering?.id && Date.now() < predicted.expires;
    const state = await (ready
      ? predicted.answer.catch((error) => {
          if (owner !== userId() || notReached(error)) throw error;
          return sourcesRequest(book.recordingId);
        })
      : sourcesRequest(book.recordingId));
    if (owner !== userId()) throw new AccountChanged();
    onReachable?.();
    await db.preferences.put({ key: `recording-sources:${book.recordingId}`, value: state });
    return { sources: state, reached: true };
  } catch (error) {
    if (owner !== userId()) throw new AccountChanged();
    return { sources: null, reached: !notReached(error) };
  }
}
export async function getRecordingSources(
  book: Book,
  onReachable?: () => void,
  entering?: Track,
): Promise<RecordingSources> {
  return (await askRecordingSources(book, onReachable, entering)).sources ?? cachedRecordingSources(book);
}
/** Whether the app's storage has the track's file, or could not tell. */
const fileMayBeHeld = async (trackId: string) =>
  (await getOfflineBackend()?.audioSize(trackId).then((size) => size !== null, () => true)) ?? false;
/** Listen on a book that is not kept, without an answer from the server. */
export const NOT_ON_DEVICE = "No connection. This audiobook is not on this device.";
// Reads what the page knows about this play and returns its delivery plan
// (src/delivery-plan.ts); a play the plan refuses throws its message.
export async function playbackInput(
  book: Book,
  track: Track,
  recentFailure = false,
  onReachable?: () => void,
  /** The player holds this track already, so a play goes on with it. */
  loaded = false,
): Promise<DeliveryPlan> {
  const [chosen, fault, download] = await Promise.all([
    preferredSource(book.recordingId),
    deviceFault(book.recordingId),
    localDB.downloads.get(track.id),
  ]);
  const known: LocalFacts = { chosen, deviceFault: fault, download, recentFailure, copyUnreadable: await copyUnreadable(download) };
  // A recent outage sends an explicit stream straight to the device copy, so
  // the load must not wait for a request to a server that just failed. The
  // sources are read from the cache and refreshed in the background; if the
  // server answers, `onReachable` lets the memory go.
  let sources: RecordingSources;
  if (sourcesFromCache(known)) {
    sources = await cachedRecordingSources(book);
    void getRecordingSources(book, onReachable).catch(() => {});
  } else {
    // What can play without the server: a kept copy, also one whose record was lost, or what the player holds. It does
    // not wait for a server that does not answer; a late answer is still stored.
    const held = !!download || (await fileMayBeHeld(track.id));
    const playable = loaded || (held && !fault);
    const asking = askRecordingSources(book, onReachable, track);
    const asked = await (playable ? within(KEPT_COPY_WAIT_MS, asking) : asking).catch((error): AskedSources => {
      if (error instanceof AccountChanged) throw error;
      return { sources: null, reached: false };
    });
    // The app has no copy of a stream to play instead; a browser's service worker may.
    if (!asked.reached && !loaded && !held && isNativeApp()) throw new Error(NOT_ON_DEVICE);
    // An explicit server or original choice plays the kept copy for now, as after a stream that failed.
    if (!asked.reached) {
      known.recentFailure = true;
      if (held) known.download ??= { trackId: track.id };
    }
    sources = asked.sources ?? (await cachedRecordingSources(book));
  }
  const plan = deliveryPlan({ ...known, online: navigator.onLine, sources, track });
  if ("error" in plan) throw new Error(plan.error);
  return plan;
}
export function clearStreamCache() {
  navigator.serviceWorker?.controller?.postMessage("clear-stream-cache");
}
