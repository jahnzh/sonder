/**
 * Automatic multi-track audio reordering from continuous alignment maps (#1010).
 *
 * When a multi-file audiobook imports with alphabetically sorted filenames (for example, `Appendix A`
 * before `Book V` or `Synopsis.mp3` after the final chapter), whole-book alignment still discovers
 * every matched track's true EPUB position. Whichever stream is continuous is authoritative: when
 * matched tracks are internally continuous against the EPUB spine but inverted across tracks, this
 * module updates `tracks.track_index` to match the EPUB order and refreshes `audioFingerprint` across
 * the recording's alignment jobs so existing maps stay valid.
 */
import { eq } from "drizzle-orm";
import { db, sqlite } from "./db.ts";
import * as s from "./schema.ts";
import {
  findServedAlignmentJob,
  flushAlignmentMapFiles,
  listServedAlignmentSummaries,
  publish as transitionPublish,
  refreshRecordingAudioFingerprintInTx,
} from "./alignment-transitions.ts";
import {
  alignmentMapUsable,
  type AlignmentInterval,
  type AlignmentJob,
} from "../src/reading-types.ts";

export const MIN_TRACK_INTERVALS = 5;
export const MIN_INTERNAL_MONOTONICITY = 0.85;

export type TrackOrderCandidate = {
  id: string;
  index: number;
};

export type TrackOrderInterval = Pick<
  AlignmentInterval,
  "trackId" | "section" | "paragraphId" | "start" | "end"
>;

type EpubPos = {
  section: number;
  para: number;
};

function parseEpubPos(interval: TrackOrderInterval): EpubPos {
  const colon = interval.paragraphId.indexOf(":");
  if (colon > 0) {
    const sec = Number(interval.paragraphId.slice(0, colon));
    const para = Number(interval.paragraphId.slice(colon + 1));
    if (Number.isFinite(sec) && Number.isFinite(para)) {
      return { section: sec, para };
    }
  }
  return { section: interval.section, para: 0 };
}

function comparePos(a: EpubPos, b: EpubPos): number {
  return a.section - b.section || a.para - b.para;
}

/**
 * Computes a corrected `trackId[]` order for a multi-track recording from its alignment intervals,
 * or returns `null` when no reorder is warranted (single-track recording, fewer than 2 reliably
 * anchored tracks, non-continuous/noisy internal track matches, or anchored tracks already in order).
 */
export function planTrackOrderFromAlignment(
  tracks: readonly TrackOrderCandidate[],
  intervals: readonly TrackOrderInterval[],
): string[] | null {
  if (tracks.length < 2 || intervals.length < MIN_TRACK_INTERVALS * 2) return null;

  const sortedTracks = [...tracks].sort((a, b) => a.index - b.index);
  const trackOrder = new Map(sortedTracks.map((track, pos) => [track.id, pos]));
  const byTrack = new Map<string, { start: number; pos: EpubPos }[]>();

  for (const interval of intervals) {
    if (!trackOrder.has(interval.trackId)) continue;
    let list = byTrack.get(interval.trackId);
    if (!list) {
      list = [];
      byTrack.set(interval.trackId, list);
    }
    list.push({ start: interval.start, pos: parseEpubPos(interval) });
  }

  type AnchoredTrack = {
    id: string;
    currentPos: number;
    median: EpubPos;
  };

  const anchored: AnchoredTrack[] = [];
  let totalPairs = 0;
  let forwardPairs = 0;

  for (const track of sortedTracks) {
    const list = byTrack.get(track.id);
    if (!list || list.length < MIN_TRACK_INTERVALS) continue;

    list.sort((a, b) => a.start - b.start);
    for (let i = 1; i < list.length; i++) {
      if (comparePos(list[i].pos, list[i - 1].pos) >= 0) forwardPairs++;
    }
    totalPairs += list.length - 1;

    const sortedPositions = list.map((entry) => entry.pos).sort(comparePos);
    const median = sortedPositions[Math.floor(sortedPositions.length / 2)];
    anchored.push({
      id: track.id,
      currentPos: trackOrder.get(track.id)!,
      median,
    });
  }

  if (anchored.length < 2) return null;
  if (totalPairs === 0 || forwardPairs / totalPairs < MIN_INTERNAL_MONOTONICITY) return null;

  const desiredAnchored = [...anchored].sort(
    (a, b) => comparePos(a.median, b.median) || a.currentPos - b.currentPos,
  );

  // Already monotonic in EPUB order: leave track order (including any unmapped bonus tracks) untouched.
  const hasInversion = desiredAnchored.some((track, i) => track.id !== anchored[i].id);
  if (!hasInversion) return null;

  const anchoredIds = new Set(desiredAnchored.map((track) => track.id));
  const unmappedIds = sortedTracks
    .filter((track) => !anchoredIds.has(track.id))
    .map((track) => track.id);

  return [...desiredAnchored.map((track) => track.id), ...unmappedIds];
}

export type ReorderResult =
  | { reordered: false }
  | {
      reordered: true;
      order: string[];
      previousOrder: string[];
      oldFingerprint: string;
      newFingerprint: string;
      refreshedJobs: number;
    };

