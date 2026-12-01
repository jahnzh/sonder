/**
 * The Guide's builds in the database (#934): which build of an edition readers see, how Prepare, Prepare again,
 * Cancel and Resume change them, and the compact status the Book page and the status route read. Imports only the
 * database, so the library by work can read a status without the extraction's modules.
 *
 * The rules: an edition's first build is active from its start, so completed chapters are usable while later ones
 * run. A build made while another is active (Prepare again) stays inactive until it is ready; then one transaction
 * makes it the active build and removes the rows of the build it replaces. A rebuild that fails, stops or is cancelled
 * leaves the active Guide as it was.
 */
import { randomUUID } from "node:crypto";
import { sqlite } from "./db.ts";
import type { GuideJobStatus } from "./schema.ts";
import type { GuideBuild, GuideSummary } from "../src/types.ts";
import { PROMPT_VERSION } from "./guide-extract.ts";

export type GuideJobRow = {
  id: number;
  build_id: string;
  ebook_edition_id: string;
  is_active: number;
  status: string;
  total_chunks: number;
  completed_chunks: number;
  completed_end_ordinal: number;
  model_id: string | null;
  prompt_version: string;
  fingerprint: string | null;
  input_tokens: number;
  output_tokens: number;
  estimated_cost_usd: number;
  error: string | null;
  created_at: number;
  updated_at: number;
};

/** Statuses a build is still working through, or waiting in. */
export const MOVING: readonly GuideJobStatus[] = ["queued", "preparing"];
/** Statuses Resume (and Prepare) carry on from the committed chunks. */
export const RESUMABLE: readonly GuideJobStatus[] = ["stopped", "failed"];
/** Statuses Cancel ends. */
export const CANCELLABLE: readonly GuideJobStatus[] = ["queued", "preparing", "stopped", "failed"];

const failure = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
/** Children first: the entries are referenced by the other three. */
const BUILD_TABLES = ["guide_aliases", "guide_snapshots", "guide_mentions", "guide_entries"] as const;

export const jobByBuild = (buildId: string) =>
  (sqlite.prepare("SELECT * FROM guide_jobs WHERE build_id=?").get(buildId) as GuideJobRow | undefined) ?? null;
const latestJob = (editionId: string) =>
  (sqlite.prepare("SELECT * FROM guide_jobs WHERE ebook_edition_id=? ORDER BY id DESC LIMIT 1").get(editionId) as GuideJobRow | undefined) ?? null;
const activeJob = (editionId: string) =>
  (sqlite.prepare("SELECT * FROM guide_jobs WHERE ebook_edition_id=? AND is_active=1 ORDER BY id DESC LIMIT 1").get(editionId) as GuideJobRow | undefined) ?? null;

/** The rows of a build that is no longer anyone's Guide. */
export function removeBuildRows(buildId: string) {
  for (const table of BUILD_TABLES) sqlite.prepare(`DELETE FROM ${table} WHERE build_id=?`).run(buildId);
}

/**
 * Prepare (the administrator's): carries on a build of the edition that is running or waiting, resumes one that
 * stopped or failed, and otherwise starts a new build. A new build is active only when the edition has none.
 */
export function startGuideBuild(editionId: string, now = Date.now()): { job: GuideJobRow; started: boolean } {
  return sqlite.transaction(() => {
    const latest = latestJob(editionId);
    if (latest && (MOVING as readonly string[]).includes(latest.status)) return { job: latest, started: false };
    if (latest && (RESUMABLE as readonly string[]).includes(latest.status)) return { job: resumeGuideBuild(latest.build_id, now), started: true };
    const buildId = `gb_${randomUUID()}`;
    sqlite
      .prepare(
        `INSERT INTO guide_jobs(build_id,ebook_edition_id,is_active,status,prompt_version,created_at,updated_at)
         VALUES(?,?,?,'queued',?,?,?)`,
      )
      .run(buildId, editionId, activeJob(editionId) ? 0 : 1, PROMPT_VERSION, now, now);
    return { job: jobByBuild(buildId)!, started: true };
  })();
}

/** Resume or Retry: a stopped or failed build waits again and goes on from its committed chunks. */
export function resumeGuideBuild(buildId: string, now = Date.now()) {
  const job = jobByBuild(buildId);
  if (!job) throw failure(404, "This Guide preparation could not be found.");
  if (!(RESUMABLE as readonly string[]).includes(job.status)) throw failure(409, "Only a stopped Guide preparation can be resumed.");
  sqlite.prepare("UPDATE guide_jobs SET status='queued',error=NULL,updated_at=? WHERE build_id=?").run(now, buildId);
  return jobByBuild(buildId)!;
}

