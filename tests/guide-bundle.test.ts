/**
 * The Guide kept on this device (#937): `GET /api/ebooks/:id/guide/bundle` (its shape, its ETag, a rebuild), and the
 * device's answers from the bundle and the book's sentences (src/guide-local.ts) against the server's own for the same
 * reader state: the Guide's list and entry, and the Lookup card with its earlier mentions, never past the cutoff.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-guide-bundle-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
delete process.env.MEDIA_VOLUME_ID;

const { createApp } = await import("../server/app.ts");
const { sqlite, db } = await import("../server/db.ts");
const s = await import("../server/schema.ts");
const { preparedFixture } = await import("./prepared-text-fixture.ts");
const { guideBook } = await import("../server/guide-state.ts");
const { lookupKey } = await import("../server/guide-lookup.ts");
const { extractBook } = await import("../server/reader.ts");
const local = await import("../src/guide-local.ts");
const { guideBundleTag } = await import("../src/guide-types.ts");
import type { GuideBundle, GuideState } from "../src/guide-types.ts";

const app = await createApp({ background: { manual: true } });
after(async () => {
  await app.close();
  sqlite.close();
});
const admin = (await app.inject({ method: "POST", url: "/api/auth/login", headers: { "x-forwarded-for": "203.0.113.71" }, payload: { password: "admin-password" } })).cookies[0].value;
const call = (method: "GET" | "PUT" | "POST", url: string, payload?: object, headers: Record<string, string> = {}) =>
  app.inject({ method, url, cookies: { sonder_session: admin }, headers, ...(payload ? { payload } : {}) });

async function importBook(workId: string, epub: Buffer) {
  db.insert(s.works).values({ id: workId, title: workId, author: "Test", description: "", genre: "", year: 2026 }).run();
  const boundary = "sonder-bundle";
  const response = await app.inject({
    method: "POST", url: `/api/ebooks/import?workId=${workId}`, cookies: { sonder_session: admin },
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${workId}.epub"\r\nContent-Type: application/epub+zip\r\n\r\n`),
      epub,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json().id as string;
}

// Katia is introduced in One and called Kat there, revealed as Hekla only in Three; Mordecai first appears in Three.
const edition = await importBook("bundle-book", await preparedFixture({
  chapters: {
    "one.xhtml": "<h1>Chapter 1</h1><p>Only then did I see the name over her head said Katia. Donut called her Kat. The road ran on past the fields.</p>",
    "two.xhtml": "<h1>Chapter 2</h1><p>Katia leaped forward. Donut cried out loud. Katia's arm hit the ground with a clang.</p>",
    "three.xhtml": "<h1>Chapter 3</h1><p>Katia wore the face of Hekla now. Mordecai waited by the door. Donut slept.</p>",
  },
}));
const index = await guideBook(edition);
const book = local.localBook((await extractBook(edition)).sections);
const ordinalOf = (start: string) => {
  const ordinal = index.sentences.findIndex((item) => item.text.trim().startsWith(start));
  assert.ok(ordinal >= 0, start);
  return { ...index.sentences[ordinal]!, ordinal };
};
const section = (number: number) => index.sections.find((item) => item.title === `Chapter ${number}`)!;
const endOf = (number: number) => section(number).endOrdinal;
const S = {
  intro: ordinalOf("Only then"), kat: ordinalOf("Donut called"), road: ordinalOf("The road"),
  leaped: ordinalOf("Katia leaped"), cried: ordinalOf("Donut cried"), arm: ordinalOf("Katia's arm"),
  hekla: ordinalOf("Katia wore"), mordecai: ordinalOf("Mordecai"), slept: ordinalOf("Donut slept"),
};
const at = (sentence: { text: string }, word: string) => {
  const start = sentence.text.indexOf(word);
  assert.ok(start >= 0, word);
  return { charStart: start, charEnd: start + word.length };
};

let builds = 0;
function writeBuild(status: "ready" | "preparing", completedEnd: number, active = true) {
  const buildId = `gb_bundle_${++builds}`;
  if (active) sqlite.prepare("UPDATE guide_jobs SET is_active=0 WHERE ebook_edition_id=?").run(edition);
  sqlite
    .prepare("INSERT INTO guide_jobs(build_id,ebook_edition_id,is_active,status,total_chunks,completed_chunks,completed_end_ordinal,prompt_version,created_at,updated_at) VALUES(?,?,?,?,3,3,?,'B3',1,?)")
    .run(buildId, edition, active ? 1 : 0, status, completedEnd, builds);
  const id = (name: string) => `${name}_${buildId}`;
  const entry = (name: string, canonical: string, first: { id: string; ordinal: number; sectionIndex: number }) =>
    sqlite.prepare("INSERT INTO guide_entries(id,build_id,ebook_edition_id,canonical_name,kind,first_ordinal,first_sentence_id,first_section) VALUES(?,?,?,?,'person',?,?,?)")
      .run(id(name), buildId, edition, canonical, first.ordinal, first.id, first.sectionIndex);
  const alias = (name: string, surface: string, first: number) =>
    sqlite.prepare("INSERT INTO guide_aliases(entry_id,build_id,surface,normalized_surface,first_ordinal,is_global_match,source) VALUES(?,?,?,?,?,1,'model')")
      .run(id(name), buildId, surface, lookupKey(surface), first);
  const snapshot = (name: string, chapter: number, core: string, recent: string, confuse: string[] = []) =>
    sqlite.prepare("INSERT INTO guide_snapshots(entry_id,build_id,chunk_index,start_ordinal,end_ordinal,end_sentence_id,section_index,core_identity,recent_context,dont_confuse_with_json,salience_score) VALUES(?,?,?,?,?,?,?,?,?,?,1.25)")
      .run(id(name), buildId, chapter - 1, section(chapter).startOrdinal, endOf(chapter), index.sentences[endOf(chapter)]!.id, section(chapter).index, core, recent, JSON.stringify(confuse));
  const mention = (name: string, sentence: (typeof S)[keyof typeof S], word: string, first: boolean, since: number | null) => {
    const span = at(sentence, word);
    sqlite.prepare("INSERT INTO guide_mentions(entry_id,build_id,sentence_id,ordinal,section_index,char_start,char_end,surface,is_first_in_section,sections_since_prior,salience_score) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(id(name), buildId, sentence.id, sentence.ordinal, sentence.sectionIndex, span.charStart, span.charEnd, word, first ? 1 : 0, since, since === null ? 2 : 1);
  };
  entry("katia", "Katia", S.intro);
  entry("mordecai", "Mordecai", S.mordecai);
  alias("katia", "Kat", S.kat.ordinal);
  alias("katia", "Hekla", S.hekla.ordinal);
  snapshot("katia", 1, "Katia is a companion of the narrator.", "Her name is seen over her head.");
  // The entries name each other (#955): Katia's words name Mordecai a chapter before the book introduces him.
  snapshot("katia", 2, "Katia is a companion who fights beside the narrator.", "She blocks a blow and loses part of her arm, long before Mordecai.", ["Donut"]);
  snapshot("katia", 3, "Katia is a shapeshifter.", "She disguises herself as Hekla while Mordecai waits.");
  snapshot("mordecai", 3, "Mordecai is a game guide.", "He waits by the door for Katia, whom Donut calls Kat.");
  mention("katia", S.intro, "Katia", true, null);
  mention("katia", S.kat, "Kat", false, 0);
  mention("katia", S.leaped, "Katia", true, 1);
  mention("katia", S.arm, "Katia", false, 0);
  mention("katia", S.hekla, "Katia", true, 1);
  mention("mordecai", S.mordecai, "Mordecai", true, null);
  return buildId;
}

const readTo = (ordinal: number) => sqlite.prepare(
  "INSERT INTO user_reader_checkpoints(user_id,edition_id,data) VALUES(1,?,?) ON CONFLICT(user_id,edition_id) DO UPDATE SET data=excluded.data",
).run(edition, JSON.stringify({ locator: { paragraphId: index.sentences[ordinal]!.id, section: index.sentences[ordinal]!.sectionIndex, progression: 0 }, revision: 1 }));
const json = async (method: "GET" | "PUT" | "POST", url: string, payload?: object) => {
  const response = await call(method, url, payload);
  assert.equal(response.statusCode, 200, `${url}: ${response.body}`);
  return response.json();
};
const base = `/api/ebooks/${edition}/guide`;
const getBundle = async () => (await json("GET", `${base}/bundle`)) as GuideBundle;

test("the bundle: 404 before a committed chunk, then the active build whole, with an ETag that a rebuild changes", async () => {
  assert.equal((await call("GET", `${base}/bundle`)).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: `${base}/bundle` })).statusCode, 401);
  writeBuild("preparing", -1);
  assert.equal((await call("GET", `${base}/bundle`)).statusCode, 404, "an active build without a committed chunk has no bundle");
  const first = writeBuild("ready", endOf(3));
  const response = await call("GET", `${base}/bundle`);
  assert.equal(response.statusCode, 200);
  const bundle = response.json() as GuideBundle;
  assert.equal(bundle.buildId, first);
  assert.equal(bundle.editionId, edition);
  assert.equal(bundle.status, "ready");
  assert.equal(bundle.completedEndOrdinal, endOf(3));
  assert.equal(bundle.sentenceCount, index.sentences.length);
  assert.deepEqual(bundle.sections.map(({ body: _, ...section }) => section), index.sections);
  assert.deepEqual(bundle.entries.map((entry) => entry.canonicalName), ["Katia", "Mordecai"]);
  assert.deepEqual(bundle.aliases.map((alias) => [alias.surface, alias.normalizedSurface, alias.isGlobalMatch]), [["Kat", "kat", true], ["Hekla", "hekla", true]]);
  assert.equal(bundle.snapshots.length, 4);
  assert.deepEqual(bundle.snapshots[1]!.dontConfuseWith, ["Donut"]);
  assert.equal(bundle.snapshots[0]!.salienceScore, 1.25);
  assert.equal(bundle.mentions.length, 6);
  assert.deepEqual(bundle.mentions[0], {
    entryId: `katia_${first}`, sentenceId: S.intro.id, ordinal: S.intro.ordinal, sectionIndex: S.intro.sectionIndex, ...at(S.intro, "Katia"),
    surface: "Katia", isFirstInSection: true, sectionsSincePrior: null, salienceScore: 2,
  });
  // The ETag: asked again with it, nothing is sent.
  const tag = response.headers.etag as string;
  assert.equal(tag, guideBundleTag(bundle));
  const again = await call("GET", `${base}/bundle`, undefined, { "if-none-match": tag });
  assert.equal(again.statusCode, 304);
  assert.equal(again.body, "");
  // A Prepare again that is not ready yet changes nothing a reader sees.
  writeBuild("preparing", endOf(1), false);
  assert.equal((await call("GET", `${base}/bundle`, undefined, { "if-none-match": tag })).statusCode, 304);
  // A new chunk committed, or a later write, is a new bundle.
  sqlite.prepare("UPDATE guide_jobs SET updated_at=updated_at+100 WHERE build_id=?").run(first);
  const touched = await call("GET", `${base}/bundle`, undefined, { "if-none-match": tag });
  assert.equal(touched.statusCode, 200);
  assert.notEqual(touched.headers.etag, tag);
  // The rebuild ready and active: the new build's rows.
  const second = writeBuild("ready", endOf(3));
  const rebuilt = await call("GET", `${base}/bundle`, undefined, { "if-none-match": touched.headers.etag as string });
  assert.equal(rebuilt.statusCode, 200);
  assert.equal((rebuilt.json() as GuideBundle).buildId, second);
  assert.ok((rebuilt.json() as GuideBundle).entries.every((entry) => entry.id.endsWith(second)));
});

/** The reader has read to `current` and chose `mode` with the cutoff `cutoff`: the server's state. */
const choose = async (mode: "spoiler_free" | "complete", cutoff: number, current: number): Promise<GuideState> => {
  readTo(current);
  return json("PUT", `${base}/state`, { mode, cutoffOrdinal: cutoff });
};
const withoutBuild = <T extends { build?: unknown }>(value: T) => ({ ...value, build: undefined });

