# Architecture review: deepening opportunities

Date: 2026-11-02. Method: the `codebase-design` vocabulary (module, interface, seam, depth, leverage, locality) and its deletion test, applied to `server/` and `src/` by reading code through CodeGraph and targeted greps. Nothing was changed in code. Each candidate is a proposal for a decision, not a commitment.

Scope note: there is no `improve-codebase-architecture` skill installed, so this review used `codebase-design` directly. `GLOSSARY.md` covers the catalogue and reading-along terms only, and `docs/adr/` does not exist yet. Neither has been edited; where a candidate would need a new term or ADR, that is listed under it.

Evidence labels: **Verified** means seen in the source during this review. **Hypothesis** means inferred from file size or names and not yet read.

## Candidates, ranked by leverage

### 1. Admin authorization is a regex list, not part of each route's interface

**Verified.** `server/app.ts:278` is one `preHandler` containing about ten alternated path and method regexes that decide which routes call `requireAdmin`. Other routes call `requireAdmin` inline: `app.ts:473`, `alignment.ts:1071` and `1089`, `hardcover-routes.ts:53`, and all of `users.ts`. A route registered in `reader.ts` or `media-library.ts` is admin-only only if someone remembers to edit a regex in a different file (`/api/reader/:id/link` and the `/api/recordings/:id/faults|server-copy` routes already are).

- **Problem:** the route's access rule lives away from the route. A new admin route that misses the regex is open to every signed-in user, and nothing fails.
- **Deletion test:** deleting the regex block makes the rule reappear at each route. That is where it belongs, so the block is a shallow pass-through of knowledge.
- **Deepened shape:** one small interface, an `access` option on route registration (`"user"` or `"admin"`, default `"user"`). The `preHandler` reads `req.routeOptions.config.access`. One test enumerates `app.printRoutes()`/registered routes and asserts the admin set, so adding a route forces a decision.
- **Dependencies:** in-process (Fastify only). No adapter needed.
- **Tests:** a single route-policy test through `createApp()` replaces scattered per-route 403 checks. Keep one behavioural 403 test per distinct rule (the hardcover and settings partial rules at `app.ts:473` and `hardcover-routes.ts:53` are conditional and stay inline).
- **Risk:** low. The change is mechanical, but the current regex set must be transcribed exactly. Generate the before and after route lists and diff them.

### 2. User deletion hard-codes every feature's per-user tables

**Verified.** `server/users.ts:73` deletes from a literal list of 17 tables (`sessions`, `user_acquisitions`, … `user_hardcover_recording_editions`) and then runs `deletionHooks`. Only Hardcover uses `onUserDeleted` (`hardcover.ts:251`). The list is complete today, but `users.ts` must know the schema of every feature, so adding a per-user table in another file requires remembering this line. Forgetting it leaves another user's data orphaned. User IDs are also protected by a high-water mark (`setUserIdHighWater`), which suggests ID reuse was a real concern, and orphaned rows would be exposed to it.

- **Deepened shape:** `users.ts` keeps a registry, `ownsUserRows(table)`, called next to each `CREATE TABLE` (or schema definition) that has a `user_id`. Deletion iterates the registry. Alternatively, derive the set from `PRAGMA table_info` (every table with a `user_id` column except `users`), plus a test that fails when a `user_id` table is not covered.
- **Dependencies:** local-substitutable (SQLite, already used in tests with a temp DB).
- **Tests:** one test creates a user, writes a row in each registered table, deletes the user and asserts zero rows remain. This replaces trust in the list.
- **Risk:** low. Additive and testable. Do not change deletion order inside the transaction.

### 3. Progress write rules live inside an HTTP handler

**Verified.** `POST /api/progress` (`server/app.ts:376-454`) validates input, checks that the track belongs to the recording, applies last-writer-wins by `updatedAt`, writes `user_progress`, lets only the admin set track duration, flips library status `unread` to `listening`, and enqueues Hardcover status and progress writes. `CLAUDE.md` calls these the sync rules (never overwrite a newer position, per-recording progress). They can only be exercised through `createApp()` and HTTP.