/**
 * Cancel: the build ends. A rebuild's rows go, as nobody reads them; an active build keeps what it committed, so the
 * chapters already prepared stay readable.
 */
export function cancelGuideBuild(buildId: string, now = Date.now()) {
  return sqlite.transaction(() => {
    const job = jobByBuild(buildId);
    if (!job) throw failure(404, "This Guide preparation could not be found.");
    if (!(CANCELLABLE as readonly string[]).includes(job.status)) throw failure(409, "This Guide preparation is not running.");
    sqlite.prepare("UPDATE guide_jobs SET status='cancelled',updated_at=? WHERE build_id=?").run(now, buildId);
    if (!job.is_active) removeBuildRows(buildId);
    return jobByBuild(buildId)!;
  })();
}

/** Cancel the edition's build that is running, waiting or stopped; 409 when there is none. */
export function cancelEditionGuide(editionId: string, now = Date.now()) {
  const latest = latestJob(editionId);
  if (!latest || !(CANCELLABLE as readonly string[]).includes(latest.status)) throw failure(409, "No Guide preparation of this book is running.");
  return cancelGuideBuild(latest.build_id, now);
}

/**
 * A build that committed its last chunk is ready. A rebuild becomes the edition's active build in the same
 * transaction, and the rows of the build it replaces are removed. Runs inside the caller's transaction.
 */
export function finishGuideBuild(buildId: string, now = Date.now()) {
  const job = jobByBuild(buildId);
  if (!job) return;
  sqlite.prepare("UPDATE guide_jobs SET status='ready',error=NULL,updated_at=? WHERE build_id=?").run(now, buildId);
  if (job.is_active) return;
  const replaced = sqlite.prepare("SELECT build_id FROM guide_jobs WHERE ebook_edition_id=? AND is_active=1").all(job.ebook_edition_id) as { build_id: string }[];
  sqlite.prepare("UPDATE guide_jobs SET is_active=0 WHERE ebook_edition_id=? AND is_active=1").run(job.ebook_edition_id);
  sqlite.prepare("UPDATE guide_jobs SET is_active=1 WHERE build_id=?").run(buildId);
  for (const row of replaced) removeBuildRows(row.build_id);
}

const entryCount = (buildId: string) => (sqlite.prepare("SELECT COUNT(*) AS n FROM guide_entries WHERE build_id=?").get(buildId) as { n: number }).n;

export function buildOf(job: GuideJobRow): GuideBuild {
  return {
    buildId: job.build_id,
    status: job.status as GuideBuild["status"],
    entries: entryCount(job.build_id),
    completedChunks: job.completed_chunks,
    totalChunks: job.total_chunks,
    completedEndOrdinal: job.completed_end_ordinal,
    modelId: job.model_id,
    error: job.error,
    updatedAt: job.updated_at,
  };
}

/**
 * The editions' Guides: the active build, and the newest later build while it is waiting, running or stopped (a
 * Prepare again). An edition with no build has none of either.
 */
export function guideSummaries(editionIds: readonly string[]): Map<string, GuideSummary> {
  const summaries = new Map<string, GuideSummary>();
  if (!editionIds.length) return summaries;
  const rows = sqlite
    .prepare("SELECT * FROM guide_jobs WHERE ebook_edition_id IN (SELECT value FROM json_each(?)) ORDER BY id")
    .all(JSON.stringify([...new Set(editionIds)])) as GuideJobRow[];
  const byEdition = new Map<string, GuideJobRow[]>();
  for (const row of rows) byEdition.set(row.ebook_edition_id, [...(byEdition.get(row.ebook_edition_id) ?? []), row]);
  for (const [editionId, jobs] of byEdition) {
    const active = [...jobs].reverse().find((job) => job.is_active) ?? null;
    const later = [...jobs].reverse().find((job) => !job.is_active && (!active || job.id > active.id)) ?? null;
    const rebuild = later && (later.status === "cancelled" || later.status === "ready") ? null : later;
    summaries.set(editionId, { active: active ? buildOf(active) : null, rebuild: rebuild ? buildOf(rebuild) : null });
  }
  return summaries;
}

export const guideSummary = (editionId: string): GuideSummary => guideSummaries([editionId]).get(editionId) ?? { active: null, rebuild: null };

// ---------------------------------------------------------------- the spend ledger

/** The first moment of the UTC calendar month of `now`. */
export const monthStart = (now: number) => {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
};
/** Spent this UTC calendar month on every Guide call (preparing, Live AI and Jev), in USD. */
export const monthSpend = (now = Date.now()) =>
  (sqlite.prepare("SELECT COALESCE(SUM(estimated_cost_usd),0) AS usd FROM guide_spend_log WHERE created_at>=?").get(monthStart(now)) as { usd: number }).usd;
