import { ACTIVE_ACQUISITION_STATUSES, isActiveAcquisitionStatus } from "./acquisition-vocabulary.ts";
import { placeholderEditionSql } from "./placeholder-edition.ts";

/*
 * Derivation of a work's media state from a database handle (ADR 0011). This file opens no
 * database itself, so `scripts/materialise-media-states.mjs` can run it against any
 * database file, also when the server cannot start. The server uses it through
 * `work-media-state.ts`.
 */

type Database = import("better-sqlite3").Database;

export type WorkMediaStateValue =
  | "missing"
  | "queued"
  | "failed"
  | "available";

/** "another_language": the downloaded recording is a release in another language than its series' (#897). */
export type WorkMediaHoldReason = "unreleased" | "empty_search" | "another_language";

export type WorkMediaState = {
  state: WorkMediaStateValue;
  holdReason: WorkMediaHoldReason | null;
  acquisitionId: string | null;
  updatedAt: number;
};

type TrackedRow = { workId: string; holdReason: string | null; updatedAt: number };
type LatestAcquisition = { workId: string; id: string; status: string; updatedAt: number };

const ids = (workIds: Iterable<string>) => JSON.stringify([...new Set(workIds)]);

/**
 * Works with playable audio: an edition that is not a placeholder (`placeholder-edition.ts`)
 * and whose first recording has a track.
 */
export function playableWorks(database: Database, workIds: Iterable<string>) {
  const rows = database
    .prepare(
      `SELECT DISTINCT e.work_id AS workId FROM audio_editions e
       JOIN recordings r
         ON r.rowid=(SELECT MIN(r2.rowid) FROM recordings r2 WHERE r2.edition_id=e.id)
       WHERE e.work_id IN (SELECT value FROM json_each(?))
         AND NOT ${placeholderEditionSql("e.id")}
         AND EXISTS(SELECT 1 FROM tracks t WHERE t.recording_id=r.id)`,
    )
    .all(ids(workIds)) as { workId: string }[];
  return new Set(rows.map((row) => row.workId));
}

function trackedRows(database: Database, userId: number, workIds: Iterable<string>) {
  const rows = database
    .prepare(
      `SELECT work_id AS workId,hold_reason AS holdReason,updated_at AS updatedAt
       FROM work_media_states
       WHERE user_id=? AND work_id IN (SELECT value FROM json_each(?))`,
    )
    .all(userId, ids(workIds)) as TrackedRow[];
  return new Map(rows.map((row) => [row.workId, row]));
}

/**
 * Prepare a query in its series-pack form (ADR 0027); a database from before packs (one the rollback script reads)
 * has no `acquisition_works`, and every acquisition there is for its `work_id`: the plain form.
 */
function preparePackAware(database: Database, packs: string, plain: string) {
  try {
    return database.prepare(packs);
  } catch (error) {
    if (!/no such table: acquisition_works/.test((error as Error).message)) throw error;
    return database.prepare(plain);
  }
}

/**
 * The user's latest acquisition of each work. The works an acquisition is for: a series pack's are its
 * `acquisition_works` rows, any other's its `work_id`.
 */
function latestUserAcquisitions(database: Database, userId: number, workIds: Iterable<string>) {
  // A torrent fetched for its ebook (#901) is not the work's audio on its way; a database from before packs has
  // no `kind` either, so its plain form reads every acquisition as before.
  const latest = (link: string, ebookFilter = "") => `SELECT workId,id,status,updatedAt FROM (
         SELECT json_each.value AS workId,a.id,a.status,a.updated_at AS updatedAt,
           ROW_NUMBER() OVER (PARTITION BY json_each.value ORDER BY a.updated_at DESC,a.rowid DESC) AS n
         FROM user_acquisitions u JOIN acquisitions a ON a.id=u.acquisition_id
           JOIN json_each(?) ON ${link}
         WHERE u.user_id=?${ebookFilter}
       ) WHERE n=1`;
  const rows = preparePackAware(
    database,
    latest(`(a.work_id=json_each.value AND NOT EXISTS(SELECT 1 FROM acquisition_works p WHERE p.acquisition_id=a.id))
             OR EXISTS(SELECT 1 FROM acquisition_works p WHERE p.acquisition_id=a.id AND p.work_id=json_each.value)`, " AND a.kind IS NOT 'ebook'"),
    latest("a.work_id=json_each.value"),
  ).all(ids(workIds), userId) as LatestAcquisition[];
  return new Map(rows.map((row) => [row.workId, row]));
}

