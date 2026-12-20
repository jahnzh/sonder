// What stays the administrator's (spec #964, decision 3): method/path pairs an account that is not the administrator
// must receive 403 for. Get (the searches, the adds, the imports, the account's own downloads) is every account's
// since #966 and is not listed.
// Shared by scripts/verify-multi-user.mjs (live) and tests/users.test.ts (unit).
// Keep side-effect free: importing this module must not launch a browser or hit production.
// The live check sends each request of `FORBIDDEN` to production: every id names nothing ("qa-none") and every body
// is refused by its route, so a request that were let through would still change nothing. A route that would act on
// an empty body goes in `FORBIDDEN_UNIT_ONLY`, which only the unit test sends.
// `tests/users.test.ts` fails on a registered route that is not a GET and is in neither list here nor in its own list
// of what every account may call: a route added later is classified there or here.

/** @type {ReadonlyArray<readonly [string, string, Record<string, unknown>?]>} */
export const FORBIDDEN = Object.freeze([
  // Settings › Connections and every key: the writes and each connection's test.
  ["PATCH", "/api/settings", { torbox: 5 }],
  ["POST", "/api/settings/guide/test", {}],
  ["POST", "/api/settings/jev/test", {}],
  ["POST", "/api/audiobookdb/test", {}],
  ["POST", "/api/prowlarr/test", {}],
  ["POST", "/api/torbox/test", {}],
  ["POST", "/api/annas/test", {}],
  ["POST", "/api/zlib/test", {}],
  ["POST", "/api/mam/test", {}],
  ["POST", "/api/local/test", {}],
  // TorBox's own library, its older address of a magnet link, and MAM's seeding list.
  ["GET", "/api/torbox/files"],
  ["POST", "/api/torbox/import", {}],
  ["POST", "/api/torbox/magnet", {}],
  ["GET", "/api/mam/seeding"],
  // Match and Edit.
  ["GET", "/api/catalogue/search?q=test"],
  ["GET", "/api/catalogue/match"],
  ["GET", "/api/works/qa-none/catalogue"],
  ["PUT", "/api/works/qa-none/catalogue", {}],
  ["DELETE", "/api/works/qa-none/catalogue"],
  ["PUT", "/api/recordings/qa-none/release", {}],
  ["DELETE", "/api/recordings/qa-none/release"],
  ["GET", "/api/works/qa-none/metadata"],
  ["PATCH", "/api/works/qa-none/metadata", {}],
  ["POST", "/api/works/qa-none/cover", {}],
  ["PATCH", "/api/recordings/qa-none/metadata", {}],
  ["GET", "/api/works/qa-none/metadata/match"],
  ["POST", "/api/works/qa-none/metadata/match", {}],
  ["POST", "/api/works/qa-none/metadata/auto", {}],
  ["GET", "/api/series/qa-none/metadata/auto"],
  ["POST", "/api/series/qa-none/metadata/auto", {}],
  ["GET", "/api/recordings/qa-none/chapters"],
  ["PUT", "/api/recordings/qa-none/chapters", {}],
  ["POST", "/api/recordings/qa-none/chapters/lookup", {}],
  ["PATCH", "/api/works/qa-none/ebook-set/default", {}],
  ["POST", "/api/works/qa-none/ebook-set/reevaluate", {}],
  ["POST", "/api/reader/qa-none/link", {}],
  // Save to server, server copies and fault marks; removing a series' files.
  ["POST", "/api/books/qa-none/keep", {}],
  ["DELETE", "/api/recordings/qa-none/server-copy"],
  ["PUT", "/api/recordings/qa-none/faults/recording", {}],
  ["DELETE", "/api/recordings/qa-none/faults/recording"],
  ["POST", "/api/acquisitions/copy-qa-none/control", { action: "retry" }],
  ["POST", "/api/acquisitions/qa-none/control", { action: "pause" }],
  ["DELETE", "/api/series/qa-none", { bookIds: ["qa-none"] }],
  // Starting Reading sync, the alignment pool, and text prepared ahead.
  ["POST", "/api/alignments", {}],
  ["PATCH", "/api/alignments/qa-none", {}],
  ["GET", "/api/alignments/backfill"],
  ["GET", "/api/alignments/pool"],
  ["GET", "/api/alignments/pool/staging"],
  ["POST", "/api/alignments/recover", {}],
  ["POST", "/api/alignments/qa-none/anchors", {}],
  ["GET", "/api/prepared-text"],
  // Preparing the Guide.
  ["POST", "/api/ebooks/qa-none/guide/prepare", {}],
  ["POST", "/api/ebooks/qa-none/guide/cancel", {}],
  // Accounts.
  ["GET", "/api/users"],
  ["POST", "/api/users", {}],
  ["PATCH", "/api/users/999999999", {}],
  ["DELETE", "/api/users/999999999"],
  ["GET", "/api/account-requests"],
  ["POST", "/api/account-requests/qa-none/approve", {}],
  ["POST", "/api/account-requests/qa-none/decline", {}],
  ["POST", "/api/want-to-read/hardcover-copy", { userId: 999999999 }],
  // Activity › Server and every process switch (backups among them).
  ["GET", "/api/activity"],
  ["POST", "/api/activity/processes/backups/pause", {}],
  ["POST", "/api/activity/services/qa-none/restart", {}],
  ["POST", "/api/activity/services/qa-none/disable", {}],
  ["POST", "/api/activity/items/retry", {}],
  ["POST", "/api/activity/items/cancel", {}],
  ["POST", "/api/activity/items/resume", {}],
  ["POST", "/api/activity/items/discard", {}],
  // Percent-encoded variants of administrator routes must be refused too (review r2#1).
  ["GET", "/api/%74orbox/files"],
  ["DELETE", "/api/recordings/qa-none/server%2Dcopy"],
  ["POST", "/api/%61lignments", {}],
  ["POST", "/api/books/qa-none/%6beep", {}],
  ["GET", "/api/%61ctivity"],
]);

/**
 * What stays the administrator's and would act on an empty body if it were let through (a match of the whole
 * library, a sweep of the staged folders, the two backfills): the unit test sends these, the live check never does.
 * @type {ReadonlyArray<readonly [string, string, Record<string, unknown>?]>}
 */
export const FORBIDDEN_UNIT_ONLY = Object.freeze([
  // Feedback belongs to the administrator; dummy IDs ensure the checks never touch a real report.
  ["GET", "/api/feedback/admin"],
  ["GET", "/api/feedback/admin/health"],
  ["GET", "/api/feedback/admin/999999999"],
  ["GET", "/api/feedback/admin/999999999/media/audio"],
  ["POST", "/api/feedback/admin/999999999/transcribe", {}],
  ["PATCH", "/api/feedback/admin/999999999", { status: "resolved" }],
  ["DELETE", "/api/feedback/admin/999999999"],
  ["POST", "/api/catalogue/match", {}],
  ["POST", "/api/alignments/pool/staging/remove", {}],
  ["POST", "/api/alignments/backfill", {}],
  ["POST", "/api/prepared-text/backfill", {}],
]);

/**
 * Every field `GET /api/settings` answers an account that is not the administrator (spec #964): its own facts, which
 * sources are connected (booleans) and the Library Genesis mirror. Never a key, an account or the address of a
 * private service; a field that is not listed here fails the live check and the unit test.
 */
export const ACCOUNT_SETTINGS_FIELDS = Object.freeze([
  "name",
  "authenticationEnabled",
  "role",
  "hardcoverConfigured",
  "torboxConfigured",
  "prowlarrConfigured",
  "mamConfigured",
  "annasConfigured",
  "zlibConfigured",
  "libgenUrl",
]);
