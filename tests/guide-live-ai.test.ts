/** Live AI and Jev through the app and a real local HTTP provider, including the spoiler boundary. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-guide-live-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
delete process.env.MEDIA_VOLUME_ID;
delete process.env.SONDER_GUIDE_LLM_URL;
delete process.env.SONDER_GUIDE_JEV_URL;

const calls: { path: string; body: any }[] = [];
let confidence = 0.9, probability = 0.9, freshness = 0.6, jevStatus = 200, sectionChoice = "body";
let heldJev: Promise<void> | null = null;
const stub = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const path = req.url ?? "";
  calls.push({ path, body });
  res.setHeader("content-type", "application/json");
  if (path === "/jev") {
    const held = heldJev;
    if (held) await held;
    if (jevStatus !== 200) { res.statusCode = jevStatus; return res.end('{}'); }
    const answers = Object.fromEntries(Object.entries(body.questions).map(([name, question]: [string, any]) => {
      if (question.type === "noul") return [name, { type: "noul", noul: freshness }];
      if (question.type === "score") return [name, { type: "score", score: 1.7 }];
      const choice = name === "section" ? sectionChoice : "entry0";
      return [name, { type: "choice", choice, confidence, probabilities: { [choice]: probability } }];
    }));
    return res.end(JSON.stringify({ answers, usage: { input_tokens: 10, output_tokens: 4 }, model: "jev-1.14.0" }));
  }
  const text = body.response_format
    ? JSON.stringify({ mentions: [{ surface: "Katia", kind: "person", coreIdentity: "Katia is a traveller.", recentContext: "She walks." }] })
    : `A grounded answer ${calls.filter((call) => call.path.endsWith('/chat/completions')).length}.`;
  return res.end(JSON.stringify({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 100, completion_tokens: 20 }, model: "test-model" }));
});
await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
const { createApp } = await import("../server/app.ts");
const { sqlite, db } = await import("../server/db.ts");
const schema = await import("../server/schema.ts");
const { createGuideProvider } = await import("../server/guide-provider.ts");
const { guideBook } = await import("../server/guide-state.ts");
const { startGuideBuild } = await import("../server/guide-store.ts");
const { runGuideTick } = await import("../server/guide-jobs.ts");
const { preparedFixture } = await import("./prepared-text-fixture.ts");
const { offlineLookup } = await import("../src/lookup-offline.ts");
const provider = createGuideProvider({ llmUrl: `${url}/llm`, jevUrl: `${url}/jev` });
const app = await createApp({ guideProvider: provider, background: { manual: true } });
after(async () => { await app.close(); sqlite.close(); await new Promise<void>((resolve, reject) => stub.close((error) => error ? reject(error) : resolve())); });

const login = async (ip: string, payload: object) => {
  const response = await app.inject({ method: "POST", url: "/api/auth/login", headers: { "x-forwarded-for": ip }, payload });
  assert.equal(response.statusCode, 200, response.body);
  return response.cookies[0]!.value;
};
const admin = await login("203.0.113.31", { password: "admin-password" });
const created = await app.inject({ method: "POST", url: "/api/users", cookies: { sonder_session: admin }, payload: { username: "reader", password: "password1" } });
assert.equal(created.statusCode, 200, created.body);
const reader = await login("203.0.113.32", { username: "reader", password: "password1" });
const readerId = (sqlite.prepare("SELECT id FROM users WHERE username='reader'").get() as { id: number }).id;
const call = (cookie: string, method: "GET" | "POST" | "PUT" | "PATCH", path: string, payload?: object) => app.inject({ method, url: path, cookies: { sonder_session: cookie }, payload });
const settings = async (payload: object) => { const response = await call(admin, "PATCH", "/api/settings", payload); assert.equal(response.statusCode, 200, response.body); };
async function importBook(workId: string, chapters: Record<string, string>) {
  db.insert(schema.works).values({ id: workId, title: workId, author: "Test", description: "", genre: "", year: 2026 }).run();
  const epub = await preparedFixture({ chapters });
  const boundary = "sonder-live-test";
  const response = await app.inject({ method: "POST", url: `/api/ebooks/import?workId=${workId}`, cookies: { sonder_session: admin },
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${workId}.epub"\r\nContent-Type: application/epub+zip\r\n\r\n`), epub, Buffer.from(`\r\n--${boundary}--\r\n`),
    ]) });
  assert.equal(response.statusCode, 200, response.body);
  return response.json().id as string;
}
const filler = "The road ran on past the fields and the trees, while the quiet wind blew over the stone walls.";
const edition = await importBook("live-book", {
  "one.xhtml": `<h1>Chapter 1</h1><p>Katia was a traveller. The lantern was blue. ${filler}</p>`,
  "two.xhtml": `<h1>Chapter 2</h1><p>Katia carried the lantern. The lantern lit the room. ${filler}</p>`,
  "three.xhtml": `<h1>Chapter 3</h1><p>Katia was secretly Hekla. Mordecai appeared. ${filler}</p>`,
});
const book = await guideBook(edition);
const chapter = (name: string) => book.sections.find((section) => section.title === name)!;
const one = chapter("Chapter 1").endOrdinal, two = chapter("Chapter 2").endOrdinal, last = book.sentences.length - 1;
assert.ok(one < two && two < last);
const checkpoint = sqlite.prepare("INSERT INTO user_reader_checkpoints(user_id,edition_id,data) VALUES(?,?,?) ON CONFLICT(user_id,edition_id) DO UPDATE SET data=excluded.data");
for (const userId of [1, readerId]) checkpoint.run(userId, edition, JSON.stringify({ locator: { paragraphId: book.sentences[last]!.id, section: book.sentences[last]!.sectionIndex, progression: 0 }, revision: 1 }));
const state = async (cookie: string, cutoffOrdinal: number, mode: "spoiler_free" | "complete" = "spoiler_free") => {
  const response = await call(cookie, "PUT", `/api/ebooks/${edition}/guide/state`, { cutoffOrdinal, mode });
  assert.equal(response.statusCode, 200, response.body);
};
await state(admin, one);
await state(reader, one);
const buildId = "gb_live_test";
sqlite.prepare("INSERT INTO guide_jobs(build_id,ebook_edition_id,is_active,status,total_chunks,completed_chunks,completed_end_ordinal,prompt_version,created_at,updated_at) VALUES(?,?,1,'ready',3,3,?,'b3',1,1)").run(buildId, edition, last);
const addEntry = (id: string, name: string, ordinal: number, snapshotEnd: number) => {
  const sentence = book.sentences[ordinal]!;
  sqlite.prepare("INSERT INTO guide_entries(id,build_id,ebook_edition_id,canonical_name,kind,first_ordinal,first_sentence_id,first_section) VALUES(?,?,?,?,'person',?,?,?)").run(id, buildId, edition, name, ordinal, sentence.id, sentence.sectionIndex);
  sqlite.prepare("INSERT INTO guide_snapshots(entry_id,build_id,chunk_index,start_ordinal,end_ordinal,end_sentence_id,section_index,core_identity,recent_context) VALUES(?,?,0,?,?,?,?,?,?)")
    .run(id, buildId, ordinal, snapshotEnd, book.sentences[snapshotEnd]!.id, sentence.sectionIndex, `${name} is a traveller.`, `${name} walks.`);
};
const intro = book.sentences.findIndex((sentence) => sentence.text.includes("Katia was a traveller"));
const future = book.sentences.findIndex((sentence) => sentence.text.includes("Mordecai"));
addEntry("katia-live", "Katia", intro, one);
addEntry("mordecai-live", "Mordecai", future, last);
const reveal = book.sentences.findIndex((sentence) => sentence.text.includes("Hekla"));
sqlite.prepare("INSERT INTO guide_mentions(entry_id,build_id,sentence_id,ordinal,section_index,char_start,char_end,surface,is_first_in_section) VALUES(?,?,?,?,?,?,?,?,1)")
  .run("katia-live", buildId, book.sentences[reveal]!.id, reveal, book.sentences[reveal]!.sectionIndex, 0, 5, "Hekla");
const ask = (cookie: string, payload: object) => call(cookie, "POST", `/api/ebooks/${edition}/guide/ask`, payload);
const lookup = (payload: object) => call(admin, "POST", `/api/ebooks/${edition}/guide/lookup`, payload);
const llmCalls = () => calls.filter((call) => call.path.endsWith("/chat/completions"));

test("disabled by default, connection required, shared cache and strict mode isolation", async () => {
  let response = await ask(admin, { surface: "lantern" });
  assert.equal(response.statusCode, 403);
  assert.match(response.body, /turned off/);
  await settings({ guideLiveAiEnabled: true });
  response = await ask(admin, { surface: "lantern" });
  assert.equal(response.statusCode, 409);
  await settings({ guideProvider: "openai-compatible", guideModel: "test-model", guideKey: "secret" });
  response = await ask(admin, { surface: " Lantern ", cutoffOrdinal: one });
  assert.equal(response.statusCode, 200, response.body);
  const first = response.json();
  assert.equal(first.cached, false);
  assert.doesNotMatch(llmCalls().at(-1)!.body.messages[0].content, /Hekla|Mordecai/);
  const count = llmCalls().length;
  response = await ask(reader, { surface: "lantern", cutoffOrdinal: one });
  assert.equal(response.json().answer, first.answer);
  assert.equal(response.json().cached, true);
  assert.equal(llmCalls().length, count);
  const memberLookup = await call(reader, "POST", `/api/ebooks/${edition}/guide/lookup`, { surface: "lantern" });
  assert.equal(memberLookup.json().liveAiEnabled, true);
  assert.doesNotMatch(memberLookup.body, /jevKey|guideKey|secret|127\.0\.0\.1/);
  const concurrentBefore = llmCalls().length;
  const concurrent = await Promise.all([ask(admin, { surface: "same question" }), ask(reader, { surface: "same question" })]);
  assert.deepEqual(concurrent.map((item) => item.statusCode), [200, 200]);
  assert.equal(concurrent[0]!.json().answer, concurrent[1]!.json().answer);
  assert.equal(llmCalls().length, concurrentBefore + 1);
  await state(admin, one, "complete");
  response = await ask(admin, { surface: "other phrase", mode: "complete" });
  assert.equal(response.json().mode, "complete");
  await state(admin, one);
  const before = llmCalls().length;
  response = await ask(admin, { surface: "other phrase", mode: "complete" });
  assert.equal(response.json().mode, "spoiler_free");
  assert.equal(response.json().cached, false);
  assert.equal(llmCalls().length, before + 1);
  assert.doesNotMatch(llmCalls().at(-1)!.body.messages[0].content, /Hekla|Mordecai/);
  const futureMention = await lookup({ surface: "Hekla", sentenceId: book.sentences[reveal]!.id });
  assert.equal(futureMention.json().kind, "fallback", "a future mention cannot identify an earlier entry");
  const forgedPlace = await ask(admin, { surface: "road", sentenceId: book.sentences[reveal]!.id });
  assert.equal(forgedPlace.statusCode, 200, forgedPlace.body);
  assert.doesNotMatch(llmCalls().at(-1)!.body.messages[0].content, /Hekla|Mordecai/, "a later selected sentence is excluded from the prompt");
  const withEntry = await ask(admin, { surface: "Katia", sentenceId: book.sentences[intro]!.id });
  assert.equal(withEntry.statusCode, 200, withEntry.body);
  const prompt = llmCalls().at(-1)!.body.messages[0].content as string;
  const context = JSON.parse(prompt.slice(prompt.indexOf("\n\n") + 2));
  assert.equal(context.snapshot.name, "Katia");
  assert.doesNotMatch(prompt, /Hekla|Mordecai/);
});

test("spend cap refuses fresh generation but still permits a shared cached answer", async () => {
  await settings({ guideMonthlySpendCap: 0.000001 });
  const before = llmCalls().length;
  const refused = await ask(admin, { surface: "new subject" });
  assert.equal(refused.statusCode, 429, refused.body);
  assert.match(refused.body, /Monthly Guide spend cap reached/);
  assert.equal(llmCalls().length, before);
  assert.equal((await ask(admin, { surface: "lantern" })).json().cached, true);
  await settings({ guideMonthlySpendCap: null });
});

test("Jev choice only offers a confirmed chip, and unset or failed Jev uses conservative spelling", async () => {
  await settings({ jevKey: "jev-secret" });
  confidence = 0.79; probability = 0.99;
  let response = await lookup({ surface: "Katix" });
  assert.equal(response.json().kind, "fallback");
  assert.equal(response.json().suggestion, undefined);
  confidence = 0.9; probability = 0.84;
  response = await lookup({ surface: "Katix" });
  assert.equal(response.json().suggestion, undefined);
  probability = 0.85;
  response = await lookup({ surface: "Katix" });
  assert.equal(response.json().kind, "fallback");
  assert.equal(response.json().suggestion.entryId, "katia-live");
  const choiceCall = calls.filter((item) => item.path === "/jev" && item.body.questions.match).at(-1)!;
  assert.doesNotMatch(JSON.stringify(choiceCall.body), /Hekla|Mordecai/);
  const selected = await lookup({ surface: "Katia", entryId: "katia-live" });
  assert.equal(selected.json().kind, "entry");
  assert.equal((await lookup({ surface: "Mordeca" })).json().suggestion, undefined);
  jevStatus = 500;
  assert.equal((await lookup({ surface: "Katix" })).json().suggestion.entryId, "katia-live");
  jevStatus = 200;
  await settings({ jevKey: "" });
  assert.equal((await lookup({ surface: "Katix" })).json().suggestion.entryId, "katia-live");
});

test("slow Jev cannot hold lookup freshness or suggestions, while Ask waits for the full assessment", async () => {
  await state(admin, two);
  await settings({ jevKey: "jev-secret" });
  freshness = 0.1;
  const hold = () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    heldJev = gate;
    return () => { if (heldJev === gate) heldJev = null; release(); };
  };
  const within = async <T>(work: Promise<T>, milliseconds: number): Promise<T | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([work, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), milliseconds); })]); }
    finally { if (timer) clearTimeout(timer); }
  };
  let release = hold();
  try {
    const before = calls.length;
    const answers = await within(Promise.all([lookup({ surface: "lantern" }), lookup({ surface: "Katix" })]), 2_700);
    assert.ok(answers, "both lookups return before the held Jev replies");
    const [cached, fuzzy] = answers;
    assert.equal(cached.statusCode, 200, cached.body);
    assert.equal(cached.json().cachedAi.stale, true, "timed-out freshness falls back to intervening mentions");
    assert.ok(cached.json().cachedAi.newerMentions > 0);
    assert.equal(fuzzy.statusCode, 200, fuzzy.body);
    assert.equal(fuzzy.json().kind, "fallback");
    assert.equal(fuzzy.json().suggestion.entryId, "katia-live", "timed-out selection falls back to lexical matching");
    const queries = calls.slice(before).filter((call) => call.path === "/jev");
    assert.ok(queries.some((call) => call.body.questions.stale));
    assert.ok(queries.some((call) => call.body.questions.match));
    release();

    release = hold();
    const requested = ask(admin, { surface: "lantern" });
    assert.equal(await within(requested, 1_700), null, "Ask does not use the lookup's shorter budget");
    release();
    const result = await requested;
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().cached, true);
    assert.equal(result.json().stale, false, "Ask uses the completed Jev assessment");
  } finally {
    release();
    heldJev = null;
  }
});

test("freshness uses bounded mentions, optional Jev and refresh", async () => {
  await state(admin, two);
  await settings({ jevKey: "jev-secret" });
  freshness = 0.5;
  let response = await ask(admin, { surface: "lantern" });
  assert.equal(response.json().cached, true);
  assert.equal(response.json().stale, true);
  assert.ok(response.json().newerMentions > 0);
  freshness = 0.49;
  response = await ask(admin, { surface: "lantern" });
  assert.equal(response.json().stale, false);
  const beforeLookup = llmCalls().length;
  const readOnly = await lookup({ surface: "lantern" });
  assert.equal(readOnly.json().cachedAi.stale, false);
  assert.equal(llmCalls().length, beforeLookup, "lookup never generates an AI answer");
  jevStatus = 500;
  assert.equal((await ask(admin, { surface: "lantern" })).json().stale, true, "an unreachable Jev falls back to mention counting");
  jevStatus = 200;
  await settings({ jevKey: "" });
  assert.equal((await ask(admin, { surface: "lantern" })).json().stale, true);
  const before = llmCalls().length;
  response = await ask(admin, { surface: "lantern", refresh: true });
  assert.equal(response.json().cached, false);
  assert.equal(response.json().cutoffOrdinal, two);
  assert.equal(llmCalls().length, before + 1);
  assert.equal((await ask(admin, { surface: "lantern" })).json().stale, false);
  const refreshed = response.json().answer;
  await state(admin, one);
  const rewound = await ask(admin, { surface: "lantern" });
  assert.equal(rewound.json().cutoffOrdinal, one);
  assert.notEqual(rewound.json().answer, refreshed);
  assert.ok((sqlite.prepare("SELECT COUNT(*) AS n FROM guide_spend_log WHERE kind='jev'").get() as { n: number }).n >= 3);
});

test("preparation keeps deterministic behavior when Jev is missing or fails, and records scores when it answers", async () => {
  const chapterText = `<p>Katia walked to the town. ${filler} ${filler}</p>`;
  const other = await importBook("live-preparation", { "preface.xhtml": `<h1>Preface</h1>${chapterText}`, "one.xhtml": `<h1>Chapter 1</h1>${chapterText}` });
  await settings({ jevKey: "" });
  startGuideBuild(other);
  assert.equal(await runGuideTick(provider), "chunk");
  await settings({ jevKey: "jev-secret" });
  jevStatus = 500;
  assert.equal(await runGuideTick(provider), "ready");
  const fallback = sqlite.prepare("SELECT salience_score FROM guide_snapshots WHERE build_id=(SELECT build_id FROM guide_jobs WHERE ebook_edition_id=? ORDER BY id DESC LIMIT 1)").all(other) as { salience_score: number }[];
  assert.ok(fallback.length > 0);
  assert.ok(fallback.every((row) => row.salience_score !== 1.7));
  startGuideBuild(other);
  assert.equal(await runGuideTick(provider), "chunk", "a failed Jev triage keeps the ambiguous section");
  assert.equal(await runGuideTick(provider), "ready");
  jevStatus = 200;
  sectionChoice = "body"; confidence = 0.9; probability = 0.9;
  startGuideBuild(other);
  assert.equal(await runGuideTick(provider), "chunk");
  assert.equal(await runGuideTick(provider), "ready");
  const scored = sqlite.prepare("SELECT salience_score FROM guide_snapshots WHERE build_id=(SELECT build_id FROM guide_jobs WHERE ebook_edition_id=? ORDER BY id DESC LIMIT 1)").all(other) as { salience_score: number }[];
  assert.ok(scored.some((row) => row.salience_score === 1.7));
  assert.ok(calls.some((call) => call.path === "/jev" && call.body.questions.section));
  sectionChoice = "non_body";
  startGuideBuild(other);
  const before = llmCalls().length;
  assert.equal(await runGuideTick(provider), "chunk");
  assert.equal(llmCalls().length, before, "a confidently classified non-body section needs no writer call");
  assert.equal(await runGuideTick(provider), "ready");
});

test("offline earlier mentions respect the last known cutoff and the looked-up place", () => {
  const paragraphs = ["The lantern burned.", "The lantern flickered.", "The lantern revealed a secret.", "The lantern went out."].map((text, index) => ({ id: `0:${index}`, text, blockIndex: index, start: 0, end: text.length }));
  const sections = [{ index: 0, href: "chapter.xhtml", title: "Chapter 1", paragraphs }];
  const saved = { mode: "spoiler_free" as const, cutoffOrdinal: 1, cutoffSentenceId: "0:1", cutoffSectionIndex: 0, cutoffSectionTitle: "Chapter 1",
    currentOrdinal: 3, currentSectionIndex: 0, currentSectionTitle: "Chapter 1", cutoffPercent: 33, behindReading: true,
    sections: [{ index: 0, title: "Chapter 1", startOrdinal: 0, endOrdinal: 3 }] };
  const answer = offlineLookup(sections, { surface: "lantern", sentence: "0:3", charStart: 4, charEnd: 11 }, saved, null);
  assert.equal(answer.kind, "fallback");
  if (answer.kind !== "fallback") return;
  assert.deepEqual(answer.earlierMentions.map((mention) => mention.ordinal), [1, 0]);
  assert.doesNotMatch(JSON.stringify(answer), /secret/);
  const rewound = offlineLookup(sections, { surface: "lantern", sentence: "0:1", charStart: 4, charEnd: 11 }, saved, 0);
  assert.equal(rewound.state.cutoffOrdinal, 0);
  assert.equal(rewound.kind === "fallback" && rewound.earlierMentions.length, 1);
  const narrowed = offlineLookup(sections, { surface: "lantern", sentence: "0:3", charStart: 4, charEnd: 11 }, { ...saved, mode: "complete", cutoffOrdinal: 3 }, null, { mode: "spoiler_free", cutoffOrdinal: 1 });
  assert.equal(narrowed.state.mode, "spoiler_free");
  assert.doesNotMatch(JSON.stringify(narrowed), /secret/);
});

test("an AI answer links the Guide entries it names, and only those its lookup's cutoff shows (#955)", async () => {
  await settings({ guideLiveAiEnabled: true, guideProvider: "openai-compatible", guideModel: "test-model", guideKey: "secret" });
  await state(admin, one);
  const cache = (query: string, mode: "spoiler_free" | "complete", cutoff: number, answer: string) => sqlite
    .prepare("INSERT OR REPLACE INTO guide_live_cache(ebook_edition_id,build_id,normalized_query,mode,cutoff_ordinal,answer,model_id,mention_count,created_at) VALUES(?,?,?,?,?,?,'test-model',0,1)")
    .run(edition, buildId, query, mode, cutoff, answer);
  const katia = { id: "katia-live", canonicalName: "Katia", surfaces: ["Katia"] };
  const mordecai = { id: "mordecai-live", canonicalName: "Mordecai", surfaces: ["Mordecai"] };
  const before = llmCalls().length;

  // Words the Guide does not hold: the answer names Katia, whom the reader knows, and Mordecai, whom the book has not introduced.
  cache("stone walls", "spoiler_free", one, "Katia passes the stone walls long before Mordecai does.");
  let response = await lookup({ surface: "stone walls", cutoffOrdinal: one });
  assert.equal(response.json().kind, "fallback");
  assert.deepEqual(response.json().cachedAi.linkedEntities, [katia]);
  response = await ask(admin, { surface: "Stone  Walls", cutoffOrdinal: one });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().cached, true);
  assert.deepEqual(response.json().linkedEntities, [katia]);

  // An entry's own AI answer never links the entry to itself.
  cache("katia", "spoiler_free", one, "Katia is a traveller, and Mordecai is not yet known.");
  response = await lookup({ surface: "Katia", sentenceId: book.sentences[intro]!.id, cutoffOrdinal: one });
  assert.equal(response.json().kind, "entry");
  assert.deepEqual(response.json().cachedAi.linkedEntities, []);

  // Complete mode shows the whole book, so both are linked there.
  await state(admin, one, "complete");
  cache("stone walls", "complete", last, "Katia passes the stone walls long before Mordecai does.");
  response = await lookup({ surface: "stone walls" });
  assert.equal(response.json().state.mode, "complete");
  assert.deepEqual(response.json().cachedAi.linkedEntities, [katia, mordecai]);
  await state(admin, one);
  assert.equal(llmCalls().length, before, "every answer came from the cache");
});
