/**
 * The Lookup card's answer and the reader's knowledge cutoff (#936, ADR 0007), through the real routes: an EPUB
 * imported with `POST /api/ebooks/import`, a Guide build written straight into the database (what the preparation of
 * #934 commits), and `POST /api/ebooks/:id/guide/lookup` and `GET`/`PUT …/guide/state` as a reader calls them.
 * The rule under test is spoiler safety: in spoiler-free mode nothing after the cutoff is ever in an answer.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-guide-lookup-");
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
const { lookupKey, phrasePattern } = await import("../server/guide-lookup.ts");
const model = await import("../src/lookup-card-model.ts");
const { wordAround } = await import("../src/prepared-words.ts");

const app = await createApp({ background: { manual: true } });
after(async () => {
  await app.close();
  sqlite.close();
});
const login = async (ip: string, payload: Record<string, string>) =>
  (await app.inject({ method: "POST", url: "/api/auth/login", headers: { "x-forwarded-for": ip }, payload })).cookies[0].value;
const admin = await login("203.0.113.70", { password: "admin-password" });

async function importBook(workId: string, epub: Buffer) {
  db.insert(s.works).values({ id: workId, title: workId, author: "Test", description: "", genre: "", year: 2026 }).run();
  const boundary = "sonder-lookup";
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

// Three chapters. Katia is introduced in One, is called Kat there, and is revealed as Hekla only in Three; Mordecai
// first appears in Three. A cutoff at the end of Two must give away neither.
const edition = await importBook("lookup-book", await preparedFixture({
  chapters: {
    "one.xhtml": "<h1>Chapter 1</h1><p>Only then did I see the name over her head said Katia. Donut called her Kat. The road ran on past the fields.</p>",
    "two.xhtml": "<h1>Chapter 2</h1><p>Katia leaped forward. Donut cried out loud. Katia's arm hit the ground with a clang.</p>",
    "three.xhtml": "<h1>Chapter 3</h1><p>Katia wore the face of Hekla now. Mordecai waited by the door. Donut slept.</p>",
  },
}));
const index = await guideBook(edition);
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

// The Guide: one active build, ready, with a snapshot of Katia at the end of each chapter and Mordecai in Three.
let builds = 0;
function writeBuild(status: "ready" | "preparing", completedEnd: number) {
  const buildId = `gb_test_${++builds}`;
  sqlite.prepare("UPDATE guide_jobs SET is_active=0 WHERE ebook_edition_id=?").run(edition);
  sqlite
    .prepare("INSERT INTO guide_jobs(build_id,ebook_edition_id,is_active,status,total_chunks,completed_chunks,completed_end_ordinal,prompt_version,created_at,updated_at) VALUES(?,?,1,?,3,3,?,'B3',1,1)")
    .run(buildId, edition, status, completedEnd);
  const entry = (id: string, name: string, kind: string, first: { id: string; ordinal: number; sectionIndex: number }) =>
    sqlite.prepare("INSERT INTO guide_entries(id,build_id,ebook_edition_id,canonical_name,kind,first_ordinal,first_sentence_id,first_section) VALUES(?,?,?,?,?,?,?,?)")
      .run(`${id}_${buildId}`, buildId, edition, name, kind, first.ordinal, first.id, first.sectionIndex);
  const alias = (id: string, surface: string, first: number, global = 1) =>
    sqlite.prepare("INSERT INTO guide_aliases(entry_id,build_id,surface,normalized_surface,first_ordinal,is_global_match,source) VALUES(?,?,?,?,?,?,'model')")
      .run(`${id}_${buildId}`, buildId, surface, lookupKey(surface), first, global);
  const snapshot = (id: string, chapter: number, core: string, recent: string, confuse: string[] = []) =>
    sqlite.prepare("INSERT INTO guide_snapshots(entry_id,build_id,chunk_index,start_ordinal,end_ordinal,end_sentence_id,section_index,core_identity,recent_context,dont_confuse_with_json) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(`${id}_${buildId}`, buildId, chapter - 1, section(chapter).startOrdinal, endOf(chapter), index.sentences[endOf(chapter)]!.id, section(chapter).index, core, recent, JSON.stringify(confuse));
  const mention = (id: string, sentence: (typeof S)[keyof typeof S], word: string) => {
    const span = at(sentence, word);
    sqlite.prepare("INSERT INTO guide_mentions(entry_id,build_id,sentence_id,ordinal,section_index,char_start,char_end,surface,is_first_in_section) VALUES(?,?,?,?,?,?,?,?,0)")
      .run(`${id}_${buildId}`, buildId, sentence.id, sentence.ordinal, sentence.sectionIndex, span.charStart, span.charEnd, word);
  };
  entry("katia", "Katia", "person", S.intro);
  entry("mordecai", "Mordecai", "person", S.mordecai);
  alias("katia", "Kat", S.kat.ordinal);
  alias("katia", "Hekla", S.hekla.ordinal);
  snapshot("katia", 1, "Katia is a companion of the narrator.", "Her name is seen over her head.");
  snapshot("katia", 2, "Katia is a companion who fights beside the narrator.", "She blocks a blow and loses part of her arm.", ["Donut"]);
  snapshot("katia", 3, "Katia is a shapeshifter.", "She disguises herself as Hekla.");
  snapshot("mordecai", 3, "Mordecai is a game guide.", "He waits by the door.");
  mention("katia", S.intro, "Katia");
  mention("katia", S.kat, "Kat");
  mention("katia", S.leaped, "Katia");
  mention("katia", S.arm, "Katia");
  mention("katia", S.hekla, "Katia");
  mention("mordecai", S.mordecai, "Mordecai");
  return buildId;
}
writeBuild("ready", endOf(3));

/** The reader's saved place (the reader checkpoint), the ceiling of spoiler-free mode. */
const readTo = (ordinal: number) => sqlite.prepare(
  "INSERT INTO user_reader_checkpoints(user_id,edition_id,data) VALUES(1,?,?) ON CONFLICT(user_id,edition_id) DO UPDATE SET data=excluded.data",
).run(edition, JSON.stringify({ locator: { paragraphId: index.sentences[ordinal]!.id, section: index.sentences[ordinal]!.sectionIndex, progression: 0 }, revision: 1 }));
/** The reader has read to `current` and chose the cutoff `cutoff` (spoiler-free). */
const chooseCutoff = async (cutoff: number, current = endOf(3)) => {
  readTo(current);
  const state = await putState({ mode: "spoiler_free", cutoffOrdinal: cutoff });
  assert.equal(state.cutoffOrdinal, Math.min(cutoff, current));
};
const lookup = async (payload: object) => {
  const response = await app.inject({ method: "POST", url: `/api/ebooks/${edition}/guide/lookup`, cookies: { sonder_session: admin }, payload });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
};
const putState = async (payload: object) => {
  const response = await app.inject({ method: "PUT", url: `/api/ebooks/${edition}/guide/state`, cookies: { sonder_session: admin }, payload });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
};
/** Nothing of chapter Three, the Guide's or the book's, is in an answer (beyond the reader's own words and cutoff). */
const assertNoChapterThree = (answer: { query?: string; state?: unknown }) => {
  const text = JSON.stringify({ ...answer, query: undefined, state: undefined });
  for (const leak of ["Hekla", "Mordecai", "shapeshifter", "disguises", "game guide", "Donut slept", S.hekla.id, S.mordecai.id, S.slept.id])
    assert.equal(text.includes(leak), false, `${leak} leaked: ${text}`);
};