/**
 * Another account's download on its way for a work in the user's library (one library for every account, #968;
 * ADR 0011's amendment): the latest audio acquisition still on its way that the user has no part in, for each work
 * of which the user has a library row. The work shows as queued for the user too, so no account starts it a second
 * time. A database from before `user_library` or `kind` (one the rollback script reads) has none.
 */
function sharedDownloads(database: Database, userId: number, workIds: Iterable<string>, joining: string | null = null) {
  // The downloads on their way that the user has no part in are few: they are read first, then matched to the works.
  const shared = (link: string) => `WITH running AS MATERIALIZED (
         SELECT q.rowid AS n,q.id,q.work_id,q.status,q.updated_at FROM acquisitions q
         WHERE q.kind IS NOT 'ebook' AND q.status IN (SELECT value FROM json_each(?))
           AND EXISTS(SELECT 1 FROM user_acquisitions u WHERE u.acquisition_id=q.id)
           AND NOT EXISTS(SELECT 1 FROM user_acquisitions u WHERE u.acquisition_id=q.id AND u.user_id=?)
       )
       SELECT workId,id,status,updatedAt FROM (
         SELECT json_each.value AS workId,running.id,running.status,running.updated_at AS updatedAt,
           ROW_NUMBER() OVER (PARTITION BY json_each.value ORDER BY running.updated_at DESC,running.n DESC) AS n
         FROM running JOIN json_each(?) ON ${link}
         WHERE json_each.value=? OR EXISTS(SELECT 1 FROM user_library l JOIN audio_editions e ON e.id=l.book_id
                      WHERE l.user_id=? AND e.work_id=json_each.value)
       ) WHERE n=1`;
  let rows: LatestAcquisition[];
  try {
    rows = preparePackAware(
      database,
      shared(`(running.work_id=json_each.value AND NOT EXISTS(SELECT 1 FROM acquisition_works p WHERE p.acquisition_id=running.id))
               OR EXISTS(SELECT 1 FROM acquisition_works p WHERE p.acquisition_id=running.id AND p.work_id=json_each.value)`),
      shared("running.work_id=json_each.value"),
    ).all(JSON.stringify(ACTIVE_ACQUISITION_STATUSES), userId, ids(workIds), joining, userId) as LatestAcquisition[];
  } catch (error) {
    if (!/no such (table: user_library|column: q\.kind)/.test((error as Error).message)) throw error;
    rows = [];
  }
  return new Map(rows.map((row) => [row.workId, row]));
}

/** Only for an explicit Get after checking visibility and removal. Ordinary reads stay library-scoped. */
export function sharedDownloadForGet(database: Database, userId: number, workId: string) {
  return sharedDownloads(database, userId, [workId], workId).get(workId)?.id;
}

function deriveState(
  row: TrackedRow | undefined,
  job: LatestAcquisition | undefined,
  playable: boolean,
  shared?: LatestAcquisition,
): WorkMediaState {
  const holdReason = (row?.holdReason as WorkMediaHoldReason | null) ?? null;
  const updatedAt = Math.max(row?.updatedAt ?? 0, job?.updatedAt ?? 0);
  // A stored hold is returned as stored, also while the work is playable: reads never
  // write, and only a `ready` acquisition or the user's retry clears a hold (ADR 0011).
  if (playable)
    return { state: "available", holdReason, acquisitionId: null, updatedAt };
  if (job && isActiveAcquisitionStatus(job.status))
    return { state: "queued", holdReason, acquisitionId: job.id, updatedAt };
  // Another account's download on its way comes before the user's own failed one: the book is on its way.
  if (shared)
    return { state: "queued", holdReason, acquisitionId: shared.id, updatedAt: Math.max(updatedAt, shared.updatedAt) };
  if (job?.status === "error")
    return { state: "failed", holdReason, acquisitionId: job.id, updatedAt };
  return { state: "missing", holdReason, acquisitionId: null, updatedAt };
}

/**
 * Media states of many works for one user in four queries, whatever the number of works.
 * Works without a media state are absent from the map. Only reads: it writes nothing.
 *
 * A work in the user's library that another account's download is on its way for has a media state too (queued, with
 * that acquisition), unless it is playable already: a playable work the user neither tracks nor got has none, as
 * before.
 */