/**
 * Atomically applies an alignment-derived track order to `tracks.track_index` and refreshes
 * `audioFingerprint` on every alignment job of `recordingId` that matched the pre-reorder fingerprint.
 * On-disk `map.json` files are written after the SQLite transaction commits so a rollback never leaves
 * stale files on disk and the write lock is not held across large file writes.
 */
export function applyAlignmentTrackOrder(
  recordingId: string,
  intervals: readonly TrackOrderInterval[],
  computeAudioFingerprint: (recordingId: string) => string,
): ReorderResult {
  let mapsToWrite: AlignmentJob[] = [];
  const result = sqlite.transaction(() => {
    const tracks = db
      .select({ id: s.tracks.id, index: s.tracks.index })
      .from(s.tracks)
      .where(eq(s.tracks.recordingId, recordingId))
      .all()
      .sort((a, b) => a.index - b.index);

    const planned = planTrackOrderFromAlignment(tracks, intervals);
    if (!planned) return { reordered: false } as const;

    const previousOrder = tracks.map((track) => track.id);
    const oldFingerprint = computeAudioFingerprint(recordingId);
    const updateTrack = sqlite.prepare("UPDATE tracks SET track_index=? WHERE id=? AND recording_id=?");
    for (let index = 0; index < planned.length; index++) {
      updateTrack.run(index, planned[index], recordingId);
    }
    const newFingerprint = computeAudioFingerprint(recordingId);
    const refreshed = refreshRecordingAudioFingerprintInTx(recordingId, oldFingerprint, newFingerprint);
    mapsToWrite = refreshed.mapsToWrite;

    return {
      reordered: true,
      order: planned,
      previousOrder,
      oldFingerprint,
      newFingerprint,
      refreshedJobs: refreshed.updated,
    } as const;
  }).immediate();

  if (result.reordered && mapsToWrite.length) {
    flushAlignmentMapFiles(mapsToWrite);
  }
  return result;
}

type OrderLog = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
};

/**
 * Publishes `job` via the alignment transitions module and, when the published map is usable
 * (not rejected by #379), automatically reorders inverted multi-track recordings and syncs
 * `published.audioFingerprint` in place when it matched the pre-reorder fingerprint.
 */
export function publishAlignmentWithTrackOrder(
  job: AlignmentJob,
  status: "ready" | "partial",
  computeAudioFingerprint?: (recordingId: string) => string,
  log: OrderLog = console,
): AlignmentJob {
  const published = transitionPublish(job, status);
  if (
    computeAudioFingerprint &&
    alignmentMapUsable(published) &&
    published.intervals.length >= MIN_TRACK_INTERVALS * 2
  ) {
    try {
      const result = applyAlignmentTrackOrder(
        published.recordingId,
        published.intervals,
        computeAudioFingerprint,
      );
      if (result.reordered) {
        if (published.audioFingerprint === result.oldFingerprint) {
          published.audioFingerprint = result.newFingerprint;
        }
        log.info?.(
          `alignment track order: reordered ${result.order.length} tracks for ${published.recordingId} on publish (refreshed ${result.refreshedJobs} job fingerprint(s))`,
        );
      }
    } catch (error) {
      log.warn?.(
        `alignment track order: could not reorder ${published.recordingId} after publish: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return published;
}

/**
 * Scans existing published maps of multi-track recordings once (e.g. on server startup) using
 * lightweight summaries and loading only one full map per multi-track recording at a time. Idempotent.
 */
export function backfillAlignmentTrackOrders(
  computeAudioFingerprint: (recordingId: string) => string,
  log: OrderLog = console,
): { checked: number; reordered: number } {
  const multiTrackRecordings = sqlite
    .prepare("SELECT recording_id FROM tracks GROUP BY recording_id HAVING COUNT(*) > 1")
    .pluck()
    .all() as string[];
  if (!multiTrackRecordings.length) return { checked: 0, reordered: 0 };

  const bestIdByRecording = new Map<string, { id: string; coverage: number }>();
  for (const summary of listServedAlignmentSummaries(multiTrackRecordings)) {
    if (!alignmentMapUsable(summary) || summary.intervalCount < MIN_TRACK_INTERVALS * 2) continue;
    const prev = bestIdByRecording.get(summary.recordingId);
    if (!prev || summary.coverage > prev.coverage) {
      bestIdByRecording.set(summary.recordingId, { id: summary.id, coverage: summary.coverage });
    }
  }

  let checked = 0;
  let reordered = 0;
  for (const [recordingId, best] of bestIdByRecording) {
    checked++;
    try {
      const job = findServedAlignmentJob(best.id);
      if (!job || !alignmentMapUsable(job)) continue;
      const result = applyAlignmentTrackOrder(recordingId, job.intervals, computeAudioFingerprint);
      if (result.reordered) {
        reordered++;
        log.info?.(
          `alignment track order: reordered ${result.order.length} tracks for ${recordingId} (refreshed ${result.refreshedJobs} job fingerprint(s))`,
        );
      }
    } catch (error) {
      log.warn?.(
        `alignment track order: could not reorder ${recordingId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { checked, reordered };
}