test("a long press on a mention's words answers its entry at the cutoff: the snapshot, aliases, passages and milestones up to it", async () => {
  await chooseCutoff(endOf(2));
  const answer = await lookup({ surface: "Katia's", sentenceId: S.arm.id, ...at(S.arm, "Katia") });
  assert.equal(answer.kind, "entry");
  assert.equal(answer.query, "Katia's");
  assert.equal(answer.state.mode, "spoiler_free");
  assert.equal(answer.state.cutoffOrdinal, endOf(2));
  assert.equal(answer.state.cutoffSectionTitle, "Chapter 2");
  const { entry } = answer;
  assert.equal(entry.canonicalName, "Katia");
  assert.equal(entry.entryKind, "person");
  assert.equal(entry.coreIdentity, "Katia is a companion who fights beside the narrator.");
  assert.equal(entry.recentContext, "She blocks a blow and loses part of her arm.");
  assert.deepEqual(entry.dontConfuseWith, ["Donut"]);
  assert.deepEqual(entry.aliases, ["Kat"], "Hekla is revealed only in Three");
  assert.deepEqual(
    { id: entry.firstIntroduced.sentenceId, ordinal: entry.firstIntroduced.ordinal, title: entry.firstIntroduced.sectionTitle },
    { id: S.intro.id, ordinal: S.intro.ordinal, title: "Chapter 1" },
  );
  assert.match(entry.firstIntroduced.quote, /^Only then did I see the name/);
  // The latest mention before the looked-up sentence: Katia leaped, not the sentence of the lookup itself.
  assert.equal(entry.mostRecentBeforeHere.sentenceId, S.leaped.id);
  assert.equal(entry.mostRecentBeforeHere.sectionTitle, "Chapter 2");
  assert.deepEqual(entry.milestones.map((milestone: { sectionTitle: string; recentContext: string }) => [milestone.sectionTitle, milestone.recentContext]), [["Chapter 1", "Her name is seen over her head."]]);
  assertNoChapterThree(answer);
});