test("the device's list and entry are the server's at every cutoff, mode and filter", async () => {
  const seen = { listed: 0, empty: 0, details: 0, missing: 0, linked: 0, unlinked: 0 };
  for (const status of ["ready", "preparing"] as const) {
    writeBuild(status, status === "ready" ? endOf(3) : endOf(1));
    const bundle = await getBundle();
    for (const [mode, cutoff, current] of [
      ["spoiler_free", endOf(1), endOf(3)], ["spoiler_free", S.kat.ordinal - 1, endOf(3)], ["spoiler_free", endOf(2), endOf(3)],
      ["spoiler_free", endOf(3), S.arm.ordinal], ["spoiler_free", endOf(3), endOf(3)], ["complete", endOf(1), endOf(2)],
    ] as const) {
      const state = await choose(mode, cutoff, current);
      const label = `${status} ${mode} cutoff ${cutoff} at ${current}`;
      for (const query of ["", "?q=hekla", "?q=kat", "?kind=person", "?inSection=1", `?inSection=1&sectionIndex=${section(3).index}`, `?mode=spoiler_free&cutoffOrdinal=${endOf(1)}`]) {
        const params = new URLSearchParams(query.slice(1));
        const server = await json("GET", `${base}${query}`);
        const mine = local.queryLocalGuideList(bundle, state, {
          q: params.get("q") ?? undefined, kind: params.get("kind") ?? undefined, inSection: params.get("inSection") === "1",
          sectionIndex: params.has("sectionIndex") ? Number(params.get("sectionIndex")) : undefined,
          mode: (params.get("mode") as "spoiler_free" | null) ?? undefined, cutoffOrdinal: params.has("cutoffOrdinal") ? Number(params.get("cutoffOrdinal")) : undefined,
        }, book);
        assert.deepEqual(withoutBuild(mine), withoutBuild(server), `${label} ${query}`);
        if (server.entries.length) seen.listed++;
        else seen.empty++;
      }
      for (const entry of bundle.entries) {
        const response = await call("GET", `${base}/entries/${entry.id}?mode=${state.mode}&cutoffOrdinal=${state.cutoffOrdinal}`);
        const mine = local.queryLocalGuideEntry(bundle, state, entry.id, book, { mode: state.mode, cutoffOrdinal: state.cutoffOrdinal });
        if (response.statusCode === 404) {
          assert.equal(mine, null, `${label} ${entry.canonicalName}`);
          seen.missing++;
        } else {
          const detail = response.json();
          assert.deepEqual(mine, detail, `${label} ${entry.canonicalName}`);
          seen.details++;
          // The entries its words name (#955): only those the cutoff shows, by the names it has revealed, never itself.
          const visible = new Set((await json("GET", `${base}?mode=${state.mode}&cutoffOrdinal=${state.cutoffOrdinal}`)).entries.map((item: { id: string }) => item.id));
          for (const linked of detail.linkedEntities as { id: string; surfaces: string[] }[]) {
            assert.ok(visible.has(linked.id) && linked.id !== entry.id, `${label} ${entry.canonicalName} links ${linked.id}`);
          }
          if (detail.linkedEntities.length) seen.linked++;
          else seen.unlinked++;
        }
      }
    }
  }
  // Both sides of every rule were compared: lists with entries and without, entries shown and not yet, with links and without.
  assert.ok(seen.listed && seen.empty && seen.details && seen.missing && seen.linked && seen.unlinked, JSON.stringify(seen));

  // The whole book read: each entry links the other, Katia by the names the book has given her and never by her own.
  writeBuild("ready", endOf(3));
  const bundle = await getBundle();
  const state = await choose("spoiler_free", endOf(3), endOf(3));
  const detailOf = (name: string, cutoffOrdinal: number) => local.queryLocalGuideEntry(bundle, state, bundle.entries.find((entry) => entry.canonicalName === name)!.id, book, { mode: "spoiler_free", cutoffOrdinal });
  const katia = bundle.entries.find((entry) => entry.canonicalName === "Katia")!.id, mordecai = bundle.entries.find((entry) => entry.canonicalName === "Mordecai")!.id;
  assert.deepEqual(detailOf("Katia", endOf(3))!.linkedEntities, [{ id: mordecai, canonicalName: "Mordecai", surfaces: ["Mordecai"] }]);
  assert.deepEqual(detailOf("Mordecai", endOf(3))!.linkedEntities, [{ id: katia, canonicalName: "Katia", surfaces: ["Katia", "Kat"] }]);
  // A chapter earlier her words already hold his name, and the book has not introduced him: no link.
  assert.deepEqual(detailOf("Katia", endOf(2))!.linkedEntities, []);
});