export function deriveWorkMediaStates(
  database: Database,
  userId: number,
  workIds: Iterable<string>,
) {
  const list = [...new Set(workIds)];
  const states = new Map<string, WorkMediaState>();
  if (!list.length) return states;
  const rows = trackedRows(database, userId, list);
  const jobs = latestUserAcquisitions(database, userId, list);
  const shared = sharedDownloads(database, userId, list);
  const tracked = list.filter((workId) => rows.has(workId) || jobs.has(workId) || shared.has(workId));
  if (!tracked.length) return states;
  const playable = playableWorks(database, tracked);
  for (const workId of tracked) {
    const own = rows.has(workId) || jobs.has(workId);
    if (!own && playable.has(workId)) continue;
    states.set(workId, deriveState(rows.get(workId), jobs.get(workId), playable.has(workId), shared.get(workId)));
  }
  return states;
}

export type MaterialiseResult = {
  inserted: number;
  updated: number;
  unchanged: number;
  dryRun: boolean;
};

type StoredRow = {
  workId: string;
  state: string;
  holdReason: string | null;
  acquisitionId: string | null;
  updatedAt: number;
};

/**
 * Write the derived media state into the stored columns of `work_media_states` (`state`,
 * `hold_reason`, `acquisition_id`, `updated_at`) for every user and work that has a media
 * state, creating the row where it is missing, so that an image from before ADR 0011, which
 * reads those columns, shows the same states after a rollback. `hold_reason` is written as
 * the read returns it: as stored, also for an available work. Idempotent: a second run changes nothing.
 * Runs in one transaction; with `dryRun` it only counts.
 */
export function materialiseWorkMediaStates(
  database: Database,
  { dryRun = false }: { dryRun?: boolean } = {},
): MaterialiseResult {
  const run = database.transaction(() => {
    const result: MaterialiseResult = { inserted: 0, updated: 0, unchanged: 0, dryRun };
    // Every pair the derived read gives a state: a tracking row, or an acquisition of the
    // user for an existing work (a row's work must exist: work_id references works).
    const pairs = (link: string) => `SELECT user_id AS userId,work_id AS workId FROM work_media_states
         UNION
         SELECT u.user_id,l.workId FROM user_acquisitions u
           JOIN (${link}) l ON l.acquisitionId=u.acquisition_id
           JOIN works w ON w.id=l.workId
           JOIN users us ON us.id=u.user_id
         ORDER BY 1,2`;
    const plain = "SELECT id AS acquisitionId,work_id AS workId FROM acquisitions WHERE work_id IS NOT NULL";
    const paired = preparePackAware(
      database,
      pairs(`SELECT a.id AS acquisitionId,a.work_id AS workId FROM acquisitions a
               WHERE a.work_id IS NOT NULL AND a.kind IS NOT 'ebook' AND NOT EXISTS(SELECT 1 FROM acquisition_works p WHERE p.acquisition_id=a.id)
             UNION SELECT acquisition_id,work_id FROM acquisition_works`),
      pairs(plain),
    ).all() as { userId: number; workId: string }[];
    const byUser = new Map<number, string[]>();
    for (const pair of paired)
      byUser.set(pair.userId, [...(byUser.get(pair.userId) ?? []), pair.workId]);
    const stored = database.prepare(
      `SELECT work_id AS workId,state,hold_reason AS holdReason,acquisition_id AS acquisitionId,updated_at AS updatedAt
       FROM work_media_states WHERE user_id=? AND work_id IN (SELECT value FROM json_each(?))`,
    );
    const write = database.prepare(
      `INSERT INTO work_media_states(user_id,work_id,state,hold_reason,acquisition_id,updated_at)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(user_id,work_id) DO UPDATE SET state=excluded.state,hold_reason=excluded.hold_reason,
         acquisition_id=excluded.acquisition_id,updated_at=excluded.updated_at`,
    );
    for (const [userId, workIds] of byUser) {
      const states = deriveWorkMediaStates(database, userId, workIds);
      const rows = new Map(
        (stored.all(userId, ids(workIds)) as StoredRow[]).map((row) => [row.workId, row]),
      );
      for (const [workId, state] of states) {
        const row = rows.get(workId);
        if (
          row &&
          row.state === state.state &&
          row.holdReason === state.holdReason &&
          row.acquisitionId === state.acquisitionId &&
          row.updatedAt === state.updatedAt
        ) {
          result.unchanged++;
          continue;
        }
        if (row) result.updated++;
        else result.inserted++;
        if (!dryRun)
          write.run(
            userId,
            workId,
            state.state,
            state.holdReason,
            state.acquisitionId,
            state.updatedAt,
          );
      }
    }
    return result;
  });
  // IMMEDIATE takes the write lock first, so a running server cannot change the tables
  // between the derived read and the write.
  return dryRun ? run.deferred() : run.immediate();
}