test("a name or an alias matches without a mention at the place, and the most recent passage is never the first again", async () => {
  await chooseCutoff(endOf(1));
  const byAlias = await lookup({ surface: "kat", sentenceId: S.road.id });
  assert.equal(byAlias.kind, "entry");
  assert.equal(byAlias.entry.canonicalName, "Katia");
  assert.equal(byAlias.entry.coreIdentity, "Katia is a companion of the narrator.");
  assert.deepEqual(byAlias.entry.milestones, []);
  // Kat in "Donut called her Kat" is the latest mention before the road; Katia's introduction stays the first.
  assert.equal(byAlias.entry.mostRecentBeforeHere.sentenceId, S.kat.id);
  const atIntro = await lookup({ surface: "Katia", sentenceId: S.kat.id });
  assert.equal(atIntro.entry.mostRecentBeforeHere, null, "the one mention before is the first introduction");
});

test("an entry introduced after the cutoff, or an alias revealed after it, answers the fallback and leaks nothing", async () => {
  await chooseCutoff(endOf(2));
  const mordecai = await lookup({ surface: "Mordecai", sentenceId: S.cried.id, ...at(S.cried, "Donut") });
  assert.equal(mordecai.kind, "fallback");
  assert.equal(mordecai.guidePrepared, true);
  assert.deepEqual(mordecai.earlierMentions, []);
  assertNoChapterThree(mordecai);
  const hekla = await lookup({ surface: "Hekla", sentenceId: S.arm.id });
  assert.equal(hekla.kind, "fallback");
  assertNoChapterThree(hekla);
  // A request cannot switch Complete mode on: it is the stored state's.
  assertNoChapterThree(await lookup({ surface: "Hekla", sentenceId: S.arm.id, mode: "complete" }));
  // In complete mode (switched on with PUT) the whole Guide is used: the alias is known and the latest snapshot is Three's.
  await putState({ mode: "complete" });
  const complete = await lookup({ surface: "Hekla", sentenceId: S.arm.id });
  assert.equal(complete.kind, "entry");
  assert.equal(complete.entry.coreIdentity, "Katia is a shapeshifter.");
  assert.ok(complete.entry.aliases.includes("Hekla"));
  // A request may narrow Complete mode to spoiler-free.
  assertNoChapterThree(await lookup({ surface: "Hekla", sentenceId: S.arm.id, mode: "spoiler_free" }));
  await putState({ mode: "spoiler_free" });
});

