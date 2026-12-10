/*
 * One library for every account (#968; spec #964, decisions 6 to 9).
 *
 * The rule: a work with a file (a recording with a track, or an ebook edition the reader lists) is in the library
 * of every account that has not removed it. It is applied at three moments, each by writing library rows:
 *   - a file arrives (a finished download, an upload, an import): `shareWork`;
 *   - an account is made: `startLibraryOf`;
 *   - once, at the first start with this change, for what is stored: `shareStoredWorksOnce`.
 * A work without a file stays with the accounts that added it, through its placeholder, until its first file arrives.
 *
 * What the rule writes is the account's own row, as any library row: its shelf status, and from then on its place,
 * Finished, Want to read and chosen recording. Nothing is copied from another account. The row is marked `shared`,
 * so it never counts as the account's own act: the administrator removes a book's files whoever received it
 * (`series-removal.ts`). The work's library origin for a receiver is "manual" (added on its own), so removing a
 * series never offers it.
 *
 * An account removed a work when it has no library row of any of the work's audio editions and a hidden entry of at
 * least one (`accountRemovedWork`). Such a work stays removed: no moment above writes a row for it, and a finished
 * download does not either (`acquisitions.ts`); Add to library and a Get by hand put it back.
 *
 * This file imports nothing of the accounts (`users.ts` calls it when an account is made).
 */
import { sqlite } from "./db.ts";
import { removeUserLibraryRow, setLibraryOrigin } from "./library-origin.ts";
import { ensurePlaceholder, placeholderEditionSql } from "./placeholder-edition.ts";

/** The settings row that marks the one-time pass as done; its value is when it ran and how many rows it wrote. */
export const ONE_LIBRARY_MARKER = "migration:one-library";

/** The id prefix of an ebook set's consensus text, which is no file of its own (`ebook-set-consensus.ts`). */
const CONSENSUS = "set-consensus:";

type Edition = { id: string; placeholder: boolean };
type Row = { status: string; shared: number };

/** The work's audio editions, the oldest first, each with whether it is a placeholder. */
function editionsOf(workId: string): Edition[] {
  return (
    sqlite
      .prepare(`SELECT e.id,${placeholderEditionSql("e.id")} AS placeholder FROM audio_editions e WHERE e.work_id=? ORDER BY e.rowid`)
      .all(workId) as { id: string; placeholder: 0 | 1 }[]
  ).map((edition) => ({ id: edition.id, placeholder: edition.placeholder === 1 }));
}

function rowOf(userId: number, editionId: string) {
  return sqlite.prepare("SELECT status,shared FROM user_library WHERE user_id=? AND book_id=?").get(userId, editionId) as Row | undefined;
}

function hides(userId: number, editionId: string) {
  return !!sqlite.prepare("SELECT 1 FROM user_hidden_library WHERE user_id=? AND book_id=?").get(userId, editionId);
}

function hasEbook(workId: string) {
  return !!sqlite
    .prepare("SELECT 1 FROM ebook_editions WHERE work_id=? AND substr(id,1,length(?))<>? LIMIT 1")
    .get(workId, CONSENSUS, CONSENSUS);
}

/** Whether the work has a file: a recording with a track, or an ebook edition the reader lists. */
export function workHasFile(workId: string) {
  return editionsOf(workId).some((edition) => !edition.placeholder) || hasEbook(workId);
}

/** Every work with a file, in the order the works were made. */
function worksWithFile() {
  return sqlite
    .prepare(
      `SELECT w.id FROM works w
       WHERE EXISTS(SELECT 1 FROM audio_editions e JOIN recordings r ON r.edition_id=e.id JOIN tracks t ON t.recording_id=r.id WHERE e.work_id=w.id)
          OR EXISTS(SELECT 1 FROM ebook_editions b WHERE b.work_id=w.id AND substr(b.id,1,length(?))<>?)
       ORDER BY w.rowid`,
    )
    .pluck()
    .all(CONSENSUS, CONSENSUS) as string[];
}

function accountIds() {
  return sqlite.prepare("SELECT id FROM users ORDER BY id").pluck().all() as number[];
}

/**
 * Whether the account removed the work from its library: it has no library row of any of the work's audio editions
 * and a hidden entry of at least one. A work it never had, and a work it has, are not removed.
 */
export function accountRemovedWork(userId: number, workId: string) {
  const editions = editionsOf(workId);
  return !editions.some((edition) => rowOf(userId, edition.id)) && editions.some((edition) => hides(userId, edition.id));
}

/** The accounts that removed the work. */
export function accountsThatRemoved(workId: string) {
  return accountIds().filter((userId) => accountRemovedWork(userId, workId));
}

/** When the edition came into the first library that still has it, as far as the library rows say. */
function knownSince(editionId: string) {
  return (sqlite.prepare("SELECT MIN(added_at) FROM user_library WHERE book_id=? AND added_at>0").pluck().get(editionId) as number | null) ?? null;
}

function insertRow(userId: number, editionId: string, status: string, addedAt: number, shared: number) {
  return (
    sqlite
      .prepare("INSERT INTO user_library(user_id,book_id,status,added_at,shared) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING")
      .run(userId, editionId, status, addedAt, shared).changes > 0
  );
}

/**
 * Gives one account what the rule owes it of one work with a file, and answers the rows written.
 *
 * - A work the account removed: nothing.
 * - A work with audio: a row of each audio edition with a track that the account neither has nor hid, with the shelf
 *   status of its placeholder row when it has one (else "unread"); its placeholder rows go once it has a row of real
 *   audio, as when audio arrives for a book on a shelf (`claimWorkAudio`).
 * - A work with an ebook only: its placeholder's row (the placeholder made when the work has none), when the work is
 *   not in the account's library.
 *
 * `arrived` is the time the file arrived, when it just did: the added time of every row written. For an account that
 * takes up what is stored (`arrived` null) a work it did not have gets the time the edition is known since, so its
 * library reads in the order the books came; a recording that joins a work it has already gets `now`, after the
 * recordings it had, so the recording it plays by default stays the same.
 */
