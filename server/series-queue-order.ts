// The series queue's order (ADR 0010, #898), pure so the Activity source can read it without opening the database:
// a job the owner moved to the front (Search now) first, the latest such first; then the oldest row first. `alias` is
// the table's name in a query that joins it ("j").
export function seriesQueueOrder(alias = "") {
  const column = (name: string) => (alias ? `${alias}.${name}` : name);
  return `${column("front_at")} IS NULL, ${column("front_at")} DESC, ${column("rowid")}`;
}

/** The two tables of the search queue (#965): a saved series' searches, and those of a book added on its own. */
export type SearchQueueName = "series" | "title";
export const SEARCH_QUEUE_TABLES: Record<SearchQueueName, string> = { series: "series_acquisition_jobs", title: "title_search_jobs" };

/**
 * The jobs of both tables as one queue (#965), each with what the one order reads: `queue` (its table), `front_at`
 * (a series job the owner moved to the front), `queued_at` (when its row was made; a series row from before #965 has
 * none and counts as older than every row with one) and `seq` (its table's rowid). `columns` are the further columns
 * of a job, each written once per table with the aliases `s` (series) and `t` (title).
 */
export function searchQueueRows(columns: { series: string; title: string } = { series: "", title: "" }) {
  const more = (text: string) => (text.trim() ? `, ${text}` : "");
  return `SELECT 'series' AS queue, s.id, s.status, s.retry_at, s.front_at, COALESCE(s.queued_at, 0) AS queued_at, s.rowid AS seq${more(columns.series)}
            FROM series_acquisition_jobs s
          UNION ALL
          SELECT 'title' AS queue, t.id, t.status, t.retry_at, NULL AS front_at, t.queued_at, t.rowid AS seq${more(columns.title)}
            FROM title_search_jobs t`;
}

/**
 * The one order of the search queue (#965), over `searchQueueRows`: within the series table it is `seriesQueueOrder`
 * (rows are made in the order of their rowid), and a title search stands where its age puts it among them.
 */
export const SEARCH_QUEUE_ORDER = "front_at IS NULL, front_at DESC, queued_at, queue, seq";

type Database = import("better-sqlite3").Database;

/**
 * Every place in the queue, by job id: the search running now is 1st, the waiting jobs that may run follow in the
 * queue's order (as Activity counts them); a job waiting to try its source again has none until its time.
 */
export function searchQueuePlaces(database: Database, now: number) {
  const rows = database
    .prepare(`SELECT id, status, retry_at AS retryAt FROM (${searchQueueRows()}) WHERE status IN ('pending','searching') ORDER BY ${SEARCH_QUEUE_ORDER}`)
    .all() as { id: string; status: string; retryAt: number | null }[];
  return queuePlacesOf(rows, now);
}

/** The places of rows that are already in the queue's order. */
export function queuePlacesOf<Id>(rows: readonly { id: Id; status: string; retryAt?: number | null }[], now: number) {
  let place = rows.filter((row) => row.status === "searching").length;
  const places = new Map<Id, number>();
  for (const row of rows) if (row.status === "pending" && !(row.retryAt && row.retryAt > now)) places.set(row.id, ++place);
  return places;
}
