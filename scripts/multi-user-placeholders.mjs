// The multi-user check's placeholder rule (#617), shared by scripts/verify-multi-user.mjs (live) and its unit test.
// A placeholder is an audio edition whose recordings have no track (#483, server/placeholder-edition.ts): in
// `GET /api/books` a row with no `tracks`. The rule never reads the id, so it holds for `hc-*`, `placeholder-*`
// (an ebook-only book, #555) and whatever id a later placeholder gets.
// Keep side-effect free: importing this module must not launch a browser or reach a server.

/** @typedef {{ id: string, workId?: string, title?: string, inLibrary?: boolean, tracks?: unknown[] | null }} BookRow */

/** @param {BookRow} book */
export function isPlaceholder(book) {
  return !book.tracks?.length;
}

/**
 * The placeholders in a fresh account's `GET /api/books` that are not its own by the one-library rule (#968). The
 * check's QA user is made for the run and starts with every book with a file that an account has, so a book with an
 * ebook only is in its library through its placeholder: `ebookWorkIds` are the works of the ebooks its
 * `GET /api/ebooks` lists. Any other placeholder it sees is someone else's (a book without a file stays with the
 * account that added it): a leak.
 * @param {BookRow[]} userBooks
 * @param {Iterable<string>} [ebookWorkIds]
 */
export function leakedPlaceholders(userBooks, ebookWorkIds = []) {
  const withEbook = new Set(ebookWorkIds);
  return userBooks.filter((book) => isPlaceholder(book) && !(book.inLibrary && book.workId && withEbook.has(book.workId)));
}

/**
 * @param {BookRow[]} userBooks
 * @param {Iterable<string>} [ebookWorkIds]
 */
export function assertNoLeakedPlaceholders(userBooks, ebookWorkIds = []) {
  const leaked = leakedPlaceholders(userBooks, ebookWorkIds);
  if (leaked.length)
    throw new Error("Another account's placeholders are visible to a user: " + leaked.map((b) => `${b.title ?? ""} (${b.id})`).join(", "));
}

/** @typedef {{ workId: string, title?: string, finished?: boolean, wantToRead?: boolean, recordings?: { progress?: unknown }[], ebooks?: { place?: unknown }[] }} WorkRow */

/**
 * What breaks the one-library rule (#968) for an account made just now, from what it and the administrator read. The
 * rule: a book with a file that at least one account has in its library is in the library of every account that has
 * not removed it. The check can read one account that has books, the administrator, so it holds the new account to
 * what follows from his library alone:
 * - every recording with a track that is in the administrator's library is in the new account's
 *   (`adminBooks`, `userBooks`: each account's `GET /api/books`, the administrator's read after the account was made);
 * - every book in the administrator's library that has an ebook is in the new account's (`adminWorks`, `userWorks`:
 *   each account's `GET /api/library`; `ebookWorkIds`: the works of the ebooks `GET /api/ebooks` lists);
 * - what the new account has is a book with a file, unread and with no place: no row it reads has progress, each row
 *   in its library is "unread", and each book of its library has a recording or an ebook and is neither Finished nor
 *   on Want to read;
 * - a book of the new account opens on a recording that plays: its chosen recording is not one marked faulty while
 *   another of its recordings is not (the mark is everyone's, and the account chose nothing yet).
 * A book on the server that no account has (a sample book, a stored recording nobody added) is in no library: it is
 * not asked of the new account, and its row outside the account's library is no fault. Neither is a recording the
 * administrator does not have (he removed it, or it is another account's), whether the new account has it or not.
 * Answers the faults as sentences, none when the rule holds.
 * @param {{ adminBooks: (BookRow & { status?: string, progress?: unknown })[], adminWorks: WorkRow[], userBooks: (BookRow & { status?: string, progress?: unknown })[], userWorks: WorkRow[], ebookWorkIds?: Iterable<string> }} reads
 * @returns {string[]}
 */
export function newAccountFaults({ adminBooks, adminWorks, userBooks, userWorks, ebookWorkIds = [] }) {
  const withEbook = new Set(ebookWorkIds);
  const name = (book) => `${book.title ?? ""} (${book.id ?? book.workId})`;
  const list = (rows) => rows.slice(0, 10).map(name).join(", ") + (rows.length > 10 ? `, and ${rows.length - 10} more` : "");
  const faults = [];
  const has = new Set(userBooks.filter((book) => book.inLibrary).map((book) => book.id));
  const lacking = adminBooks.filter((book) => book.inLibrary && !isPlaceholder(book) && !has.has(book.id));
  if (lacking.length) faults.push("A new account's library lacks recordings the administrator has: " + list(lacking));
  const works = new Set(userWorks.map((work) => work.workId));
  const lackingEbooks = adminWorks.filter((work) => withEbook.has(work.workId) && !works.has(work.workId));
  if (lackingEbooks.length) faults.push("A new account's library lacks books with an ebook that the administrator has: " + list(lackingEbooks));
  const started = userBooks.filter((book) => !!book.progress || (book.inLibrary && (book.status ?? "unread") !== "unread"));
  if (started.length) faults.push("A new account's books are not unread and without a place: " + list(started));
  const empty = userWorks.filter((work) => !work.recordings?.length && !work.ebooks?.length);
  if (empty.length) faults.push("A new account's library holds books without a file: " + list(empty));
  const marked = userWorks.filter((work) => work.finished || work.wantToRead || work.recordings?.some((recording) => recording.progress) || work.ebooks?.some((ebook) => ebook.place));
  if (marked.length) faults.push("A new account's library holds a place, a finished book or a Want to read that is not its own: " + list(marked));
  const markedFaulty = (recording) => !!recording?.faults?.recording;
  const onFaulty = userWorks.filter(
    (work) => markedFaulty(work.recordings?.find((recording) => recording.recordingId === work.chosenRecordingId)) && work.recordings.some((recording) => !markedFaulty(recording)),
  );
  if (onFaulty.length) faults.push("A new account's book opens on a recording marked faulty while it has one that is not: " + list(onFaulty));
  return faults;
}