function receive(userId: number, workId: string, arrived: number | null, now: number) {
  const editions = editionsOf(workId);
  const inLibrary = editions.some((edition) => rowOf(userId, edition.id));
  if (!inLibrary && editions.some((edition) => hides(userId, edition.id))) return 0;
  const real = editions.filter((edition) => !edition.placeholder);
  let written = 0;
  let addedAt = arrived ?? now;
  if (real.length) {
    const held = editions.flatMap((edition) => (edition.placeholder ? [rowOf(userId, edition.id)] : [])).find((row) => row);
    for (const edition of real) {
      if (rowOf(userId, edition.id) || hides(userId, edition.id)) continue;
      const at = arrived ?? (inLibrary ? now : (knownSince(edition.id) ?? now));
      if (insertRow(userId, edition.id, held?.status ?? "unread", at, held ? held.shared : 1)) written += 1;
      addedAt = Math.min(addedAt, at);
    }
    if (real.some((edition) => rowOf(userId, edition.id)))
      for (const edition of editions) if (edition.placeholder && rowOf(userId, edition.id)) removeUserLibraryRow(userId, edition.id);
  } else if (!inLibrary) {
    const placeholder = ensurePlaceholder(sqlite, workId);
    addedAt = arrived ?? knownSince(placeholder) ?? now;
    if (insertRow(userId, placeholder, "unread", addedAt, 1)) written += 1;
  }
  if (!inLibrary && written) setLibraryOrigin(userId, workId, "manual", { addedAt });
  return written;
}

/**
 * A file arrived for the work, or its files changed: every account that has not removed it gets it (the rule above),
 * with `at` as its added time. A work without a file changes nothing. Called inside the transaction that wrote the
 * file's rows, after the rows of the account that brought it. Answers the rows written.
 */
export function shareWork(workId: string, at = Date.now()) {
  return sqlite.transaction(() => {
    if (!workHasFile(workId)) return 0;
    let written = 0;
    for (const userId of accountIds()) written += receive(userId, workId, at, at);
    return written;
  })();
}

/** An account was made: it starts with every work that has a file. Answers the rows written. */
export function startLibraryOf(userId: number) {
  return sqlite.transaction(() => {
    const now = Date.now();
    let written = 0;
    for (const workId of worksWithFile()) written += receive(userId, workId, null, now);
    return written;
  })();
}

/**
 * Once, at the first start with this change (`migration:one-library` in `settings`): every account gets every work
 * with a file that it has not removed. It only adds library rows (and the placeholder of a work with an ebook only,
 * and the library origin of a work that joins); it changes no row an account has, no place, no Want to read and no
 * hidden entry. Every row it writes is marked `shared`, so `DELETE FROM user_library WHERE shared=1` takes them back.
 * Answers the rows written, or null when it ran before.
 */
export function shareStoredWorksOnce() {
  return sqlite.transaction((): number | null => {
    if (sqlite.prepare("SELECT 1 FROM settings WHERE key=?").get(ONE_LIBRARY_MARKER)) return null;
    const now = Date.now();
    const works = worksWithFile();
    let written = 0;
    for (const userId of accountIds()) for (const workId of works) written += receive(userId, workId, null, now);
    sqlite.prepare("INSERT INTO settings(key,value) VALUES(?,?)").run(ONE_LIBRARY_MARKER, JSON.stringify({ at: now, rows: written }));
    return written;
  })();
}

/**
 * An audio edition of the work is about to be deleted with its files (`series-removal.ts`): each account's row of it
 * goes as its own removal does (`removeUserLibraryRow`: a work that leaves a library takes its origin with it). An
 * account that has the work on Want to read keeps it in its library through the placeholder, as a book it added.
 * Answers what `editionRemoved` needs once the edition is gone.
 */
export function releaseEdition(workId: string, editionId: string) {
  const removers = accountsThatRemoved(workId);
  const holders = sqlite.prepare("SELECT user_id FROM user_library WHERE book_id=?").pluck().all(editionId) as number[];
  for (const userId of holders) {
    const others = editionsOf(workId).some((edition) => edition.id !== editionId && rowOf(userId, edition.id));
    if (!others && sqlite.prepare("SELECT 1 FROM user_want_to_read WHERE user_id=? AND work_id=?").get(userId, workId)) {
      const row = sqlite.prepare("SELECT added_at FROM user_library WHERE user_id=? AND book_id=?").pluck().get(userId, editionId) as number;
      const placeholder = ensurePlaceholder(sqlite, workId);
      if (placeholder !== editionId) insertRow(userId, placeholder, "unread", row, 0);
    }
    removeUserLibraryRow(userId, editionId);
  }
  return { removers };
}

/**
 * The edition is gone. A work that still has a file stays in every other account's library (the rule), and stays
 * removed for the accounts that had removed it, whose hidden entries of the deleted edition went with it: they get
 * one of the work's placeholder.
 */
export function editionRemoved(workId: string, released: { removers: number[] }) {
  if (!workHasFile(workId)) return;
  for (const userId of released.removers) {
    if (accountRemovedWork(userId, workId) || editionsOf(workId).some((edition) => rowOf(userId, edition.id))) continue;
    sqlite.prepare("INSERT INTO user_hidden_library(user_id,book_id) VALUES(?,?) ON CONFLICT DO NOTHING").run(userId, ensurePlaceholder(sqlite, workId));
  }
  shareWork(workId);
}
