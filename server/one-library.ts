/*
 * One library for every account (#968; spec #964, decisions 6 to 9).
 *
 * The rule: a work with a file (a recording with a track, or an ebook edition the reader lists) that at least one
 * account has in its library is in the library of every account that has not removed it. What an account receives of
 * it is what the accounts that have it have: each recording that is in some account's library (and the recording
 * that just arrived), or, when nobody has a recording of it and it has an ebook, the work through its placeholder. A
 * work with a file that no account has stays out of every library (Discover lists it as on the server, and adding it
 * there shares it like any arrival), and so does a stored recording that no account has. The rule is applied at three
 * moments, each by writing library rows:
 *   - a file arrives (a finished download, an upload, an import), or an account adds a work that has a file:
 *     `shareWork`, called once the row of the account that brought or added it is written (see there for the ebook
 *     imports, which call it before that row and are completed by the add that follows);
 *   - an account is made: `startLibraryOf`;
 *   - once, at the first start with this change, for what is stored: `shareStoredWorksOnce`.
 * A work without a file stays with the accounts that added it, through its placeholder, until its first file arrives.
 *
 * What the rule writes is the account's own row, as any library row: its shelf status, and from then on its place,
 * Finished, Want to read and chosen recording. Nothing is copied from another account. The row is marked `shared`,
 * so it never counts as the account's own act: the administrator removes a book's files whoever received it
 * (`series-removal.ts`). A recording given in place of an account's placeholder row keeps that row's mark instead:
 * a book the account put on its shelf itself stays its own. The work's library origin for a receiver is "manual"
 * (added on its own), so removing a series never offers it.
 *
 * An account removed a work when it has no library row of any of the work's audio editions and a hidden entry of at
 * least one (`accountRemovedWork`). Such a work stays removed: no moment above writes a row for it, and a finished
 * download does not either (`acquisitions.ts`); Add to library and a Get by hand put it back. The removal outlives the
 * files: when the administrator deletes them, the hidden entry moves to the work's placeholder (`editionRemoved`).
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

/** Whether any account has a library row of the audio edition. */
function held(editionId: string) {
  return !!sqlite.prepare("SELECT 1 FROM user_library WHERE book_id=? LIMIT 1").get(editionId);
}

/** Whether any account has the work in its library: a row of any of its audio editions, placeholder included. */
export function workIsHeld(workId: string) {
  return editionsOf(workId).some((edition) => held(edition.id));
}