- **Deepened shape:** `saveProgress(userId, role, input): { progress, conflict }` in its own module, with the route reduced to parse, call, return. The interface is the invariant set: per-recording keying, timestamp conflict, admin-only duration, status transition, Hardcover enqueue.
- **Seam:** the Hardcover enqueue is a dependency. Two adapters already exist in practice (real queue, and tests that inspect the outbox), so an injected `onProgressSaved` hook is justified. Keep it internal if the tests can use the real SQLite outbox.
- **Locality gain:** the reading-progress path in `server/reader.ts` and `hardcover.ts` (`queueHardcoverReadingProgress`) has the same shape. Doing this first gives the reading side a pattern to copy. **Hypothesis:** that path duplicates the conflict logic. It was not read in this review.
- **Risk:** medium. `tests/api.test.ts` and the e2e tests lean on current behaviour, and older clients still send earlier request shapes (see CLAUDE.md), so the route's tolerance must not change.

### 4. `server/hardcover.ts` (1,988 lines) mixes five concerns behind one file

**Verified from the symbol list, bodies mostly unread.** The file contains: the GraphQL transport with throttling, key lookup, generation check and 429 handling (`graphql`, `runtime`, `lastRequest`, `server/hardcover.ts:293`); account state; the listening and reading outbox queues (`queueHardcover*`, `flushProgress`, `flushReaderProgress`); sync and import (`runSync`, `importCatalogBook`, `metadataLink`); and recording-to-edition claiming (`claimHardcoverAudio`, `setHardcoverRecordingEdition`). It exports about 30 functions.

- **Deletion test:** deleting `hardcover.ts` would spread the transport, queue and mapping logic across `hardcover-routes.ts`, `app.ts`, `alignment.ts` and `reader.ts`, so the module earns its place. The problem is that the file is wide, not shallow, and the transport is the one external seam.
- **Seam worth making real:** the GraphQL transport. It is true-external (Hardcover). Production uses `fetch`; browser tests already install a fixture (`tests/hardcover-browser-fixture.ts`), so there are two adapters today. An explicit `HardcoverTransport` port (`request(userId, query, vars)`) would let the throttle, rate-limit and generation-check logic be tested without patching globals. **Hypothesis:** the fixture currently patches at a different level. Confirm before designing the port.
- **Suggested split by locality, not by size:** `hardcover/transport` (rate limit, key, errors), `hardcover/outbox` (durable queues, coalescing, retry), `hardcover/sync` (pull, import, link). Keep the existing exports re-exported from `hardcover.ts` so importers do not change in one step.
- **Risk:** medium to high. The queues carry user data and the sync rules are subtle ("a newer local position must never be overwritten by an older remote response"). Do this after candidate 3, with `tests/hardcover*.test.ts` as the guard. Do not rewrite the queue logic during the move.

### 5. `createApp()` is a 1,240-line composition root that also holds feature logic

**Verified.** `server/app.ts` registers CORS-like origin checks, the legacy-client JSON parser quirk (URL regexes for two routes, `app.ts:177-192`), auth routes, library, progress, settings, acquisitions, discovery, ebooks, media location, and the background tickers (`app.ts:892-904`). Other areas already follow the better pattern (`registerMediaLibrary`, `registerAlignment`, `registerUsers`, hardcover routes).

- **Deepened shape:** finish the pattern. `registerAuth`, `registerLibrary` (books, library, progress, settings) and `registerDiscovery` (abb, prowlarr, ebooks, acquisitions), plus a `startBackgroundWork(app)` that owns the intervals and their shutdown. `createApp()` becomes plugin registration plus request-wide hooks.
- **Why it is lower than 1 to 4:** it is mostly code motion with little new leverage until candidates 1 and 3 land (they remove the biggest pieces of cross-cutting logic from this file).
- **Specific smell to fix inside it:** the legacy-client body-parser quirk names two routes by regex. Move it beside those routes' registrations so the tolerance requirement stays with the route that needs it.

### 6. `src/App.tsx` (2,938 lines) holds several screens and their data loading

**Verified from sizes and function list.** `LibraryApp` alone runs from line 169 to about 1190, followed by `BookCard`, `BookDetail`, `Discover` (~370 lines), `SettingsPage` (~300 lines) and `ImportDialog` in the same file. About 77 `useState/useEffect/useCallback` call sites. Downloads refresh, library refresh, hash routing and notices are all in `LibraryApp`.