test("the device's Lookup card is the server's, with earlier mentions never past the cutoff or the place", async () => {
  const kinds = { entry: 0, fallback: 0, mentions: 0, linked: 0 };
  for (const status of ["ready", "preparing"] as const) {
    writeBuild(status, status === "ready" ? endOf(3) : endOf(1));
    const bundle = await getBundle();
    const lookups = [
      { surface: "Katia", sentenceId: S.arm.id, ordinal: S.arm.ordinal, ...at(S.arm, "Katia") },
      { surface: "Katia's", sentenceId: S.arm.id, ordinal: S.arm.ordinal, charStart: 0, charEnd: 7 },
      { surface: "Kat", sentenceId: S.kat.id, ordinal: S.kat.ordinal, ...at(S.kat, "Kat") },
      { surface: "kat" },
      { surface: "Hekla", sentenceId: S.hekla.id, ordinal: S.hekla.ordinal, ...at(S.hekla, "Hekla") },
      { surface: "Mordecai", sentenceId: S.mordecai.id, ordinal: S.mordecai.ordinal },
      { surface: "Donut", sentenceId: S.cried.id, ordinal: S.cried.ordinal, ...at(S.cried, "Donut") },
      { surface: "Donut", sentenceId: S.slept.id, ordinal: S.slept.ordinal },
      { surface: "fields" },
    ];
    for (const [mode, cutoff, current] of [
      ["spoiler_free", endOf(1), endOf(3)], ["spoiler_free", endOf(2), endOf(3)], ["spoiler_free", endOf(3), endOf(3)], ["complete", endOf(1), endOf(3)],
    ] as const) {
      const state = await choose(mode, cutoff, current);
      for (const request of lookups) {
        for (const narrow of [{}, { mode: "spoiler_free" as const }, { cutoffOrdinal: S.kat.ordinal }]) {
          const body = { ...request, ...narrow };
          const server = await json("POST", `${base}/lookup`, body);
          assert.deepEqual(local.queryLocalLookup(bundle, state, body, book), server, `${status} ${mode} ${cutoff}: ${JSON.stringify(body)}`);
          kinds[server.kind as "entry" | "fallback"]++;
          if (server.kind === "fallback" && server.earlierMentions.length) kinds.mentions++;
          if (server.kind === "entry" && server.entry.linkedEntities.length) {
            kinds.linked++;
            // A link followed in the card asks for that entry by its id, at the card's cutoff: the device answers as the server.
            const [linked] = server.entry.linkedEntities as { id: string; canonicalName: string }[];
            const drilled = { surface: linked!.canonicalName, entryId: linked!.id, sentenceId: body.sentenceId, ordinal: body.ordinal, mode: server.state.mode, cutoffOrdinal: server.state.cutoffOrdinal };
            const there = await json("POST", `${base}/lookup`, drilled);
            assert.deepEqual(local.queryLocalLookup(bundle, state, drilled, book), there, `${status} ${mode} ${cutoff}: ${JSON.stringify(drilled)}`);
            assert.equal(there.kind === "entry" && there.entry.id, linked!.id);
          }
          if (server.state.mode === "spoiler_free") {
            const limit = server.state.cutoffOrdinal as number;
            for (const passage of server.kind === "fallback" ? server.earlierMentions : []) {
              assert.ok(passage.ordinal <= limit, "an earlier mention at or before the cutoff");
              if (typeof body.ordinal === "number") assert.ok(passage.ordinal < body.ordinal, "an earlier mention before the place");
            }
          }
        }
      }
    }
  }
  assert.ok(kinds.entry && kinds.fallback && kinds.mentions && kinds.linked, JSON.stringify(kinds));
  // Without a kept Guide the device still answers the earlier mentions from the book, before the place.
  const state = await choose("spoiler_free", endOf(3), endOf(3));
  const answer = local.queryLocalLookup(null, state, { surface: "Donut", sentenceId: S.slept.id, ordinal: S.slept.ordinal }, book);
  assert.equal(answer.kind, "fallback");
  assert.deepEqual(answer.kind === "fallback" && answer.earlierMentions.map((passage) => passage.sentenceId), [S.cried.id, S.kat.id]);
});