test("the fallback lists earlier mentions strictly up to the cutoff and before the looked-up place, newest first", async () => {
  await chooseCutoff(endOf(3));
  const fromArm = await lookup({ surface: "Donut", sentenceId: S.arm.id });
  assert.equal(fromArm.kind, "fallback");
  assert.deepEqual(fromArm.earlierMentions.map((mention: { sentenceId: string }) => mention.sentenceId), [S.cried.id, S.kat.id]);
  assert.equal(fromArm.earlierMentions[0].sectionTitle, "Chapter 2");
  assert.match(fromArm.earlierMentions[0].quote, /^Donut cried out loud/);
  // The place's own sentence is not an earlier mention.
  const atCried = await lookup({ surface: "Donut", sentenceId: S.cried.id });
  assert.deepEqual(atCried.earlierMentions.map((mention: { sentenceId: string }) => mention.sentenceId), [S.kat.id]);
  // A place after the cutoff: only what is at or before the cutoff.
  await chooseCutoff(endOf(1));
  const ahead = await lookup({ surface: "Donut", sentenceId: S.slept.id, ordinal: S.slept.ordinal });
  assert.deepEqual(ahead.earlierMentions.map((mention: { sentenceId: string }) => mention.sentenceId), [S.kat.id]);
  assertNoChapterThree(ahead);
  // Words the book never has before the place.
  await chooseCutoff(endOf(3));
  const none = await lookup({ surface: "smoke curtain", sentenceId: S.leaped.id });
  assert.equal(none.kind, "fallback");
  assert.deepEqual(none.earlierMentions, []);
  // A whole word only: "Do" is not in "Donut".
  assert.deepEqual((await lookup({ surface: "Do", sentenceId: S.slept.id })).earlierMentions, []);
});

test("a Guide still being prepared is read only as far as its committed chunks", async () => {
  writeBuild("preparing", endOf(1));
  try {
    await chooseCutoff(endOf(3));
    const answer = await lookup({ surface: "Katia", sentenceId: S.arm.id, ...at(S.arm, "Katia") });
    assert.equal(answer.kind, "entry");
    assert.equal(answer.entry.coreIdentity, "Katia is a companion of the narrator.");
    assert.deepEqual(answer.entry.aliases, ["Kat"]);
    assert.equal(answer.entry.mostRecentBeforeHere.sentenceId, S.kat.id);
    assertNoChapterThree(answer);
    // Without any Guide the fallback says the Guide is not prepared.
    sqlite.prepare("UPDATE guide_jobs SET is_active=0 WHERE ebook_edition_id=?").run(edition);
    await chooseCutoff(endOf(2));
    const unprepared = await lookup({ surface: "Katia", sentenceId: S.arm.id });
    assert.equal(unprepared.kind, "fallback");
    assert.equal(unprepared.guidePrepared, false);
    assert.deepEqual(unprepared.earlierMentions.map((mention: { sentenceId: string }) => mention.sentenceId), [S.leaped.id, S.intro.id]);
  } finally {
    writeBuild("ready", endOf(3));
  }
});

test("no answer, card or word of the lookup says \"Last seen\"", async () => {
  await chooseCutoff(endOf(2));
  const answers = [
    await lookup({ surface: "Katia", sentenceId: S.arm.id }),
    await lookup({ surface: "Donut", sentenceId: S.arm.id }),
  ];
  for (const answer of answers) assert.doesNotMatch(JSON.stringify(answer), /last seen/i);
  const root = join(import.meta.dirname, "..");
  for (const file of ["src/components/ReaderLookupCard.tsx", "src/lookup-card-model.ts", "server/guide-lookup.ts", "src/components/Reader.tsx"])
    assert.doesNotMatch(readFileSync(join(root, file), "utf8").replace(/never the ambiguous "Last seen"/g, "").replace(/never "Last seen"/g, ""), /last seen/i, file);
  assert.equal(model.PASSAGE_LABELS.recent, "Most recent before here");
  assert.equal(model.PASSAGE_LABELS.first, "First introduced");
});