- **Deepened shape:** a `useLibrary()` module owning library fetch, downloads refresh and visibility/hash refresh triggers, so screens consume data and do not re-derive it. Move `Discover`, `SettingsPage` and `BookDetail` to their own files with no behaviour change.
- **Related, Hypothesis:** eight direct `fetch(` calls exist outside `src/lib.ts` `api()` (`reading.ts` ×3, `media-download.ts`, `device-fallback.ts`, `Reader.tsx` and two `build.json` checks). Several are intentionally different (blobs, streaming, cache control). Only the three in `reading.ts` look like candidates to route through `api()`, which would give them its 401 handling and `x-sonder-user-id` header. Verify `api()`'s header behaviour before changing it.
- **Risk:** medium, mainly for UI regressions. CLAUDE.md requires real-UI verification, not fixtures, so budget for that.

### 7. Schema is defined twice (`db.ts` DDL and `schema.ts` Drizzle), and `users.ts` bypasses it

**Verified.** CLAUDE.md documents the double definition as a deliberate constraint ("update both files, stay additive"). In addition, `users.ts` (19 prepared statements) and parts of `db.ts` use raw SQL while the rest of the server uses Drizzle (`hardcover.ts` 40 uses, `app.ts` 30). The minified one-line style in `users.ts` makes the deletion and admin code hard to review.

- **Not recommended now.** There is no migration tool and the live DB has real data. Replacing DDL with generated migrations is a larger decision. Recorded for the ADR list below.
- **Cheap, safe step:** a test that compares `PRAGMA table_info` for each table in a fresh DB against the Drizzle table definitions, so drift between the two files fails the build. This also covers candidate 2's discovery of per-user tables.

## Suggested order

1. Candidate 2 (user deletion registry and test). Small, additive, closes a latent data-exposure risk.
2. Candidate 1 (route access policy). Mechanical and high leverage for future routes.
3. Candidate 7's drift test (cheap, and supports 2).
4. Candidate 3 (`saveProgress`), then candidate 4 (Hardcover split) using the same test approach.
5. Candidates 5 and 6 as code-motion passes after the above.

## Not recommended

- **`server/chapters.ts`, `range.ts`, `media-response.ts`:** small modules with narrow interfaces and pure functions. They pass the deletion test and are already testable in-process. Leave them.
- **`server/media-library.ts`:** read in full. It mixes route handlers with the fault and copy rules, but at 163 lines it is cohesive. A deeper `RecordingSources` module would add indirection without a second adapter.

## Terms and decisions to record (not yet written)

Candidates that would need the user's agreement before touching `GLOSSARY.md` or adding ADRs:

- **Glossary:** "Admin-only route" (candidate 1), "Per-user table" (candidate 2), "Outbox" for the durable Hardcover queues (candidate 4). Existing glossary entries use none of these terms.
- **ADR candidates:** (a) additive-only schema with dual definitions, and what would justify moving to migrations (candidate 7); (b) access rules declared at route registration (candidate 1).

## Not verified in this review

Bodies of `server/alignment.ts`, `server/acquisitions.ts`, `server/downloads.ts`, `src/player.tsx`, `src/reading.ts` and `src/components/Reader.tsx` were not read, so no claims are made about them beyond file size. They are the next places to apply the same deletion test, particularly `alignment.ts` (1,266 lines with `processAnchored` and `processAlignments` as long functions) and `Reader.tsx` (1,868 lines).

---

# Update 2026-11-09: status of candidates and new findings

Method: same vocabulary (`codebase-design`), CodeGraph plus targeted greps. Nothing was changed in code. 399 commits landed since the first review, mostly alignment, series and ebook-set work.

## Status of the 2026-11-02 candidates

All seven candidates are still open (**Verified** by grep: no `saveProgress`, no user-table registry, and the admin regex is still at `server/app.ts:295`; it has grown, now covering `/api/works/:id/ebook-set/fetch` and `/api/alignments/*` as well).

- Candidate 1 got worse: the regex list gained entries since the first review, which is the failure mode the review predicted. It should be the first thing done.
- Candidate 4 is larger: `server/hardcover.ts` is 2,610 lines (was 1,988) and now imports series, acquisition, download and ebook-set modules, so it is also a hub for series work, not just the Hardcover transport.
- Candidate 5/6: `server/app.ts` is 1,343 lines and `src/App.tsx` 3,053 lines. Both grew.