test("a cutoff change without a connection follows the server's rules", async () => {
  writeBuild("ready", endOf(3));
  const bundle = await getBundle();
  for (const [action, cutoff, current] of [
    ["step_back", endOf(2), endOf(3)], ["step_forward", endOf(1), endOf(3)], ["step_forward", endOf(1), S.arm.ordinal],
    ["update_to_position", endOf(1), S.hekla.ordinal], ["step_back", S.intro.ordinal, endOf(3)],
  ] as const) {
    const before = await choose("spoiler_free", cutoff, current);
    const server: GuideState = await json("PUT", `${base}/state`, { action });
    const next = local.localStatePatch(bundle, { mode: "spoiler_free", cutoffOrdinal: before.cutoffOrdinal }, before.currentOrdinal, { action });
    assert.equal(next.pending, true);
    assert.deepEqual(local.localStateFor(bundle, next, before.currentOrdinal, book), server, `${action} from ${cutoff} at ${current}`);
  }
  // Complete mode, and back: the cutoff is never above the position in spoiler-free mode.
  const complete = local.localStatePatch(bundle, { mode: "spoiler_free", cutoffOrdinal: endOf(1) }, endOf(2), { mode: "complete", cutoffOrdinal: endOf(3) });
  assert.deepEqual([complete.mode, complete.cutoffOrdinal], ["complete", endOf(3)]);
  const back = local.localStatePatch(bundle, complete, endOf(2), { mode: "spoiler_free" });
  assert.deepEqual([back.mode, back.cutoffOrdinal], ["spoiler_free", endOf(2)]);
  // Without the server the position is its last known one, or the device's place when that is later; a narrated
  // sentence only lowers it; with neither, the end of the first section.
  assert.equal(local.localReadingOrdinal(bundle, S.arm.ordinal), S.arm.ordinal);
  assert.equal(local.localReadingOrdinal(bundle, null), Math.max(0, bundle.sections.find((item) => item.index === 0)!.endOrdinal));
  assert.equal(local.offlinePosition(bundle, endOf(2), S.intro.ordinal), endOf(2));
  assert.equal(local.offlinePosition(bundle, endOf(1), S.hekla.ordinal), S.hekla.ordinal);
  assert.equal(local.offlinePosition(bundle, endOf(2), S.intro.ordinal, S.kat.ordinal), S.kat.ordinal);
  assert.equal(local.offlinePosition(bundle, null, null, S.arm.ordinal), S.arm.ordinal);
  assert.equal(local.offlinePosition(bundle, null, null), local.localReadingOrdinal(bundle, null));
});

test("the reader's Term highlights choice is saved per user and survives an older client's save", async () => {
  const save = async (body: object) => json("PUT", "/api/appearance", body);
  assert.equal((await json("GET", "/api/appearance")).reader.termHighlights, "smart");
  for (const choice of ["off", "all", "smart"]) {
    await save({ reader: { termHighlights: choice } });
    assert.equal((await json("GET", "/api/appearance")).reader.termHighlights, choice);
  }
  await save({ reader: { termHighlights: "off" } });
  await save({ reader: { size: 21 } });
  const stored = await json("GET", "/api/appearance");
  assert.equal(stored.reader.termHighlights, "off");
  assert.equal(stored.reader.size, 21);
});