test("the knowledge cutoff is set once, steps by chapter, never rises above the reader's place and stays until changed", async () => {
  sqlite.prepare("DELETE FROM user_guide_state WHERE ebook_edition_id=?").run(edition);
  sqlite.prepare("DELETE FROM user_reader_checkpoints WHERE edition_id=?").run(edition);
  const getState = async (query = "") => (await app.inject({ method: "GET", url: `/api/ebooks/${edition}/guide/state${query}`, cookies: { sonder_session: admin } })).json();
  // No place saved: a device's position stands in (here the end of One), and the cutoff is set there once.
  const fresh = await getState(`?position=${endOf(1)}`);
  assert.equal(fresh.mode, "spoiler_free");
  assert.equal(fresh.cutoffOrdinal, endOf(1));
  assert.equal(fresh.cutoffAtSectionEnd, true);
  assert.equal(fresh.behindReading, false);

  readTo(S.cried.ordinal);
  const later = await getState();
  assert.equal(later.cutoffOrdinal, endOf(1), "reading on does not move it");
  assert.equal(later.currentOrdinal, S.cried.ordinal);
  assert.equal(later.currentSectionTitle, "Chapter 2");
  assert.equal(later.behindReading, true);
  assert.deepEqual(later.sections.map((item: { title: string }) => item.title), ["Chapter 1", "Chapter 2"], "no unread chapter is named");
  // A device's position may lower the place, never raise it above the one saved.
  assert.equal((await getState(`?position=${S.slept.ordinal}`)).currentOrdinal, S.cried.ordinal);
  assert.equal((await getState(`?position=${S.kat.ordinal}`)).currentOrdinal, S.kat.ordinal);

  const updated = await putState({ action: "update_to_position", positionOrdinal: S.slept.ordinal });
  assert.equal(updated.cutoffOrdinal, S.cried.ordinal, "the device's position does not raise Update to my position");
  assert.equal(updated.cutoffSentenceId, S.cried.id);
  assert.equal(updated.behindReading, false);
  assert.equal((await putState({ action: "step_back" })).cutoffOrdinal, endOf(1));
  assert.equal((await putState({ action: "step_back" })).cutoffOrdinal, 0);
  assert.equal((await putState({ action: "step_back" })).cutoffOrdinal, 0, "no further back than the first sentence");
  assert.equal((await putState({ action: "step_forward" })).cutoffOrdinal, S.cried.ordinal, "+ stops at the place");
  assert.equal((await putState({ action: "step_forward" })).cutoffOrdinal, S.cried.ordinal);

  // A crafted cutoff above the place is lowered to it, by ordinal or by sentence.
  assert.equal((await putState({ cutoffOrdinal: endOf(3) })).cutoffOrdinal, S.cried.ordinal);
  assert.equal((await putState({ cutoffSentenceId: S.slept.id })).cutoffOrdinal, S.cried.ordinal);
  // A crafted lookup cannot raise the cutoff, switch Complete on, or raise the place.
  const crafted = await lookup({ surface: "Katia", sentenceId: S.hekla.id, ...at(S.hekla, "Katia"), mode: "complete", cutoffOrdinal: endOf(3), positionOrdinal: endOf(3) });
  assert.equal(crafted.state.mode, "spoiler_free");
  assert.equal(crafted.state.cutoffOrdinal, S.cried.ordinal);
  assert.equal(crafted.entry.coreIdentity, "Katia is a companion of the narrator.", "Chapter 2's snapshot ends after the cutoff");
  assertNoChapterThree(crafted);
  assert.equal(JSON.stringify(crafted).includes("Chapter 3"), false, "no unread chapter title on the wire");
  // A card's own (frozen) cutoff narrows the stored one.
  const narrowed = await lookup({ surface: "Katia", sentenceId: S.arm.id, cutoffOrdinal: endOf(1) });
  assert.equal(narrowed.state.cutoffOrdinal, endOf(1));
  assert.equal(narrowed.entry.coreIdentity, "Katia is a companion of the narrator.");

  // Complete mode is kept with the cutoff; an older client's empty body changes nothing.
  assert.equal((await putState({ mode: "complete" })).mode, "complete");
  const empty = await app.inject({ method: "PUT", url: `/api/ebooks/${edition}/guide/state`, cookies: { sonder_session: admin } });
  assert.equal(empty.statusCode, 200, empty.body);
  assert.equal(empty.json().mode, "complete");
  await putState({ mode: "spoiler_free" });

  // Another reader has a state of their own.
  await app.inject({ method: "POST", url: "/api/users", cookies: { sonder_session: admin }, payload: { username: "second", password: "password1" } });
  const second = await login("203.0.113.71", { username: "second", password: "password1" });
  const theirs = await (await app.inject({ method: "GET", url: `/api/ebooks/${edition}/guide/state`, cookies: { sonder_session: second } })).json();
  assert.equal(theirs.cutoffOrdinal, endOf(1));
  assert.equal(theirs.behindReading, false);
});

