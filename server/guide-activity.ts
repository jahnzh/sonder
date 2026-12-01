/**
 * Activity source of Guide preparation (#934, ADR 0010). The vocabulary is `GUIDE_JOB_STATUSES` in
 * `server/schema.ts`, as `server/guide-store.ts` and `server/guide-jobs.ts` write it. An item is one build of an
 * edition's Guide: waiting, preparing (with the share of its chunks done), stopped (the spend cap or the connection;
 * Resume), failed (Retry), ready or cancelled. The loop's pause switch holds new chunks; Cancel ends a build.
 */
import type { ActivityItemAction, ActivityState } from "../src/types.ts";
import type { GuideJobStatus } from "./schema.ts";
import {
  activityFailure, assertOffered, clamp01, defineSource, itemWork, offeredActions, stateFrom, withWorks, type ActivityAction,
} from "./activity-source.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export const GUIDE_ACTIVITY_STATES: Record<GuideJobStatus, ActivityState> = {
  queued: "queued",
  preparing: "running",
  // Stopped by the spend cap or a missing connection: it waits for the administrator, with the reason.
  stopped: "paused",
  failed: "failed",
  ready: "done",
  cancelled: "done",
};

/** What each status offers on Activity: Cancel while it runs or waits, Resume when stopped, Retry when failed. */
export const GUIDE_ACTIONS: Record<GuideJobStatus, readonly ActivityItemAction[]> = {
  queued: ["cancel"],
  preparing: ["cancel"],
  stopped: ["resume", "cancel"],
  failed: ["retry", "cancel"],
  ready: [],
  cancelled: [],
};

export type GuideActivityRow = {
  build_id: string;
  ebook_edition_id: string;
  work_id: string | null;
  title: string | null;
  status: string;
  is_active: number;
  /** A ready build of the edition exists besides this one: this is a Prepare again. */
  rebuild: number;
  total_chunks: number;
  completed_chunks: number;
  entries: number;
  error: string | null;
  created_at: number;
  updated_at: number;
};

/** The Activity controls of a build, given by the app (`server/guide-store.ts`). */
export type GuideControls = {
  resume: (buildId: string) => unknown;
  cancel: (buildId: string) => unknown;
};

const buildOfItem = (id: string) => id.slice("guide:".length);
const statusOf = (deps: { sqlite: import("better-sqlite3").Database }, buildId: string) =>
  (deps.sqlite.prepare("SELECT status FROM guide_jobs WHERE build_id=?").get(buildId) as { status: string } | undefined)?.status ?? null;

const control = (name: "resume" | "retry" | "cancel"): ActivityAction => async (id, { deps }) => {
  const controls = deps.guide;
  if (!controls) throw activityFailure(400, "Guide preparation cannot be controlled here.");
  const buildId = buildOfItem(id);
  const status = statusOf(deps, buildId);
  if (!status) throw activityFailure(404, "This Guide preparation could not be found.");
  assertOffered(GUIDE_ACTIONS, status, name, name === "cancel" ? "This Guide preparation has ended." : "This Guide preparation is not stopped.");
  if (name === "cancel") controls.cancel(buildId);
  else controls.resume(buildId);
  return { ok: true, id };
};

export const guideSource = defineSource<GuideActivityRow[]>({
  kind: "guide",
  process: { id: "guide", label: "Guide preparation" },
  // A chunk is one model call of about 15 seconds; a quarter of an hour without one is stuck.
  stuckAfterMs: 15 * MINUTE,
  load: (sqlite, { userId }) => {
    const rows = sqlite
      .prepare(
        `SELECT j.build_id,j.ebook_edition_id,e.work_id,w.title,j.status,j.is_active,j.total_chunks,j.completed_chunks,j.error,j.created_at,j.updated_at,
           (SELECT COUNT(*) FROM guide_entries g WHERE g.build_id=j.build_id) AS entries,
           EXISTS(SELECT 1 FROM guide_jobs r WHERE r.ebook_edition_id=j.ebook_edition_id AND r.build_id<>j.build_id AND r.is_active=1 AND r.status='ready' AND j.is_active=0) AS rebuild
         FROM guide_jobs j LEFT JOIN ebook_editions e ON e.id=j.ebook_edition_id LEFT JOIN works w ON w.id=e.work_id
         WHERE j.status IN ('queued','preparing','stopped','failed') OR j.updated_at>?
         ORDER BY j.id`,
      )
      .all(Date.now() - 2 * DAY) as GuideActivityRow[];
    return withWorks(sqlite, userId, rows, (row) => row.work_id);
  },
  report(rows, _probe, { held }) {
    return {
      drafts: (rows as Array<GuideActivityRow & { work?: Parameters<typeof itemWork>[0] }>).map((row) => {
        const mapped = stateFrom(GUIDE_ACTIVITY_STATES, row.status);
        const progress = row.total_chunks > 0 ? clamp01(row.completed_chunks / row.total_chunks) : null;
        return {
          id: `guide:${row.build_id}`,
          kind: "guide" as const,
          processId: "guide",
          title: row.title ?? "Guide",
          detail: row.total_chunks > 0 ? `${row.completed_chunks} of ${row.total_chunks} parts, ${row.entries} entries` : null,
          user: null,
          state: mapped.state,
          progress: mapped.state === "running" || mapped.state === "paused" ? progress : null,
          host: null,
          ...itemWork(row.work),
          outsideLibrary: !!row.work && !row.work.inLibrary,
          facts: { kind: "guide" as const, status: row.status, entries: row.entries, rebuild: !!row.rebuild },
          startedAt: row.created_at,
          updatedAt: row.updated_at,
          error: mapped.unknown ?? row.error,
          actions: offeredActions(GUIDE_ACTIONS, row.status),
          changedAt: row.updated_at,
          // While the loop is switched off a preparing build does not move, and is not stuck for it.
          ...(held ? { quietLimitMs: null } : {}),
        };
      }),
    };
  },
  resume: control("resume"),
  retry: control("retry"),
  cancel: control("cancel"),
});
