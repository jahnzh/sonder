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
 * check's QA user is made for the run and starts with every book that has a file, so a book with an ebook only is
 * in its library through its placeholder: `ebookWorkIds` are the works of the ebooks its `GET /api/ebooks` lists. Any
 * other placeholder it sees is someone else's (a book without a file stays with the account that added it): a leak.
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

/**
 * The books of a fresh account's `GET /api/books` that break the one-library rule (#968): a book with a file is in
 * the library of every account that has not removed it, unread and with no place. Every row a new account reads is
 * such a book (a recording with a track, or the placeholder of a book with an ebook only), so each must be in its
 * library, "unread", without progress.
 * @param {(BookRow & { status?: string, progress?: unknown })[]} userBooks
 */
export function notStartedWith(userBooks) {
  return userBooks.filter((book) => !book.inLibrary || (book.status ?? "unread") !== "unread" || !!book.progress);
}