test("the words the card shows", () => {
  assert.equal(model.shortSection("Chapter 11"), "Ch. 11");
  assert.equal(model.shortSection("XXXIII"), "XXXIII");
  assert.equal(model.cutoffPill({ mode: "spoiler_free", cutoffOrdinal: 4, cutoffSectionTitle: "Chapter 11" }), "Up to Ch. 11");
  assert.equal(model.cutoffPill({ mode: "complete", cutoffOrdinal: 4, cutoffSectionTitle: "Chapter 11" }), "Complete");
  assert.equal(model.cutoffPillLabel({ mode: "spoiler_free", cutoffOrdinal: 4, cutoffSectionTitle: "Chapter 11" }), "Knowledge cutoff: Up to Ch. 11. Change it");
  assert.equal(model.cutoffStep({ cutoffOrdinal: 4, cutoffSectionTitle: "Chapter 10", cutoffAtSectionEnd: true }), "End of Ch. 10");
  assert.equal(model.previewLine({ mode: "spoiler_free", cutoffOrdinal: 4, cutoffSectionTitle: "Chapter 10", cutoffAtSectionEnd: true }), "Up to the end of Ch. 10:");
  assert.equal(model.canStepForward({ cutoffOrdinal: 4, currentOrdinal: 4 }), false);
  assert.equal(model.canStepForward({ cutoffOrdinal: 3, currentOrdinal: 4 }), true);
  assert.equal(model.canStepBack({ cutoffOrdinal: 0 }), false);
  assert.equal(model.canStepBack({ cutoffOrdinal: 1 }), true);
  assert.equal(model.passageLabel("First introduced", { sentenceId: "1:0", ordinal: 0, sectionIndex: 1, sectionTitle: "Chapter 10", quote: "" }), "First introduced, Ch. 10: go to the passage");
  assert.equal(model.quoted("distributed  version\ncontrol"), "“distributed version control”");

  assert.equal(lookupKey("Katia's"), "katia");
  assert.equal(lookupKey("Katia’s"), "katia");
  assert.ok(phrasePattern("smoke curtain")!.test("the Smoke\n curtain hid him"));
  assert.equal(phrasePattern("Kat")!.test("Katia leaped"), false);
});

test("the word under a press: letters joined across an apostrophe or a hyphen, none on a space", () => {
  const text = "Katia's arm hit Gore-Gore, then — silence.";
  const word = (offset: number) => {
    const found = wordAround(text, offset);
    return found ? text.slice(found.start, found.end) : null;
  };
  assert.equal(word(2), "Katia's");
  assert.equal(word(5), "Katia's");
  assert.equal(word(7), "Katia's", "a caret just after the word");
  assert.equal(word(17), "Gore-Gore");
  assert.equal(word(31), "then", "a caret just after the word");
  assert.equal(word(32), null, "the dash between spaces");
  assert.equal(word(text.length), null, "after the full stop");
});

test("a lookup lower on the same page sees up to its cutoff, while a later chapter stays clamped", async () => {
  await chooseCutoff(S.kat.ordinal, endOf(1));
  // Pages mode checkpoints the top sentence of chapter 1; tapping a sentence further down that same page still honors
  // the cutoff on that page, while a forged lookup in chapter 3 cannot lift the ceiling out of chapter 1.
  readTo(section(1).startOrdinal);
  const samePage = await lookup({ surface: "Donut", sentenceId: S.road.id });
  assert.equal(samePage.kind, "fallback");
  assert.deepEqual(samePage.earlierMentions.map((item: { sentenceId: string }) => item.sentenceId), [S.kat.id]);
  const crossChapter = await lookup({ surface: "Mordecai", sentenceId: S.mordecai.id });
  assert.equal(crossChapter.kind, "fallback");
  assert.equal(crossChapter.earlierMentions.length, 0);
  assertNoChapterThree(crossChapter);
});