/** Every work with a file that some account has in its library, in the order the works were made. */
function heldWorksWithFile() {
  return sqlite
    .prepare(
      `SELECT w.id FROM works w
       WHERE (EXISTS(SELECT 1 FROM audio_editions e JOIN recordings r ON r.edition_id=e.id JOIN tracks t ON t.recording_id=r.id WHERE e.work_id=w.id)
           OR EXISTS(SELECT 1 FROM ebook_editions b WHERE b.work_id=w.id AND substr(b.id,1,length(?))<>?))
         AND EXISTS(SELECT 1 FROM audio_editions e JOIN user_library u ON u.book_id=e.id WHERE e.work_id=w.id)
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
 * - A work no account has in its library, and a work the account removed: nothing.
 * - A work some account has a recording of: a row of each such recording that the account neither has nor removed,
 *   with the shelf status and the mark of its placeholder row when it has one (else "unread" and `shared`); its
 *   placeholder rows go when it is given a row of real audio, as when audio arrives for a book on a shelf
 *   (`claimWorkAudio`). A stored recording that is in no library is not handed out; the recording that just arrived
 *   (`arrivedEdition`) is, also when the account that brought it had removed the work meanwhile.
 * - A work nobody has a recording of, with an ebook: its placeholder's row, when the work is not in the account's
 *   library.
 *
 * `arrived` is the time the file arrived, when it just did: the added time of every row written. For an account that
 * takes up what is stored (`arrived` null) a work it did not have gets the time the edition is known since, so its
 * library reads in the order the books came; a recording that joins a work it has already gets `now`, after the
 * recordings it had, so the recording it plays by default stays the same.
 */
function receive(userId: number, workId: string, arrived: number | null, now: number, arrivedEdition?: string) {
  const editions = editionsOf(workId);
  if (!editions.some((edition) => held(edition.id))) return 0;
  const inLibrary = editions.some((edition) => rowOf(userId, edition.id));
  if (!inLibrary && editions.some((edition) => hides(userId, edition.id))) return 0;
  const recordings = editions.filter((edition) => !edition.placeholder && (held(edition.id) || edition.id === arrivedEdition));
  let written = 0;
  let addedAt = arrived ?? now;
  if (recordings.length) {
    const shelved = editions.flatMap((edition) => (edition.placeholder ? [rowOf(userId, edition.id)] : [])).find((row) => row);
    for (const edition of recordings) {
      if (rowOf(userId, edition.id) || hides(userId, edition.id)) continue;
      const at = arrived ?? (inLibrary ? now : (knownSince(edition.id) ?? now));
      if (insertRow(userId, edition.id, shelved?.status ?? "unread", at, shelved ? shelved.shared : 1)) written += 1;
      addedAt = Math.min(addedAt, at);
    }
    // Only beside a row written here: a placeholder row an account keeps beside a recording it has is left as it is.
    if (written) for (const edition of editions) if (edition.placeholder && rowOf(userId, edition.id)) removeUserLibraryRow(userId, edition.id);
  } else if (!inLibrary && hasEbook(workId)) {
    const placeholder = ensurePlaceholder(sqlite, workId);
    addedAt = arrived ?? knownSince(placeholder) ?? now;
    if (insertRow(userId, placeholder, "unread", addedAt, 1)) written += 1;
  }
  if (!inLibrary && written) setLibraryOrigin(userId, workId, "manual", { addedAt });
  return written;
}

/**
 * A file arrived for the work, an account added a work that has one, or its files changed: every account that has
 * not removed it gets it (the rule above), with `at` as its added time. A work without a file, and a work no account
 * has in its library (nobody added it, or every account removed it), change nothing.
 *
 * What a caller has done before: stored the file (the recording with its tracks, or the ebook edition under the
 * work), and written the library row of the account that brought or added the work, where it writes one. That row is
 * what makes a work nobody had a work an account has, so a call before it gives such a work to nobody. The two ebook
 * imports (`downloadEbook`, `importEbook` in `ebooks.ts`, and `linkEbook` for an edition they find stored) call it
 * so, before the row of the account that brought the ebook: a work some account has is shared at once, and for a
 * work nobody had the add that follows (`joinLibraryWithEbook`, through `addWorkToLibrary`) writes that row and
 * calls this again, which completes it. The reader's link (`POST /api/reader/:id/link`) only moves an ebook to a
 * work and writes no row at all: its work is shared when an account has it.
 *
 * It runs in a transaction of its own and reads what is stored then. The imports, `addWorkToLibrary` and a series'
 * add call it inside the transaction that wrote their rows. `POST /api/library`, `acquire` (a recording on the
 * server that an account gets) and `settleJoinedBooks` call it outside one, after the account's row is written: that
 * row stands whether or not the sharing after it does.
 *
 * `arrivedEdition` is the recording a download just made: the accounts that have the work get it whoever brought it.
 * Answers the rows written.
 */
export function shareWork(workId: string, at = Date.now(), arrivedEdition?: string) {
  return sqlite.transaction(() => {
    if (!workHasFile(workId) || !workIsHeld(workId)) return 0;
    let written = 0;
    for (const userId of accountIds()) written += receive(userId, workId, at, at, arrivedEdition);
    return written;
  })();
}

/** A library row of the audio edition was written for an account: its work is shared as `shareWork` shares it. */
export function shareEdition(editionId: string, at = Date.now()) {
  const workId = sqlite.prepare("SELECT work_id FROM audio_editions WHERE id=?").pluck().get(editionId) as string | undefined;
  return workId ? shareWork(workId, at) : 0;
}

/**
 * An account was made: it starts with every work with a file that some account has in its library. Answers the rows
 * written.
 */
export function startLibraryOf(userId: number) {
  return sqlite.transaction(() => {
    const now = Date.now();
    let written = 0;
    for (const workId of heldWorksWithFile()) written += receive(userId, workId, null, now);
    return written;
  })();
}

/**
 * Once, at the first start with this change (`migration:one-library` in `settings`): every account gets every work
 * with a file that some account has in its library and that it has not removed. The works are read before anything
 * is written, so a work nobody has stays out of every library. It changes no place, no Want to read and no hidden
 * entry. It adds library rows (and the library origin of a work that joins), each marked `shared`, and changes no row
 * an account has, with one exception: an account that has a work through its own placeholder row, while another
 * account has a recording of it, gets that recording with the placeholder row's shelf status and mark (its own,
 * `shared = 0`) and loses the placeholder row, as when audio arrives for a book on a shelf (`claimWorkAudio`). So
 * `DELETE FROM user_library WHERE shared=1` takes back the rows it wrote but those, and does not bring such a
 * placeholder row back. Answers the rows written, or null when it ran before.
 */
export function shareStoredWorksOnce() {
  return sqlite.transaction((): number | null => {
    if (sqlite.prepare("SELECT 1 FROM settings WHERE key=?").get(ONE_LIBRARY_MARKER)) return null;
    const now = Date.now();
    const works = heldWorksWithFile();
    let written = 0;
    for (const userId of accountIds()) for (const workId of works) written += receive(userId, workId, null, now);
    sqlite.prepare("INSERT INTO settings(key,value) VALUES(?,?)").run(ONE_LIBRARY_MARKER, JSON.stringify({ at: now, rows: written }));
    return written;
  })();
}

/**
 * An audio edition of the work is about to be deleted with its files (`series-removal.ts`): each account's row of it
 * goes as its own removal does (`removeUserLibraryRow`: a work that leaves a library takes its origin with it). An
 * account that has no other row of the work keeps the work through its placeholder, with the row's shelf status and
 * added time, when the work has an ebook (it is still a book with a file) or is on the account's Want to read.
 * Answers what `editionRemoved` needs once the edition is gone.
 */
export function releaseEdition(workId: string, editionId: string) {
  const removers = accountsThatRemoved(workId);
  const ebook = hasEbook(workId);
  const holders = sqlite.prepare("SELECT user_id AS userId,status,added_at AS addedAt,shared FROM user_library WHERE book_id=?").all(editionId) as {
    userId: number;
    status: string;
    addedAt: number;
    shared: number;
  }[];
  for (const row of holders) {
    const others = editionsOf(workId).some((edition) => edition.id !== editionId && rowOf(row.userId, edition.id));
    const wanted = !!sqlite.prepare("SELECT 1 FROM user_want_to_read WHERE user_id=? AND work_id=?").get(row.userId, workId);
    if (!others && (wanted || ebook)) {
      const placeholder = ensurePlaceholder(sqlite, workId);
      // On Want to read the book is one the account put on its shelf: its own from here on.
      if (placeholder !== editionId) insertRow(row.userId, placeholder, row.status, row.addedAt, wanted ? 0 : row.shared);
    }
    removeUserLibraryRow(row.userId, editionId);
  }
  return { removers };
}

/**
 * The edition is gone. The accounts that had removed the work keep it removed, though their hidden entries of the
 * deleted edition went with it: each gets one of the work's placeholder (made when the work has none), so the work
 * stays out of their library when it is downloaded again. A work that still has a file is then shared again: an
 * account that had only the deleted recording gets the ones that are left.
 */
export function editionRemoved(workId: string, released: { removers: number[] }) {
  for (const userId of released.removers) {
    if (accountRemovedWork(userId, workId) || editionsOf(workId).some((edition) => rowOf(userId, edition.id))) continue;
    sqlite.prepare("INSERT INTO user_hidden_library(user_id,book_id) VALUES(?,?) ON CONFLICT DO NOTHING").run(userId, ensurePlaceholder(sqlite, workId));
  }
  shareWork(workId);
}