## New candidates

### 8. `server/alignment.ts` (1,939 lines) is five modules in one file

**Verified from the function list, bodies partly read.** One file holds: the job store (`readJob`, `store`, `putAlignmentJob`), eligibility and backfill (`alignmentOptions`, `backfillEligibility`, `runAlignmentBackfill`, `autoQueue*`), worker transport and capability probing (`workerRequest`, `workerSupportsAnchorBatch`, retry clocks), the runner (`processAnchored` ~410 lines, `processAlignments` ~390 lines), and HTTP routes (`registerAlignment`). Six server files import it (`app.ts`, `reader.ts`, `ebook-set*.ts`).

- **Deletion test:** deleting it spreads job persistence, worker calls and queueing across all those importers, so it earns its place. The weakness is that the interface is the whole export list (28 exports), including test-only hooks (`setWorkerRetryClockForTests`, `setAnchorBatchClockForTests`, `resetAnchorBatchSupportForTests`, `resetAlignmentRunnerForTests`). Test-only exports are a sign that tests have to reach past the interface.
- **Seam worth making real:** the alignment worker transport (`workerRequest` and the anchor-batch capability memo). It is true-external (the Python worker) and already has two adapters in practice: the real worker and the fixtures in `tests/*-fixture.ts`. A `WorkerClient` module taking its clock as a dependency removes the four test-only hooks.
- **Suggested split by locality:** `alignment-jobs` (store), `alignment-queue` (eligibility, backfill, auto-queue, which is what `reader.ts` and `ebook-set` actually need), `alignment-worker` (transport), `alignment-runner` (the two `process*` loops), with `registerAlignment` last. Re-export from `alignment.ts` first so importers do not change in one step.
- **Risk:** medium. Alignment maps are expensive to regenerate and CTC jobs run for a long time. Move code without editing the `process*` bodies; the existing `tests/alignment-ctc.test.ts` is the guard.

### 9. Import cycles among `alignment`, `reader` and `hardcover`

**Verified.** `alignment.ts` imports `extractBook` from `reader.ts` (line 16), and `reader.ts` imports `autoQueueAlignmentsForWork` from `alignment.ts` (line 1). `reader.ts` also imports `queueHardcoverReadingProgress` from `hardcover.ts`, and `hardcover.ts` imports `listEbookSetMembers` from `ebook-set.ts`, which imports `alignment.ts`. The cycles work only because the imports are used inside functions, not at module load.

- **Problem:** the load order is an unwritten part of each interface. A top-level use of an imported value would fail depending on which file loads first. It also blocks candidate 8, since the split must not harden a cycle.
- **Deepened shape:** `reader.ts` should not call the queue directly. Two options: the reader module exposes `extractBook` from a lower-level `ebook-text` module (no alignment import), or `autoQueueAlignmentsForWork` is passed to reader code as a hook registered at startup. The first is simpler and has no new seam.
- **Tests:** add a check (for example `madge --circular server` or a small import-graph test) so new cycles fail the build. The repo has no linter today, so this would be the first structural check.
- **Risk:** low.

### 10. Four background tickers are started by hand in two places

**Verified.** `server/app.ts:909-930` creates three `setInterval` timers (queue poll, series acquisition, Hardcover) and `server/alignment.ts:1932` creates a fourth for `processAlignments`. Shutdown handling lives with each. This is the `startBackgroundWork` idea from candidate 5, now with a concrete reason: one place should own start, stop and the "tests disable tickers" switch.

- **Risk:** low. Do it together with candidate 5.

## Revised suggested order

1. Candidate 1 (route access policy). The regex keeps growing, and a missed entry exposes an admin route.
2. Candidate 2 (user deletion registry and test), with candidate 7's drift test.
3. Candidate 9 (import cycles) then candidate 8 (split `alignment.ts`).
4. Candidate 3 (`saveProgress`), then candidate 4 (Hardcover split).
5. Candidates 5, 10 and 6 as code motion.

## Still not verified

Bodies of `server/series-*.ts`, `server/ebook-set-consensus*.ts`, `server/acquisitions.ts`, `server/downloads.ts`, `src/player.tsx` and `src/components/Reader.tsx` were not read. Each is large and recent; apply the deletion test to them next.