test("linkedEntities respects spoiler-free cutoff across lookup, Guide detail, and offline bundle parity (#955)", async () => {
  const { guideBundle } = await import("../server/guide-read.ts");
  const local = await import("../src/guide-local.ts");
  const { extractBook } = await import("../server/reader.ts");

  // Add a Donut entry in Chapter 1 and update Katia's Chapter 2 snapshot to mention both Donut (Ch.1) and Mordecai (Ch.3).
  const active = sqlite.prepare("SELECT build_id FROM guide_jobs WHERE ebook_edition_id=? AND is_active=1 ORDER BY id DESC LIMIT 1").get(edition) as { build_id: string };
  const buildId = active.build_id;
  sqlite.prepare("INSERT INTO guide_entries(id,build_id,ebook_edition_id,canonical_name,kind,first_ordinal,first_sentence_id,first_section) VALUES(?,?,?,?,?,?,?,?)")
    .run(`donut_${buildId}`, buildId, edition, "Donut", "person", S.kat.ordinal, S.kat.id, S.kat.sectionIndex);
  sqlite.prepare("INSERT INTO guide_snapshots(entry_id,build_id,chunk_index,start_ordinal,end_ordinal,end_sentence_id,section_index,core_identity,recent_context,dont_confuse_with_json) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(`donut_${buildId}`, buildId, 0, section(1).startOrdinal, endOf(1), index.sentences[endOf(1)]!.id, section(1).index, "Donut is a royal cat travelling with Katia.", "She walks beside Katia.", "[]");
  sqlite.prepare("UPDATE guide_snapshots SET recent_context=? WHERE build_id=? AND entry_id=? AND end_ordinal=?")
    .run("Katia fights beside Donut and hears rumors of Mordecai.", buildId, `katia_${buildId}`, endOf(2));

  // At Chapter 2 cutoff: Donut IS linked (introduced in Ch.1), Mordecai is NOT linked (introduced in Ch.3 — spoiler-free!).
  await chooseCutoff(endOf(2), endOf(3));
  const atCh2 = await lookup({ surface: "Katia", sentenceId: S.arm.id });
  assert.equal(atCh2.kind, "entry");
  assert.deepEqual(atCh2.entry.linkedEntities, [{ id: `donut_${buildId}`, canonicalName: "Donut", surfaces: ["Donut"] }]);

  // Guide detail endpoint matches identically.
  const detailCh2 = (await app.inject({ method: "GET", url: `/api/ebooks/${edition}/guide/entries/katia_${buildId}?mode=spoiler_free&cutoffOrdinal=${endOf(2)}`, cookies: { sonder_session: admin } })).json();
  assert.deepEqual(detailCh2.linkedEntities, [{ id: `donut_${buildId}`, canonicalName: "Donut", surfaces: ["Donut"] }]);

  // Clicking Donut (via entryId) resolves Donut at the same cutoff both online and offline (queryLocalLookup).
  const bundle = (await guideBundle(edition))!;
  const extracted = await extractBook(edition);
  const localBook = local.localBook(extracted.sections);
  const followOnline = await lookup({ surface: "Donut", entryId: `donut_${buildId}`, sentenceId: S.arm.id, mode: "spoiler_free", cutoffOrdinal: endOf(2) });
  assert.equal(followOnline.kind, "entry");
  assert.equal(followOnline.entry.id, `donut_${buildId}`);
  assert.deepEqual(followOnline.entry.linkedEntities, [{ id: `katia_${buildId}`, canonicalName: "Katia", surfaces: ["Katia"] }]);
  const followOffline = local.queryLocalLookup(bundle, atCh2.state, { surface: "Donut", entryId: `donut_${buildId}`, sentenceId: S.arm.id, mode: "spoiler_free", cutoffOrdinal: endOf(2) }, localBook);
  assert.equal(followOffline.kind, "entry");
  assert.deepEqual(followOffline.entry.linkedEntities, followOnline.entry.linkedEntities);

  // Attempting to jump to future entry Mordecai at Chapter 2 cutoff via entryId is refused (returns fallback, zero leak).
  const futureOffline = local.queryLocalLookup(bundle, atCh2.state, { surface: "Mordecai", entryId: `mordecai_${buildId}`, sentenceId: S.arm.id, mode: "spoiler_free", cutoffOrdinal: endOf(2) }, localBook);
  assert.equal(futureOffline.kind, "fallback");

  // At Chapter 3 cutoff: both Donut and Mordecai are visible and linked from Katia's earlier milestone.
  await chooseCutoff(endOf(3), endOf(3));
  const atCh3 = await lookup({ surface: "Katia", sentenceId: S.hekla.id });
  assert.equal(atCh3.kind, "entry");
  assert.deepEqual(
    atCh3.entry.linkedEntities.map((item: { canonicalName: string }) => item.canonicalName),
    ["Donut", "Mordecai"],
  );
});
