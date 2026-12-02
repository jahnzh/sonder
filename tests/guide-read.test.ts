import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";
import { preparedFixture } from "./prepared-text-fixture.ts";

const temp = tempDir("sonder-guide-read-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "guide-test-password";
delete process.env.MEDIA_VOLUME_ID;

const { createApp } = await import("../server/app.ts");
const { sqlite } = await import("../server/db.ts");
const { extractBook } = await import("../server/reader.ts");
const { hashToken } = await import("../server/security.ts");
const app = await createApp({ background: { manual: true } });
after(async () => { await app.close(); sqlite.close(); });
const run = (sql: string, ...args: unknown[]) => sqlite.prepare(sql).run(...args);
const owner = "guide-owner-token", reader = "guide-reader-token";
run("INSERT INTO users(id,username,password_hash,role,created_at) VALUES(2,'guide-reader',NULL,'user',?)", Date.now());
run("INSERT INTO sessions(token,expires_at,user_id) VALUES(?,?,1),(?,?,2)", hashToken(owner), Date.now() + 1000000, hashToken(reader), Date.now() + 1000000);
run("INSERT INTO works(id,title,author,description,genre,year) VALUES('guide-work','A Guide','Writer','','',2026)");
mkdirSync(join(temp, "media"), { recursive: true });
const epub = join(temp, "media", "guide.epub");
const passage = "A traveller crossed the old river under a cloudy sky. Another traveller watched from the far bank in the evening. The long road continued past the trees and the distant mountains.";
writeFileSync(epub, await preparedFixture({ chapters: {
  "chapter1.xhtml": `<h1>One</h1><p>${passage}</p>`,
  "chapter2.xhtml": `<h1>Two</h1><p>${passage}</p>`,
  "chapter3.xhtml": `<h1>Three</h1><p>${passage}</p>`,
} }));
run("INSERT INTO ebook_editions(id,work_id,format,source) VALUES('guide-edition','guide-work','epub',?)", epub);
const book = await extractBook("guide-edition");
let count = 0;
const sections = book.sections.map((section) => {
  const start = count;
  count += section.paragraphs.length;
  return { ...section, start, end: count - 1 };
});
const sentences = book.sections.flatMap((section) => section.paragraphs);
assert.equal(sections.length, 3);
assert.ok(sections.every((section) => section.end > section.start));
const [one, two, three] = sections;
const endpoint = "/api/ebooks/guide-edition/guide";
const call = (method: "GET" | "PUT", url: string, payload?: object, cookie = owner) => app.inject({ method, url, cookies: { sonder_session: cookie }, ...(payload ? { payload } : {}) });
const read = async (url = endpoint, cookie = owner) => {
  const response = await call("GET", url, undefined, cookie);
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
};
const update = async (patch: object, cookie = owner) => {
  const response = await call("PUT", `${endpoint}/state`, patch, cookie);
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
};
const checkpoint = (ordinal: number, user = 1) => run(
  "INSERT INTO user_reader_checkpoints(user_id,edition_id,data) VALUES(?,'guide-edition',?) ON CONFLICT(user_id,edition_id) DO UPDATE SET data=excluded.data",
  user, JSON.stringify({ locator: { paragraphId: sentences[ordinal].id, section: sections.find((section) => ordinal >= section.start && ordinal <= section.end)!.index, progression: 0 }, revision: 1 }),
);
const resetState = () => run("DELETE FROM user_guide_state WHERE ebook_edition_id='guide-edition'");

run("INSERT INTO guide_jobs(build_id,ebook_edition_id,is_active,status,total_chunks,completed_chunks,completed_end_ordinal,prompt_version,created_at,updated_at) VALUES('build','guide-edition',1,'ready',3,3,?,'test',1,1)", three.end);
const entry = (id: string, name: string, ordinal: number, section: number) => run("INSERT INTO guide_entries(id,build_id,ebook_edition_id,canonical_name,kind,first_ordinal,first_sentence_id,first_section) VALUES(?,'build','guide-edition',?,'person',?,?,?)", id, name, ordinal, sentences[ordinal].id, section);
entry("early", "Early", one.start, one.index);
entry("future", "Future", two.start, two.index);
entry("later", "Later", three.start, three.index);
const snapshot = (id: string, chunk: number, section: typeof one, identity: string) => run("INSERT INTO guide_snapshots(entry_id,build_id,chunk_index,start_ordinal,end_ordinal,end_sentence_id,section_index,core_identity,recent_context,dont_confuse_with_json) VALUES(?,'build',?,?,?,?,?,?,?,?)", id, chunk, section.start, section.end, sentences[section.end].id, section.index, identity, `${identity} context`, JSON.stringify([`${identity} distinction`]));
snapshot("early", 0, one, "known"); snapshot("early", 1, two, "secret"); snapshot("future", 1, two, "future identity"); snapshot("later", 2, three, "later identity");
run("INSERT INTO guide_aliases(entry_id,build_id,surface,normalized_surface,first_ordinal,source) VALUES('early','build','Old name','old name',?,'model'),('early','build','Secret name','secret name',?,'model')", one.start, two.start);
const mention = (id: string, ordinal: number, section: number) => run("INSERT INTO guide_mentions(entry_id,build_id,sentence_id,ordinal,section_index,char_start,char_end,surface,is_first_in_section) VALUES(?,'build',?,?,?,0,1,'x',1)", id, sentences[ordinal].id, ordinal, section);
mention("early", one.start, one.index); mention("early", two.start, two.index); mention("early", two.end, two.index);
mention("future", two.start, two.index); mention("later", three.start, three.index);

test("state initializes per user, remains fixed as reading advances, and steps only as far as the reader", async () => {
  resetState();
  let state = await read(`${endpoint}/state`);
  assert.equal(state.mode, "spoiler_free"); assert.equal(state.cutoffOrdinal, one.end);
  checkpoint(three.start + 1);
  state = await read(`${endpoint}/state`);
  assert.equal(state.cutoffOrdinal, one.end); assert.equal(state.currentOrdinal, three.start + 1); assert.equal(state.behindReading, true);
  const other = await read(`${endpoint}/state`, reader);
  assert.equal(other.cutoffOrdinal, one.end); assert.equal(other.behindReading, false);
  state = await update({ action: "step_back" }); assert.equal(state.cutoffOrdinal, 0);
  state = await update({ action: "step_forward" }); assert.equal(state.cutoffOrdinal, two.end);
  state = await update({ action: "step_forward" }); assert.equal(state.cutoffOrdinal, three.start + 1);
  state = await update({ action: "step_back" }); assert.equal(state.cutoffOrdinal, two.end);
  state = await update({ action: "update_to_position" }); assert.equal(state.cutoffOrdinal, three.start + 1); assert.equal(state.behindReading, false);
  assert.equal(state.cutoffSentenceId, sentences[three.start + 1].id);
  state = await update({ mode: "complete" }); assert.equal(state.mode, "complete");
  assert.equal((await read(`${endpoint}/state`, reader)).mode, "spoiler_free");
  assert.equal((await call("PUT", `${endpoint}/state`, { mode: "invalid" })).statusCode, 400);
  assert.equal((await app.inject(endpoint)).statusCode, 401);
});

test("spoiler-free list and detail never expose future snapshots, aliases, mentions or entry existence", async () => {
  await update({ mode: "spoiler_free", cutoffOrdinal: one.end });
  const list = await read();
  assert.deepEqual(list.entries.map((item: { id: string }) => item.id), ["early"]);
  assert.equal(list.entries[0].coreIdentity, "known"); assert.deepEqual(list.entries[0].aliases, ["Old name"]); assert.equal(list.entries[0].mentionCount, 1);
  assert.deepEqual((await read(`${endpoint}?q=secret`)).entries, []);
  assert.equal((await read(`${endpoint}?q=old%20name`)).entries.length, 1);
  const detail = await read(`${endpoint}/entries/early`);
  assert.equal(detail.coreIdentity, "known"); assert.deepEqual(detail.dontConfuseWith, ["known distinction"]);
  assert.equal(detail.firstIntroduced.quote, sentences[one.start].text);
  assert.equal(detail.mostRecentBeforeHere, null); assert.deepEqual(detail.milestones.map((item: { endOrdinal: number }) => item.endOrdinal), [one.end]);
  assert.equal((await call("GET", `${endpoint}/entries/future`)).statusCode, 404);
  assert.equal((await call("GET", `${endpoint}/entries/early?cutoffOrdinal=${one.end - 1}`)).statusCode, 404);
});

test("Complete mode serves final snapshots, and section filters use only visible mentions", async () => {
  checkpoint(two.end);
  await update({ mode: "spoiler_free", cutoffOrdinal: one.end });
  assert.deepEqual((await read(`${endpoint}?inSection=1`)).entries, []);
  await update({ cutoffOrdinal: two.end });
  const section = await read(`${endpoint}?inSection=true`);
  assert.deepEqual(section.entries.map((item: { id: string }) => item.id), ["early", "future"]);
  assert.equal(section.entries[0].mentionCount, 3);
  assert.equal((await read(`${endpoint}/entries/early`)).mostRecentBeforeHere.ordinal, two.end);
  const complete = await update({ mode: "complete" }); assert.equal(complete.behindReading, false);
  const list = await read(); assert.equal(list.entries.length, 3);
  assert.equal(list.entries[0].coreIdentity, "secret"); assert.deepEqual(list.entries[0].aliases, ["Old name", "Secret name"]);
  assert.equal((await read(`${endpoint}/entries/early`)).milestones.length, 2);
  assert.equal((await read(`${endpoint}?kind=place`)).entries.length, 0);
  assert.equal((await read(`${endpoint}?mode=spoiler_free&cutoffOrdinal=${one.end}`)).entries.length, 1);
});

test("partial builds serve only completed snapshots even when the cutoff is further ahead", async () => {
  run("UPDATE guide_jobs SET status='preparing',completed_chunks=1,completed_end_ordinal=? WHERE build_id='build'", one.end);
  checkpoint(three.end);
  await update({ mode: "spoiler_free", cutoffOrdinal: three.end });
  const list = await read(); assert.equal(list.build.active.status, "preparing");
  assert.deepEqual(list.entries.map((item: { id: string }) => item.id), ["early"]);
  assert.equal(list.readyUpToSectionTitle, one.title);
  assert.equal((await read(`${endpoint}/entries/early`)).coreIdentity, "known");
  assert.equal((await call("GET", `${endpoint}/entries/future`)).statusCode, 404);
  run("UPDATE guide_jobs SET completed_end_ordinal=-1,completed_chunks=0 WHERE build_id='build'");
  assert.deepEqual((await read()).entries, []);
});

test("legacy chapter positions initialize safely and a sentence id can set the cutoff", async () => {
  resetState();
  run("DELETE FROM user_reader_checkpoints WHERE user_id=1 AND edition_id='guide-edition'");
  run("INSERT INTO user_ebook_progress(user_id,edition_id,cfi,chapter,updated_at) VALUES(1,'guide-edition','epubcfi(/6/4)',?,1)", two.index);
  let state = await read(`${endpoint}/state`);
  assert.equal(state.currentOrdinal, two.start);
  assert.equal(state.cutoffOrdinal, two.start);
  state = await update({ cutoffSentenceId: sentences[one.end].id });
  assert.equal(state.cutoffOrdinal, one.end);
  assert.equal(state.cutoffSentenceId, sentences[one.end].id);
  assert.equal((await call("PUT", `${endpoint}/state`, { cutoffSentenceId: "missing" })).statusCode, 400);
  run("DELETE FROM user_ebook_progress WHERE user_id=1 AND edition_id='guide-edition'");
});

test("spoiler-free requests cannot raise the cutoff or enable Complete mode", async () => {
  run("UPDATE guide_jobs SET status='ready',completed_chunks=3,completed_end_ordinal=? WHERE build_id='build'", three.end);
  checkpoint(two.end);
  await update({ mode: "spoiler_free", cutoffOrdinal: one.end });
  for (const query of [`mode=complete`, `cutoffOrdinal=${three.end}`, `mode=complete&cutoffOrdinal=${three.end}`]) {
    const list = await read(`${endpoint}?${query}`);
    assert.equal(list.state.mode, "spoiler_free");
    assert.deepEqual(list.entries.map((item: { id: string }) => item.id), ["early"]);
    assert.equal(list.entries[0].coreIdentity, "known");
    assert.deepEqual(list.entries[0].aliases, ["Old name"]);
    const detail = await read(`${endpoint}/entries/early?${query}`);
    assert.equal(detail.coreIdentity, "known");
    assert.deepEqual(detail.aliases, ["Old name"]);
    assert.deepEqual(detail.milestones.map((item: { endOrdinal: number }) => item.endOrdinal), [one.end]);
    assert.equal((await call("GET", `${endpoint}/entries/future?${query}`)).statusCode, 404);
  }
  assert.deepEqual((await read(`${endpoint}?cutoffOrdinal=${one.end - 1}`)).entries, []);
  let state = await update({ cutoffOrdinal: three.end });
  assert.equal(state.cutoffOrdinal, two.end);
  assert.equal(state.cutoffSentenceId, sentences[two.end].id);
  state = await update({ cutoffSentenceId: sentences[three.end].id });
  assert.equal(state.cutoffOrdinal, two.end);
  assert.equal(state.cutoffSentenceId, sentences[two.end].id);
  state = await update({ mode: "complete", cutoffOrdinal: three.end });
  assert.equal(state.cutoffOrdinal, three.end);
  assert.equal((await read()).entries.length, 3);
  state = await update({ mode: "spoiler_free" });
  assert.equal(state.cutoffOrdinal, two.end);
});

test("spoiler-free state and list metadata omit unread section titles, even after a rewind", async () => {
  checkpoint(three.end);
  await update({ mode: "spoiler_free", cutoffOrdinal: three.end });
  checkpoint(one.end);
  const state = await read(`${endpoint}/state`);
  assert.equal(state.cutoffOrdinal, one.end);
  assert.equal(state.cutoffSectionTitle, one.title);
  assert.deepEqual(state.sections.map((section: { title: string }) => section.title), [one.title]);
  const list = await read(`${endpoint}?mode=complete&cutoffOrdinal=${three.end}`);
  assert.deepEqual(list.sections.map((section: { title: string }) => section.title), [one.title]);
  assert.deepEqual(list.state.sections.map((section: { title: string }) => section.title), [one.title]);
  assert.equal(list.readyUpToSectionTitle, one.title);
  assert.equal(JSON.stringify(list).includes(three.title), false);
  assert.equal((sqlite.prepare("SELECT cutoff_ordinal FROM user_guide_state WHERE user_id=1 AND ebook_edition_id='guide-edition'").get() as { cutoff_ordinal: number }).cutoff_ordinal, three.end);

  // A Complete-mode request narrowed to spoiler-free must also hide the Complete state's future titles.
  await update({ mode: "complete", cutoffOrdinal: three.end });
  assert.equal((await read(`${endpoint}/state`)).sections.length, 3);
  const narrowed = await read(`${endpoint}?mode=spoiler_free&cutoffOrdinal=${three.end}`);
  assert.equal(narrowed.state.mode, "spoiler_free");
  assert.deepEqual(narrowed.sections.map((section: { title: string }) => section.title), [one.title]);
  assert.deepEqual(narrowed.state.sections.map((section: { title: string }) => section.title), [one.title]);
  assert.equal(narrowed.state.cutoffSectionTitle, one.title);
});

test("malformed or non-array distinction JSON leaves the entry readable", async () => {
  checkpoint(one.end);
  await update({ mode: "spoiler_free", cutoffOrdinal: one.end });
  for (const json of ["{", '{"unexpected":true}']) {
    run("UPDATE guide_snapshots SET dont_confuse_with_json=? WHERE entry_id='early' AND chunk_index=0", json);
    assert.deepEqual((await read(`${endpoint}/entries/early`)).dontConfuseWith, []);
  }
  run("UPDATE guide_snapshots SET dont_confuse_with_json=? WHERE entry_id='early' AND chunk_index=0", JSON.stringify(["known distinction"]));
});

test("an entry's detail links the entries its words name, by the names and the entries the cutoff shows (#955)", async () => {
  // Early's words at the end of Two name Future (introduced in Two) and Later (introduced in Three), Later also by an alias.
  run("UPDATE guide_snapshots SET recent_context=? WHERE entry_id='early' AND chunk_index=1", "Early met Future, then Later, whom some call the Latecomer.");
  run("INSERT INTO guide_aliases(entry_id,build_id,surface,normalized_surface,first_ordinal,source) VALUES('later','build','the Latecomer','the latecomer',?,'model')", three.start);
  const future = { id: "future", canonicalName: "Future", surfaces: ["Future"] };
  checkpoint(three.end);
  await update({ mode: "spoiler_free", cutoffOrdinal: two.end });
  let detail = await read(`${endpoint}/entries/early`);
  assert.equal(detail.recentContext, "Early met Future, then Later, whom some call the Latecomer.");
  assert.deepEqual(detail.linkedEntities, [future], "Later is not introduced at the end of Two, by its name or by its alias");
  await update({ mode: "spoiler_free", cutoffOrdinal: three.end });
  detail = await read(`${endpoint}/entries/early`);
  assert.deepEqual(detail.linkedEntities, [future, { id: "later", canonicalName: "Later", surfaces: ["the Latecomer", "Later"] }]);
  // A narrower request never links more than its own cutoff shows, and an entry that names no other links none.
  assert.deepEqual((await read(`${endpoint}/entries/early?cutoffOrdinal=${two.end}`)).linkedEntities, [future]);
  assert.deepEqual((await read(`${endpoint}/entries/early?cutoffOrdinal=${one.end}`)).linkedEntities, []);
  assert.deepEqual((await read(`${endpoint}/entries/later`)).linkedEntities, []);
  run("UPDATE guide_snapshots SET recent_context='secret context' WHERE entry_id='early' AND chunk_index=1");
  run("DELETE FROM guide_aliases WHERE entry_id='later'");
});