## Glossary and ADR additions proposed (not written)

- Glossary: "Alignment job", "Worker client" (candidate 8), plus the three terms listed above.
- ADR: no import cycles between server modules (candidate 9).

---

# Update 2026-11-30: status of candidates and new findings

Method: the `improve-codebase-architecture` skill (now installed) with the `codebase-design` vocabulary. Two read-only explorers walked `server/` and `src/` through CodeGraph, starting from the hot spots since 16 Nov (`src/App.tsx`, `components/Reader.tsx`, `server/app.ts`, `alignment*.ts`, `library-works*`, `series-*`, `acquisitions.ts`). Nothing was changed in code. The headline claims (the user-deletion gap, `ALIGNMENT_BOOK_JOBS=1` in production, and the admin regex) were checked again by hand. Numbering continues from 10.

## Status of earlier candidates

| # | Candidate | Status | Evidence |
|---|---|---|---|
| 1 | Admin access as a regex list | **Open, grew** | `server/app.ts:334-337` now also covers mam, zlib, torrents/health, alignments/pool/staging, keep, faults/server-copy. There are 74 more inline `requireAdmin` calls, so access is decided in two places. |
| 2 | User deletion's hand list of tables | **Open, now incomplete** | `server/users.ts:9-35` misses `metadata_match_jobs`, `series_resave`, `torbox_previews` (all have `user_id`, `db.ts:26,244,250`). See 15. |
| 3 | Progress rules in `POST /api/progress` | Open | `server/app.ts:475-538`. |
| 4 | `hardcover.ts` too wide | **Obsolete** | Hardcover was removed (#721); 130 lines of read-only remnant remain. |
| 5 | `createApp()` holds feature logic | Partly done | Many features register their own routes (`app.ts:369-425`). Settings, TorBox import, discover add routes, ebooks and `/api/import` (`:1082-1226`) are still inline. |
| 6 | `App.tsx` holds screens and data | Partly done | Screens moved to `src/pages/`. App still owns the legacy `Book[]` load, every device-holdings read, the server-activity poll, Library prefs, the Keep saver's lifecycle and the "what is shown" rule. 17, 18 and 19 are what would shrink it; a `useLibrary()` hook alone would only move code. |
| 7 | Schema twice, no drift test | Open | No test compares `db.ts` DDL with `schema.ts`. |
| 8 | `alignment.ts` five modules in one | Partly done | Transitions, book job, scheduler and pool moved out. The file is still 2,060 lines, 35 exports, 8 `*ForTests` hooks. Candidate 11 removes most of the rest. |
| 9 | Import cycles | Mostly done | One cycle left: `alignment.ts:20` ↔ `reader.ts:1` (`extractBook` / `autoQueueAlignmentsForWork`). There is still no check that fails on a new cycle. |
| 10 | Tickers started by hand | **Done** | `server/background-runner.ts` (ADR 0010). One unstated order: `backgroundRunner(app)` is get-or-create, so test options apply only because `app.ts:396` runs before `registerAlignment` (`:397`). |

## New candidates: server

### 11. Retire the window runner in `alignment.ts`: Strong
- **Files:** `server/alignment.ts:735-1305` (anchor-batch probe, `workerRequest`, `processAnchored`), `:1460-1660` (chapter-pair loop), `alignment-engine.ts:15`, `alignment-rebuild.ts:22-37`.
- **Problem (Verified):** production sets `ALIGNMENT_BOOK_JOBS=1`. Book-engine jobs return at `alignment.ts:1448` through `runBookJob`, and older-engine jobs are replanned first (`replanRetiredEngineJob`, `:671`). So `processAnchored` and all five `workerRequest` calls never run in production. The flag is off by default, so unit tests and dev do still exercise them, along with four `*ForTests` hooks (`:698-761`). The tests guard code that production does not run.
- **Deepening:** make the whole-book job the only runner and delete the window runner, the flag and its hooks. Short of that, move the window runner into its own module so `alignment.ts` keeps jobs, queue and routes.
- **Wins:** about 770 fewer lines (locality). Tests cover what production runs. Old 8 mostly closes.
- **Dependency:** ports & adapters (the CTC worker is true-external).
- **Risk:** medium. First check for in-flight older-engine jobs and whether any `mode:"chapters"` rebuild must survive.
- **ADR:** completes 0016; 0006 unchanged.

### 12. One transition module for series acquisition jobs: Strong
- **Files:** `server/series-acquisition.ts` (21 writes to `series_acquisition_jobs`), `series-queue.ts:196,208,238,248`, `series-pack-step.ts:146`, `series-removal.ts:388,747`.
- **Problem (Verified):** four modules write job status, some as raw SQL and some through `setJobState`. The `error` column also carries state codes (`SERIES_ACQUISITION_CANCELLED_ERROR`, `"no_permission"`). Alignment jobs (ADR 0012) and acquisitions (`acquisition-status.ts`) already have one writer each; series jobs are the outlier.
- **Deepening:** one module with a named function per transition and a table-driven test of the allowed ones.
- **Wins:** locality, because one place answers "can a failed job start searching again?". Leverage, because retry, front-of-queue and pack paths share one guard.
- **Dependency:** in-process. **Risk:** low to medium. **ADR:** applies 0012's pattern; worth a short ADR of its own.

### 13. Make the release-source seam real (ABB, Prowlarr, MAM): Strong
- **Files:** `server/app.ts:868-942`, `mam-routes.ts:88-92`, `series-audio.ts:701-715`, `series-release-search.ts:235-242`, `series-queue.ts:318-320`, `series-acquisition.ts:938`, `ebooks.ts:173-181`.
- **Problem (Verified):** three adapters exist, but each call site switches on the source and repeats the steps: make the work, attach the pack, replace the active acquisition, pick the title. Magnet lookup and id handling are repeated in the series code.
- **Deepening:** one release-source module with an adapter per source (release by key, magnet or link, display metadata), and one "get this release" path that does make-work, pack and replace once.
- **Wins:** a new source is one adapter. The MAM API-only rule (1.7) lives in one place. The add routes shrink to parsing.
- **Dependency:** ports & adapters. **Risk:** medium; keep the routes tolerant of older request shapes.

### 14. One torrent-backend seam (TorBox, Transmission): Worth exploring
- **Files:** `server/acquisitions.ts:193-287,318-348,413-560,644,685,786`, `acquisition-packs.ts:105-170`, `acquisitions-activity.ts:180`, `series-removal.ts:358`.
- **Problem (Verified):** 18 `backend === …` branches across 5 files. `refreshAcquisition` (177 lines) runs both backends inline. The source id and label logic is copied between `acquisitions.ts` and `acquisition-packs.ts`.
- **Deepening:** one backend module with two adapters (add, poll status and files, cancel, label). `acquisitions.ts` keeps the routing rule (a cache hit goes to TorBox) and the import.
- **Wins:** each backend's polling can be tested against a fake, and the copied label logic goes.
- **Dependency:** ports & adapters. **Risk:** medium (the live download path).

### 15. Removal lists checked against the schema: Strong (cheap)
- **Files:** `server/users.ts:9-35,71,128`, `series-removal.ts:398-438` (`deleteRecordingRows`), `new-book.ts:54-77`, `ebook-set.ts:184-210`, `db.ts` (75 `REFERENCES`, no `ON DELETE CASCADE`).
- **Problem (Verified):** each removal (user, recording, work) lists its dependent tables by hand, and nothing checks the lists. `USER_DATA_TABLES` already misses three tables (see old 2). `onUserDeleted` has no subscribers, and the only test checks one name. **Hypothesis:** a deleted user's pending `metadata_match_jobs` rows keep being processed.
- **Deepening:** each removal owns its list, and a test reads `PRAGMA table_info` / `foreign_key_list` on a fresh DB and fails on any table that references the entity but is not covered.
- **Wins:** a new feature table cannot be forgotten. This closes old 2 and gives old 7's drift test a start.
- **Dependency:** local-substitutable (temp SQLite). **Risk:** low.

### Note: test-only exports
There are 31 `set*Deps` / `*ForTests` exports in 17 server files (8 in `alignment.ts`). Some exports are kept alive only by tests: `autoAcquireSeriesVolumes` (`series-audio.ts:718`) has no server caller, and `cancelInflightSeriesAudioJobs` and `claimInflightSeriesAudioJobsForManualSelect` (`series-acquisition.ts:233-251`) have no caller at all. `check-unused-modules` finds dead files, not dead exports. An export-level check would be the next structural check.

## New candidates: client

### 16. One request module instead of `api()` plus seven hand-written fetches: Strong
- **Files:** `src/lib.ts:79-111` (`api`), `library-works-store.ts:114,282`, `reading.ts:53,339`, `prepared-book.ts:220`, `keep-text-store.ts:59,69`, `keep-runtime.ts:308`.
- **Problem (Verified):** `api()` always parses JSON, so any request that needs a 304, text or a blob goes around it. Each bypass then redoes only part of `api()`'s work:
  - the 401 → `sonder:unauthorized` dispatch is copied four times;
  - only `reading.ts` sends `X-Sonder-User-Id`, the header the server uses to refuse a write for another account (`server/app.ts:330`);
  - no bypass reports to `connection`, so those requests never move the offline line;
  - `library-works-store.ts` checks `owner !== userId()` nine times.
- **Deepening:** one request module owns the account header, 401, connection state, the account-changed check and `ApiError`, and returns JSON, text, a blob or "not modified".
- **Wins:** locality for the auth and offline rules. Leverage, because seven call sites stop re-deriving them. One test with a fake fetch.
- **Dependency:** local-substitutable. **Risk:** low to medium.
- **Keep separate (deliberate):** `media-download.ts:167` (Range chunks with a watchdog), `device-fallback.ts:42` (Range probe, injected fetcher), `lib.ts:585` (service worker HEAD, a Firefox quirk), `shell.tsx:83` (the health ping that drives the offline line), `app-update.ts:24`, `components/DeviceReset.tsx:18` (`build.json` is not under `/api`).

### 17. One device-holdings module: Strong
- **Files:**
  - `src/App.tsx:408-420` (`refreshDownloads`, passed on as `downloads`/`downloadParts`/`records` to four pages);
  - `keep-runtime.ts:101-117,409-436,503-530,581-605` (`useKeptNeeds`, `readDeviceBook`, `useDeviceBook`);
  - `pages/book-model.ts:216-300` (`deviceHold`, `keepState`), `keep-device.ts`, `device-saves.ts`.
- **Problem (Verified):** the same Dexie tables are read three ways with different validity rules. App and the saver count a file only once `getDownloadedBlob` confirms its bytes; `readDeviceBook` counts every row. `useKeptNeeds` mixes App's prop with its own read, and the snapshots refresh at different moments. **Hypothesis:** while the bytes behind a row are missing, screens disagree about a book's state and size.
- **Deepening:** one module owns the read, the validity rule and the change events, and answers per work. Pages ask it instead of taking props and re-deriving.
- **Wins:** one validity rule, about five props gone from four pages, App about 60 lines shorter, a test against fake-indexeddb.
- **Dependency:** local-substitutable. **Risk:** medium (the Keep tests guard it). **ADR:** inside 0018/0021.

### 18. One "playable recording of this work" join: Strong
- **Files:** `src/App.tsx:247,442-452`, `lib.ts:409-434` (`loadBooks`, `GET /api/books`), `library-works-store.ts` (`GET /api/library`). The hand joins are in:
  - `library-page.tsx:402`, `series-page.tsx:278`, `now-playing.tsx:97`, `reader-pages.tsx:167`, `audiobook-page.tsx:167`;
  - `book-page.tsx:146`, `activity-device.tsx:167`, `activity-now.ts:371`, `device-saves.ts:299`, `device-part.ts:89`;
  - `components/Reader.tsx:697`, `reader-map.ts:31`, `player.tsx:156`.
- **Problem (Verified):** pages hold a `LibraryWork` but play a `Book` (one per recording), and each finds it with its own `books.find`. The fallbacks differ: by recording only; with `tracks.length > 0`; then by `workId`; or by `bookId` then `workId`. Both models reload on every `sonder:library-changed` (dispatched from 19 sites), and `Book[]` is passed through about 12 props.
- **Deepening:** one module answers the join with one fallback rule. Longer term, the player reads from the work model and the client stops loading `GET /api/books`.
- **Wins:** locality for the fallback rule, `books` gone from most props, a unit test of the join.
- **Dependency:** in-process. **Risk:** medium, because some fallbacks may encode real cases, so read them before unifying. **ADR:** in line with 0002/0011.

### 19. Routes answer "what is shown", not App: Strong
- **Files:** `src/App.tsx:228-237` (`shownPage`), `:258-283` (`pageRoute`, sheet flags), the render chain about `:834-1000`, `routes.ts:235-252` (`placeOf`), `:298-300` (`coversPage`), `navigation.ts:488` (`coveredPage`).
- **Problem (Verified):** App keeps its own list of covering pages (get, get-magnet, discover-get, listen, read), which differs from `routes.coversPage` (that list also has series-add, series-book and gallery-sheet). `shownPage` is a second, sticky `placeOf`. The page choice is a nested ternary that only browser tests reach.
- **Deepening:** routes/navigation return one pure answer: the page in place, the sheets over it, the highlighted place and the offline-line flag. App renders that answer.
- **Wins:** one rule per question, unit-tested in `routes.test.ts`, App about 100 lines shorter.
- **Dependency:** in-process. **Risk:** low to medium. **ADR:** fits 0020.

### 20. One readiness rule for a reading sync map: Worth exploring
- **Files:** `src/status-lines.ts:176-185` (`readsAsReady`), `:436-439` (`finishedLine`), `activity-now.ts:225`, `keep.ts:179` (`mapReady`), `reading-types.ts:174` (`alignmentMapUsable`), `pages/reading-sync-model.ts:254,416`.
- **Problem (Verified):** there are five rules. `finishedLine` reapplies the 95% coverage rule without the outcome check, so `activity-now.ts` has to guard `unsynced` first, and `mapReady` and `alignmentMapUsable` are looser still. A behaviour rule lives in the wording module.
- **Deepening:** one module for a map's state (ready, partly ready, unusable, and why), which wording and Keep both read.
- **Wins:** edge cases are fixed once, and `status-lines.ts` goes back to wording only. Some differences may be deliberate ("usable to read with" against "reads as ready"); if so, name both in `GLOSSARY.md`.
- **Dependency:** in-process. **Risk:** low.

### 21. The following module brackets its own operations: Worth exploring
- **Files:** `src/components/Reader.tsx:440-441,505-530,543-549,633-637,790-791` (52 `following.` calls), `reader-following.ts:131-564`.
- **Problem (Verified):** Reader must call the module in a fixed order. `navigate()`, `beginNavigation()`, the view call and `.finally(ended)` are written out four times; `beginOwnDisplay()` wraps every relayout; jumps are bracketed by `beginExplicitJump` and `endExplicitJump`. Ordering that ADR 0014 put in one module is partly back in the React file. **Hypothesis:** `prepared-view`'s own epoch counter and the time windows sized for epub.js (gone since #806) now overlap as two ways of discarding stale reports.
- **Deepening:** the module takes the view operation ("navigate to X by running this") and brackets it itself; Reader passes intents.
- **Wins:** the remaining ordering rules come under `reader-following.test.ts`, and fewer races can only be caught in the browser.
- **Dependency:** in-process (fake clock already injected). **Risk:** medium. **ADR:** completes 0014; re-measuring the windows stays a separate change.

## Checked and left alone
- `src/prepared-view.ts`: deep (about 15 methods and 9 events in front of 1,196 lines). Its gap is no unit test, because column layout needs a browser.
- `src/keep-saver.ts`: deep, with injected `SaverDeps` (two adapters, a real seam) and tests.
- `src/status-lines.ts`: a deliberate home for wording; only the readiness rule (20) is misplaced.

## Suggested order
1. **15** (removal lists and schema test): small, closes a real gap and old 2.
2. **11** (retire the window runner): the largest locality gain, and tests stop guarding dead code.
3. **16** (one request module): closes the account-header and offline-line gaps on the client.
4. **12** (series job transitions), then **19** and **18** (shrink App by moving rules out, not code).
5. **1**, **3** and the rest of **5** in one pass over `createApp`; **13**, **14**, **17**, **20**, **21** after.

## Glossary and ADR additions proposed (not written)
- Glossary: "Device holdings" (17), "Release source" (13), "Torrent backend" (14), and, if 20's differences are deliberate, separate terms for a map that is usable and one that reads as ready.
- ADR: one writer for series acquisition job status (12). Also: the window runner is retired and the whole-book job is the only runner (11), if the owner agrees.
