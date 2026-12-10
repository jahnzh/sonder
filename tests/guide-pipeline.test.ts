/**
 * The Guide's preparation (#934), end to end: real EPUBs imported through `POST /api/ebooks/import`, the real app
 * (`createApp` with the outbound provider and a manual background runner) and a local HTTP server standing in for an
 * OpenAI-compatible model behind the one provider seam. Every chunk's prompt is read back from that server, so the
 * prefix registry, Prompt B3 and the retries are observed as they leave Sonder; what the guards decide is read from
 * the database and the routes. Also: Activity › Now and › Server, and the Book page's Guide row, from the same answers.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-guide-pipeline-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
delete process.env.MEDIA_VOLUME_ID;
delete process.env.SONDER_GUIDE_LLM_URL;

type Mention = { surface: string; kind: string; entityId?: string | null; coreIdentity?: string | null; recentContext?: string | null };
type Call = { passage: string; registry: { id: string; name: string; kind: string; aliases: string[] }[]; retry: "meta" | "json" | null; prompt: string; authorization?: string };
const calls: Call[] = [];
/** What the stand-in model answers for one call; a number is an HTTP status, or a custom raw OpenAI response body. */
let answer: (call: Call) => Mention[] | number | { raw: Record<string, unknown> } = () => [];

const stub = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const prompt: string = body.messages[0].content;
  const start = prompt.indexOf('{"passage":');
  const payload = JSON.parse(prompt.slice(start).split("\n\n")[0]);
  const call: Call = {
    passage: payload.passage, registry: payload.registry, prompt, authorization: req.headers.authorization,
    retry: prompt.includes("Your previous answer referred") ? "meta" : prompt.includes("Reply with a single valid JSON") ? "json" : null,
  };
  calls.push(call);
  const reply = answer(call);
  if (typeof reply === "number") {
    res.writeHead(reply, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: "down" }));
  }
  res.writeHead(200, { "content-type": "application/json" });
  if ("raw" in reply) return res.end(JSON.stringify(reply.raw));
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ mentions: reply }) } }], usage: { prompt_tokens: 1000, completion_tokens: 200 }, model: "test-model" }));
});
await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
const stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/v1`;

const { createApp } = await import("../server/app.ts");
const { sqlite, db } = await import("../server/db.ts");
const s = await import("../server/schema.ts");
const { backgroundRunner } = await import("../server/background-runner.ts");
const { createGuideProvider } = await import("../server/guide-provider.ts");
const { chunkSections, PROMPT_B3 } = await import("../server/guide-extract.ts");
const { extractBook } = await import("../server/reader.ts");
const { preparedFixture } = await import("./prepared-text-fixture.ts");
const { buildNow } = await import("../src/activity-now.ts");
const { queueLine } = await import("../src/pages/activity-server-lines.ts");
const { bookModel } = await import("../src/pages/book-model.ts");

const app = await createApp({ guideProvider: createGuideProvider({ llmUrl: stubUrl }), background: { manual: true } });
const runner = backgroundRunner(app);
after(async () => {
  await app.close();
  sqlite.close();
  await new Promise<void>((resolve, reject) => stub.close((error) => (error ? reject(error) : resolve())));
});

const login = async (ip: string, payload: Record<string, string>) =>
  (await app.inject({ method: "POST", url: "/api/auth/login", headers: { "x-forwarded-for": ip }, payload })).cookies[0].value;
const admin = await login("203.0.113.90", { password: "admin-password" });
await app.inject({ method: "POST", url: "/api/users", cookies: { sonder_session: admin }, payload: { username: "reader", password: "password1" } });
const reader = await login("203.0.113.91", { username: "reader", password: "password1" });
const call = (cookie: string, method: "GET" | "POST" | "PATCH", url: string, payload: object = {}) =>
  app.inject({ method, url, cookies: { sonder_session: cookie }, ...(method === "GET" ? {} : { payload }) });

const FILLER = "The road ran on past the quiet fields and the old stone walls.";
const filler = (count: number) => Array.from({ length: count }, () => FILLER).join(" ");
const chapter = (title: string, text: string) => `<h1>${title}</h1><p>${text}</p>`;

/** Imports `epub` into a new work through the import route, as the administrator does from the Ebook page. */
async function importBook(workId: string, title: string, epub: Buffer) {
  db.insert(s.works).values({ id: workId, title, author: "Test", description: "", genre: "", year: 2026 }).run();
  const boundary = "sonder-guide";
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

// Book A: front matter, a chapter of two chunks, then two chapters of one chunk each.
const C0 = "Macedonia lay north of the mountains. Version Control Systems (VCSs) record every change to a project. The Museum of Alexandria held many scrolls. The Persians crossed the river.";
const C2 = "The Macedonians marched south from Macedonia. Scholars met at the Museum of Alexandria. The Museum was quiet at night. The Persians camped by the river. A Persian rider came at dawn. The Library stood near the harbour. The India Museum opened later. Most VCSs keep the whole history.";
const C3 = "Macedonia was cold that winter. The VCS kept every change.";
const bookA = await preparedFixture({
  chapters: {
    "copyright.xhtml": "<p>Copyright 2026 by the author. All rights reserved. No part of this book may be copied without permission from the publisher of it.</p>",
    "ch1.xhtml": chapter("One", `${C0} ${filler(75)}`),
    "ch2.xhtml": chapter("Two", `${C2} ${filler(33)}`),
    "ch3.xhtml": chapter("Three", `${C3} ${filler(37)}`),
  },
});
const bookB = await preparedFixture({
  chapters: Object.fromEntries(["one", "two", "three", "four"].map((name) => [`${name}.xhtml`, chapter(name, `Captain Rhea sailed at dawn. ${filler(37)}`)])),
});

/** The stand-in model's answers for book A, by which chunk it is asked about. */
const id = (call: Call, name: string) => call.registry.find((entry) => entry.name === name)?.id ?? null;
const answerA = (call: Call): Mention[] => {
  if (call.passage.includes("Macedonia lay north"))
    return [
      { surface: "Macedonia", kind: "place", entityId: null, coreIdentity: "Macedonia is a mountain kingdom north of Greece.", recentContext: "Macedonia lies north of the mountains." },
      { surface: "Version Control Systems (VCSs)", kind: "concept", entityId: null, coreIdentity: "Version control systems record the changes to a project.", recentContext: "They record every change." },
      { surface: "VCSs", kind: "concept", entityId: null, coreIdentity: "A short form.", recentContext: "Short form of the systems." },
      { surface: "Museum of Alexandria", kind: "place", entityId: null, coreIdentity: "The Museum of Alexandria is a house of learning.", recentContext: "It holds many scrolls." },
      { surface: "Persians", kind: "group", entityId: null, coreIdentity: "The Persians are a people of a large empire.", recentContext: "They cross the river." },
    ];
  if (call.passage.includes("marched south"))
    return [
      { surface: "Macedonians", kind: "group", entityId: id(call, "Macedonia"), coreIdentity: "The Macedonians are the people of Macedonia.", recentContext: "They march south." },
      { surface: "Macedonia", kind: "place", entityId: id(call, "Macedonia"), coreIdentity: null, recentContext: "Its army leaves it for the south." },
      { surface: "Museum", kind: "place", entityId: id(call, "Museum of Alexandria"), coreIdentity: null, recentContext: "It is quiet at night." },
      { surface: "Persian", kind: "group", entityId: id(call, "Persians"), coreIdentity: null, recentContext: "A rider of theirs comes at dawn." },
      { surface: "Library", kind: "place", entityId: null, coreIdentity: "A library.", recentContext: "It stands near the harbour." },
      { surface: "India Museum", kind: "place", entityId: id(call, "Museum of Alexandria"), coreIdentity: "The India Museum is a museum that opens later.", recentContext: "It opens later." },
      { surface: "VCSs", kind: "concept", entityId: id(call, "Version Control Systems"), coreIdentity: null, recentContext: "Most of them keep the whole history." },
    ];
  if (call.passage.includes("cold that winter"))
    return [
      { surface: "Macedonia", kind: "place", entityId: id(call, "Macedonia"), coreIdentity: null, recentContext: call.retry === "meta" ? "Macedonia is cold through the winter." : "In this passage Macedonia is cold." },
      { surface: "VCS", kind: "concept", entityId: id(call, "Version Control Systems"), coreIdentity: null, recentContext: "It keeps every change." },
    ];
  return [];
};
const answerB = (call: Call): Mention[] =>
  call.passage.includes("Captain Rhea")
    ? [{ surface: "Captain Rhea", kind: "person", entityId: id(call, "Captain Rhea"), coreIdentity: id(call, "Captain Rhea") ? null : "Captain Rhea commands a ship.", recentContext: "She sails at dawn." }]
    : [];

const job = (buildId: string) => sqlite.prepare("SELECT * FROM guide_jobs WHERE build_id=?").get(buildId) as Record<string, any>;
const jobs = (editionId: string) => sqlite.prepare("SELECT * FROM guide_jobs WHERE ebook_edition_id=? ORDER BY id").all(editionId) as Record<string, any>[];
const entries = (buildId: string) => sqlite.prepare("SELECT * FROM guide_entries WHERE build_id=? ORDER BY first_ordinal,rowid").all(buildId) as Record<string, any>[];
const status = async (editionId: string, cookie = admin) => {
  const response = await call(cookie, "GET", `/api/ebooks/${editionId}/guide/status`);
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
};
const tick = async () => assert.equal(await runner.tick("guide"), "ran");
const activity = async () => {
  const response = await call(admin, "GET", "/api/activity");
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
};
const work = async (workId: string) => (await call(admin, "GET", `/api/works/${workId}`)).json();
const count = (sql: string, ...args: unknown[]) => (sqlite.prepare(sql).get(...args) as { n: number }).n;
const monthSpent = () => (sqlite.prepare("SELECT COALESCE(SUM(estimated_cost_usd),0) AS usd FROM guide_spend_log").get() as { usd: number }).usd;

let editionA = "";
let editionB = "";

test("importing an EPUB starts no Guide; preparing is the administrator's and needs the connection", async () => {
  editionA = await importBook("work-guide-a", "Guide A", bookA);
  editionB = await importBook("work-guide-b", "Guide B", bookB);
  await tick();
  assert.equal(jobs(editionA).length + jobs(editionB).length, 0, "an import never starts a preparation");
  assert.equal(calls.length, 0);
  assert.deepEqual(await status(editionA, reader), { editionId: editionA, active: null, rebuild: null }, "any signed-in user reads the status");

  assert.equal((await call(reader, "POST", `/api/ebooks/${editionA}/guide/prepare`)).statusCode, 403);
  const unconfigured = await call(admin, "POST", `/api/ebooks/${editionA}/guide/prepare`);
  assert.equal(unconfigured.statusCode, 409, unconfigured.body);
  assert.match(unconfigured.json().error, /Settings › Connections/);
  assert.equal((await call(admin, "POST", "/api/ebooks/no-such-edition/guide/prepare")).statusCode, 404);
  assert.equal(jobs(editionA).length, 0);

  const saved = await call(admin, "PATCH", "/api/settings", { guideProvider: "openai-compatible", guideModel: "test-model", guideKey: "guide-secret" });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal((await call(reader, "POST", `/api/ebooks/${editionA}/guide/prepare`)).statusCode, 403, "still the administrator's with a connection");
  assert.equal(jobs(editionA).length, 0);
});

test("the chunker cuts body sections only, never across a section, near 500 words", async () => {
  const book = await extractBook(editionA);
  const chunks = chunkSections(book.sections);
  assert.equal(chunks.length, 4, "the copyright page is skipped; chapter one is two chunks, two and three one each");
  assert.deepEqual(chunks.map((chunk) => chunk.sectionIndex), [1, 1, 2, 3]);
  for (const chunk of chunks) {
    const section = book.sections.find((entry) => entry.index === chunk.sectionIndex)!;
    assert.ok(chunk.sentences.every((sentence) => section.paragraphs.some((paragraph) => paragraph.id === sentence.id)), "within one section");
    assert.ok(chunk.wordCount >= 400 && chunk.wordCount <= 600, `${chunk.wordCount} words`);
  }
  assert.ok(chunks.every((chunk, index) => index === 0 || chunk.startOrdinal === chunks[index - 1].endOrdinal + 1), "consecutive in the book's order");
  assert.ok(chunks[0].startOrdinal > 0, "ordinals count the front matter too");
});

test("preparing runs forward one chunk at a time, prefix-only, and each chunk is usable once committed", async () => {
  answer = answerA;
  const started = await call(admin, "POST", `/api/ebooks/${editionA}/guide/prepare`);
  assert.equal(started.statusCode, 200, started.body);
  assert.equal(started.json().active.status, "queued");
  const buildId = started.json().active.buildId as string;
  assert.equal(job(buildId).is_active, 1, "the first build is active from its start");
  const again = await call(admin, "POST", `/api/ebooks/${editionA}/guide/prepare`);
  assert.equal(again.json().started, false, "a second Prepare while it waits starts nothing");
  assert.equal(jobs(editionA).length, 1);

  const chunks = chunkSections((await extractBook(editionA)).sections);
  // Chunk 0.
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].authorization, "Bearer guide-secret", "the key goes to the provider only");
  assert.ok(calls[0].prompt.startsWith(PROMPT_B3), "Prompt B3");
  assert.match(calls[0].prompt, /unpublished manuscript/);
  assert.match(calls[0].prompt, /Never use "last" or "final"/);
  assert.deepEqual(calls[0].registry, [], "nothing is known before the first chunk");
  assert.equal(calls[0].passage, chunks[0].text);
  let read = await status(editionA);
  assert.equal(read.active.status, "preparing");
  assert.equal(read.active.completedChunks, 1);
  assert.equal(read.active.totalChunks, 4);
  assert.equal(read.active.completedEndOrdinal, chunks[0].endOrdinal);
  assert.equal(read.active.entries, 4, "Macedonia, Version Control Systems, Museum of Alexandria, Persians");

  // Activity › Now and › Server, and the Book page's row, while it prepares.
  let answerActivity = await activity();
  const item = answerActivity.items.find((entry: any) => entry.id === `guide:${buildId}`);
  assert.equal(item.state, "running");
  assert.equal(item.progress, 0.25);
  assert.equal(item.workId, "work-guide-a");
  assert.deepEqual(item.actions, ["cancel"]);
  assert.deepEqual(item.facts, { kind: "guide", status: "preparing", entries: 4, rebuild: false });
  const process = answerActivity.processes.find((entry: any) => entry.id === "guide");
  assert.equal(process.label, "Guide preparation");
  assert.equal(process.pausable, true);
  assert.equal(queueLine(process, answerActivity.items), "1 preparing");
  const now = buildNow({ activity: answerActivity, saves: [], books: [], admin: true, online: true, now: Date.now() });
  const row = now.groups.find((group) => group.id === "progress")!.rows.find((entry) => entry.workId === "work-guide-a")!;
  assert.equal(row.line, "Guide · Preparing · 25%");
  assert.equal(row.icon, "ebook");
  assert.equal(row.progress, 0.25);
  assert.deepEqual(row.button, { action: "cancel", source: "server", itemId: `guide:${buildId}` });
  let model = bookModel(await work("work-guide-a"), { admin: true, mayGet: true });
  assert.deepEqual(model.guide, { line: "Preparing · 25%", muted: false, editionId: editionA, prepare: false });

  // The pause switch holds the next chunk; switching it on again goes on from the committed one.
  assert.equal((await call(admin, "POST", "/api/activity/processes/guide/pause", { paused: true })).statusCode, 200);
  assert.equal(await runner.tick("guide"), "held");
  assert.equal(calls.length, 1);
  assert.equal((await activity()).processes.find((entry: any) => entry.id === "guide").paused, true);
  assert.equal((await call(admin, "POST", "/api/activity/processes/guide/pause", { paused: false })).statusCode, 200);

  // Chunk 1: filler; Macedonia and the rest are not in it, so none of them is shown to the model.
  await tick();
  assert.deepEqual(calls[1].registry, []);
  assert.equal((await status(editionA)).active.completedEndOrdinal, chunks[1].endOrdinal);

  // Chunk 2: only prefix entries whose name or global alias is in the chunk.
  await tick();
  assert.deepEqual(calls[2].registry.map((entry) => entry.name).sort(), ["Macedonia", "Museum of Alexandria", "Persians", "Version Control Systems"]);
  for (const shown of calls[2].registry) {
    const stored = sqlite.prepare("SELECT first_ordinal FROM guide_entries WHERE id=?").get(shown.id) as { first_ordinal: number };
    assert.ok(stored.first_ordinal < chunks[2].startOrdinal, `${shown.name} was established before the chunk`);
  }
  const vcs = calls[2].registry.find((entry) => entry.name === "Version Control Systems")!;
  assert.deepEqual(vcs.aliases.sort(), ["VCS", "VCSs"]);

  // Chunk 3: a card that refers to the passage is asked again once, and the clean rewrite is stored.
  await tick();
  assert.deepEqual(calls[3].registry.map((entry) => entry.name).sort(), ["Macedonia", "Version Control Systems"], "the acronym alias VCS matches, Macedonians does not");
  assert.equal(calls[4].retry, "meta");
  assert.equal(calls.length, 5);
  read = await status(editionA);
  assert.equal(read.active.status, "ready");
  assert.equal(read.active.completedChunks, 4);
  assert.equal(read.active.completedEndOrdinal, chunks[3].endOrdinal);
  const snapshots = sqlite.prepare("SELECT s.recent_context AS recent FROM guide_snapshots s JOIN guide_entries e ON e.id=s.entry_id WHERE e.canonical_name='Macedonia' ORDER BY s.chunk_index").all() as { recent: string }[];
  assert.deepEqual(snapshots.map((row) => row.recent), ["Macedonia lies north of the mountains.", "Its army leaves it for the south.", "Macedonia is cold through the winter."]);

  // The spend of every call, retries included, is in the ledger and on the job.
  assert.equal(job(buildId).input_tokens, 5000);
  assert.equal(job(buildId).output_tokens, 1000);
  assert.ok(Math.abs(job(buildId).estimated_cost_usd - 0.05) < 1e-9, String(job(buildId).estimated_cost_usd));
  assert.ok(Math.abs(monthSpent() - 0.05) < 1e-9);

  answerActivity = await activity();
  const done = answerActivity.items.find((entry: any) => entry.id === `guide:${buildId}`);
  assert.equal(done.state, "done");
  const finished = buildNow({ activity: answerActivity, saves: [], books: [], admin: true, online: true, now: Date.now() })
    .groups.find((group) => group.id === "finished")!.rows.find((entry) => entry.workId === "work-guide-a")!;
  assert.equal(finished.line, `Guide ready · ${read.active.entries} entries`);
  model = bookModel(await work("work-guide-a"), { admin: true, mayGet: true });
  assert.deepEqual(model.guide, { line: `Ready · ${read.active.entries} entries`, muted: false, editionId: editionA, prepare: false });
  assert.equal(bookModel(await work("work-guide-b"), { admin: true, mayGet: true }).guide.line, "Not prepared");
  assert.equal(bookModel(await work("work-guide-b"), { admin: true, mayGet: true }).guide.prepare, true, "the administrator is offered Prepare");
  assert.equal(bookModel(await work("work-guide-b"), { admin: false, mayGet: true }).guide.prepare, false, "preparing the Guide stays the administrator's (#966)");
});

test("guard 1: a parenthesized acronym and its full name are one entry", () => {
  const buildId = jobs(editionA)[0].build_id as string;
  const named = entries(buildId).filter((entry) => /version control|vcs/i.test(entry.canonical_name));
  assert.deepEqual(named.map((entry) => entry.canonical_name), ["Version Control Systems"], "the (VCSs) suffix is stripped and VCSs folded in");
  const aliases = sqlite.prepare("SELECT surface,is_global_match AS global,source FROM guide_aliases WHERE entry_id=? ORDER BY id").all(named[0].id);
  assert.deepEqual(aliases, [{ surface: "VCSs", global: 1, source: "acronym_linker" }, { surface: "VCS", global: 1, source: "acronym_linker" }]);
  const mentions = sqlite.prepare("SELECT surface FROM guide_mentions WHERE entry_id=? ORDER BY ordinal,char_start").all(named[0].id) as { surface: string }[];
  assert.deepEqual(mentions.map((row) => row.surface), ["Version Control Systems", "VCSs", "VCSs", "VCS"]);
});

test("guard 2: generic single words never become global match strings", () => {
  const buildId = jobs(editionA)[0].build_id as string;
  const names = entries(buildId).map((entry) => entry.canonical_name);
  for (const word of ["Museum", "Library", "Persian"]) assert.ok(!names.includes(word), `no entry named ${word}`);
  const global = sqlite.prepare("SELECT normalized_surface AS surface FROM guide_aliases WHERE build_id=? AND is_global_match=1").all(buildId) as { surface: string }[];
  for (const word of ["museum", "library", "persian"]) assert.ok(!global.some((row) => row.surface === word), `${word} is no global alias`);
  const local = sqlite.prepare("SELECT a.surface,e.canonical_name AS entry FROM guide_aliases a JOIN guide_entries e ON e.id=a.entry_id WHERE a.build_id=? AND a.is_global_match=0 ORDER BY a.id").all(buildId);
  assert.deepEqual(local, [{ surface: "Museum", entry: "Museum of Alexandria" }, { surface: "Persian", entry: "Persians" }], "kept as local mentions only");
  const museumMention = sqlite.prepare("SELECT m.* FROM guide_mentions m JOIN guide_entries e ON e.id=m.entry_id WHERE e.canonical_name='Museum of Alexandria' AND m.surface='Museum'").get() as Record<string, any>;
  assert.ok(museumMention, "the bare word is recorded as a mention of its entry in the chunk it was linked in");
  // A qualifier conflict is another entry: India Museum is not the Museum of Alexandria.
  assert.ok(names.includes("India Museum"));
  assert.ok(!sqlite.prepare("SELECT 1 FROM guide_aliases WHERE build_id=? AND normalized_surface='india museum'").get(buildId));
});

test("guard 3: a place and its people are never merged", () => {
  const buildId = jobs(editionA)[0].build_id as string;
  const rows = entries(buildId).filter((entry) => /^Macedonia/.test(entry.canonical_name)).map((entry) => [entry.canonical_name, entry.kind]);
  assert.deepEqual(rows, [["Macedonia", "place"], ["Macedonians", "group"]]);
  const macedonia = entries(buildId).find((entry) => entry.canonical_name === "Macedonia")!;
  assert.equal(count("SELECT COUNT(*) AS n FROM guide_aliases WHERE entry_id=?", macedonia.id), 0, "Macedonians is no alias of Macedonia");
  // Mentions: literal offsets in their sentence, the first of each section, and the gap in sections.
  const mentions = sqlite.prepare("SELECT * FROM guide_mentions WHERE entry_id=? ORDER BY ordinal").all(macedonia.id) as Record<string, any>[];
  assert.deepEqual(mentions.map((row) => [row.section_index, row.is_first_in_section, row.sections_since_prior]), [[1, 1, null], [2, 1, 1], [3, 1, 1]]);
  for (const row of mentions) assert.equal(row.surface, "Macedonia");
  const macedonians = entries(buildId).find((entry) => entry.canonical_name === "Macedonians")!;
  const mention = sqlite.prepare("SELECT * FROM guide_mentions WHERE entry_id=?").get(macedonians.id) as Record<string, any>;
  assert.equal(mention.surface, "Macedonians");
  assert.equal(mention.char_start, 4);
  assert.equal(mention.char_end, 15);
  assert.equal(macedonians.first_sentence_id, mention.sentence_id);
});

test("the monthly spend cap stops preparing and keeps the committed chunks; Resume goes on", async () => {
  answer = answerB;
  const before = calls.length;
  // Two calls of $0.01 fit under the cap; the third chunk is refused.
  assert.equal((await call(admin, "PATCH", "/api/settings", { guideMonthlySpendCap: monthSpent() + 0.015 })).statusCode, 200);
  const started = await call(admin, "POST", `/api/ebooks/${editionB}/guide/prepare`);
  const buildId = started.json().active.buildId as string;
  await tick();
  await tick();
  await tick();
  assert.equal(calls.length - before, 2, "no call once the cap is reached");
  const read = await status(editionB);
  assert.equal(read.active.status, "stopped");
  assert.equal(read.active.completedChunks, 2);
  assert.equal(read.active.entries, 1, "Captain Rhea stays");
  assert.match(read.active.error, /monthly spend cap of \$0\.0\d is reached/);
  assert.equal(count("SELECT COUNT(*) AS n FROM guide_snapshots WHERE build_id=?", buildId), 2);

  const answerActivity = await activity();
  const item = answerActivity.items.find((entry: any) => entry.id === `guide:${buildId}`);
  assert.equal(item.state, "paused");
  assert.deepEqual(item.actions, ["resume", "cancel"]);
  const row = buildNow({ activity: answerActivity, saves: [], books: [], admin: true, online: true, now: Date.now() })
    .groups.flatMap((group) => group.rows).find((entry) => entry.workId === "work-guide-b")!;
  assert.match(row.line, /^Guide · Stopped · The monthly spend cap/);
  assert.equal(row.button?.action, "resume");
  assert.equal(bookModel(await work("work-guide-b"), { admin: true, mayGet: true }).guide.line, "Stopped");

  // Resume with the cap still reached stops again without a call; with it raised, the build finishes.
  assert.equal((await call(admin, "POST", "/api/activity/items/resume", { id: `guide:${buildId}` })).statusCode, 200);
  await tick();
  assert.equal(job(buildId).status, "stopped");
  assert.equal(calls.length - before, 2);
  assert.equal((await call(admin, "PATCH", "/api/settings", { guideMonthlySpendCap: null })).statusCode, 200);
  assert.equal((await call(admin, "POST", "/api/activity/items/resume", { id: `guide:${buildId}` })).statusCode, 200);
  assert.equal(job(buildId).status, "queued");
  await tick();
  await tick();
  assert.equal(job(buildId).status, "ready");
  assert.equal(job(buildId).completed_chunks, 4);
  assert.equal(calls.length - before, 4, "it went on from the committed chunks, none was asked twice");
  assert.equal(count("SELECT COUNT(*) AS n FROM guide_entries WHERE build_id=?", buildId), 1);
  assert.equal((await call(admin, "POST", "/api/activity/items/resume", { id: `guide:${buildId}` })).statusCode, 409, "a ready Guide is not resumed");
});

test("Prepare again keeps the ready Guide until the new build is ready; a cancelled or failed rebuild leaves it", async () => {
  answer = answerA;
  const [first] = jobs(editionA);
  const firstEntries = entries(first.build_id).length;
  const readable = () => count("SELECT COUNT(*) AS n FROM guide_entries WHERE build_id=?", first.build_id);

  // A rebuild that is cancelled.
  let response = await call(admin, "POST", `/api/ebooks/${editionA}/guide/prepare`);
  assert.equal(response.statusCode, 200, response.body);
  const cancelled = response.json().rebuild.buildId as string;
  assert.equal(response.json().active.buildId, first.build_id);
  assert.equal(job(cancelled).is_active, 0, "a rebuild is not active while it runs");
  await tick();
  let read = await status(editionA);
  assert.equal(read.active.status, "ready");
  assert.equal(read.active.entries, firstEntries);
  assert.equal(read.rebuild.status, "preparing");
  assert.equal(read.rebuild.completedChunks, 1);
  assert.equal(bookModel(await work("work-guide-a"), { admin: true, mayGet: true }).guide.line, `Ready · ${firstEntries} entries`, "the row keeps the ready Guide");
  const answerActivity = await activity();
  assert.equal(answerActivity.items.find((entry: any) => entry.id === `guide:${cancelled}`).facts.rebuild, true);
  assert.equal((await call(reader, "POST", `/api/ebooks/${editionA}/guide/cancel`)).statusCode, 403);
  response = await call(admin, "POST", `/api/ebooks/${editionA}/guide/cancel`);
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(job(cancelled).status, "cancelled");
  assert.equal(entries(cancelled).length, 0, "the cancelled rebuild's rows go");
  assert.equal(readable(), firstEntries, "the ready Guide is intact");
  assert.equal((await status(editionA)).rebuild, null);
  assert.equal((await call(admin, "POST", `/api/ebooks/${editionA}/guide/cancel`)).statusCode, 409, "nothing left to cancel");

  // A rebuild whose provider fails on its second chunk.
  response = await call(admin, "POST", `/api/ebooks/${editionA}/guide/prepare`);
  const failing = response.json().rebuild.buildId as string;
  assert.notEqual(failing, cancelled, "a cancelled build is not resumed");
  await tick();
  answer = () => 500;
  await tick();
  assert.equal(job(failing).status, "failed");
  assert.match(job(failing).error, /The Guide model failed: The provider returned HTTP 500/);
  assert.equal(job(failing).completed_chunks, 1);
  read = await status(editionA);
  assert.equal(read.active.buildId, first.build_id);
  assert.equal(read.active.status, "ready");
  assert.equal(readable(), firstEntries);
  assert.equal((await activity()).items.find((entry: any) => entry.id === `guide:${failing}`).state, "failed");

  // Prepare again resumes it from its committed chunk, and once ready it replaces the old Guide in one step.
  answer = answerA;
  response = await call(admin, "POST", `/api/ebooks/${editionA}/guide/prepare`);
  assert.equal(response.json().rebuild.buildId, failing);
  await tick();
  await tick();
  assert.equal(job(failing).status, "preparing");
  assert.equal((await status(editionA)).active.buildId, first.build_id, "not active before its last chunk");
  await tick();
  read = await status(editionA);
  assert.equal(read.active.buildId, failing);
  assert.equal(read.active.status, "ready");
  assert.equal(read.active.entries, firstEntries, "the same book gives the same Guide");
  assert.equal(read.rebuild, null);
  assert.equal(job(first.build_id).is_active, 0);
  assert.equal(readable(), 0, "the replaced Guide's rows are removed");
  assert.equal(count("SELECT COUNT(*) AS n FROM guide_jobs WHERE ebook_edition_id=? AND is_active=1", editionA), 1);
});

test("a build cancelled while its chunk's call runs commits nothing of that chunk, and its spend is kept", async () => {
  const bookC = await preparedFixture({ chapters: { "one.xhtml": chapter("One", `Captain Rhea sailed alone. ${filler(38)}`), "two.xhtml": chapter("Two", filler(38)) } });
  const editionC = await importBook("work-guide-c", "Guide C", bookC);
  assert.notEqual(editionC, editionB);
  const started = await call(admin, "POST", `/api/ebooks/${editionC}/guide/prepare`);
  const buildId = started.json().active.buildId as string;
  const spent = monthSpent();
  answer = (asked) => {
    // The administrator cancels from Activity while the model is still answering.
    sqlite.prepare("UPDATE guide_jobs SET status='cancelled' WHERE build_id=?").run(buildId);
    return answerB(asked);
  };
  await tick();
  assert.equal(job(buildId).status, "cancelled");
  assert.equal(job(buildId).completed_chunks, 0);
  assert.equal(entries(buildId).length, 0, "the answer that came after the cancel is not written");
  assert.ok(Math.abs(monthSpent() - spent - 0.01) < 1e-9, "the call was paid for, so it counts toward the cap");
  answer = answerB;
  assert.equal(await runner.tick("guide"), "ran");
  assert.equal(job(buildId).completed_chunks, 0, "a cancelled build is not picked up again");
  const item = (await activity()).items.find((entry: any) => entry.id === `guide:${buildId}`);
  assert.equal(item.state, "done");
  assert.deepEqual(item.actions, []);
  assert.equal((await call(admin, "POST", "/api/activity/items/cancel", { id: `guide:${buildId}` })).statusCode, 409);
});

test("guard 2 for concepts and terms: an entry named System or Commit is never a global match string (ADR 0009)", async () => {
  const bookD = await preparedFixture({
    chapters: {
      "one.xhtml": chapter("One", `A commit records a snapshot of the project. The system stores every snapshot. ${filler(37)}`),
      "two.xhtml": chapter("Two", `Each commit points to its parent. The system is fast. ${filler(37)}`),
    },
  });
  const editionD = await importBook("work-guide-d", "Guide D", bookD);
  answer = (asked) => [
    { surface: "Commit", kind: "concept", entityId: null, coreIdentity: "A commit is a recorded snapshot of a project.", recentContext: asked.passage.includes("parent") ? "It points to its parent." : "It records a snapshot." },
    { surface: "System", kind: "term", entityId: null, coreIdentity: "The system stores snapshots.", recentContext: "It stores every snapshot." },
  ];
  const buildId = (await call(admin, "POST", `/api/ebooks/${editionD}/guide/prepare`)).json().active.buildId as string;
  const before = calls.length;
  await tick();
  await tick();
  assert.equal(job(buildId).status, "ready");
  assert.deepEqual(calls[before + 1].registry, [], "a generic name does not match the next chunk, so it is not shown to the model");
  assert.deepEqual(entries(buildId).map((entry) => [entry.canonical_name, entry.kind]), [["Commit", "concept"], ["System", "term"]], "one entry each, not one per chunk");
  const aliases = sqlite.prepare("SELECT surface,is_global_match AS global FROM guide_aliases WHERE build_id=? ORDER BY id").all(buildId);
  assert.deepEqual(aliases, [{ surface: "Commit", global: 0 }, { surface: "System", global: 0 }], "kept as local-only aliases");
  // Each chunk records its uses as mentions of the one entry, as local mentions.
  const mentions = sqlite.prepare("SELECT e.canonical_name AS name,m.surface FROM guide_mentions m JOIN guide_entries e ON e.id=m.entry_id WHERE m.build_id=? ORDER BY m.ordinal").all(buildId);
  assert.deepEqual(mentions, [{ name: "Commit", surface: "commit" }, { name: "System", surface: "system" }, { name: "Commit", surface: "commit" }, { name: "System", surface: "system" }]);
});

test("removing an edition removes its Guide; its spend stays in the ledger", async () => {
  const editionD = (sqlite.prepare("SELECT id FROM ebook_editions WHERE work_id='work-guide-d'").get() as { id: string }).id;
  const buildIds = jobs(editionD).map((row) => row.build_id as string);
  assert.ok(buildIds.length > 0 && entries(buildIds[0]).length > 0);
  const spent = monthSpent();
  const ledger = count("SELECT COUNT(*) AS n FROM guide_spend_log WHERE ebook_edition_id=?", editionD);
  assert.ok(ledger > 0);
  sqlite.prepare("DELETE FROM work_ebook_set_members WHERE ebook_id=?").run(editionD);
  sqlite.prepare("DELETE FROM ebook_editions WHERE id=?").run(editionD);
  assert.equal(jobs(editionD).length, 0);
  for (const table of ["guide_entries", "guide_aliases", "guide_snapshots", "guide_mentions"])
    assert.equal(count(`SELECT COUNT(*) AS n FROM ${table} WHERE build_id=?`, buildIds[0]), 0, table);
  assert.ok(Math.abs(monthSpent() - spent) < 1e-9, "what was paid still counts toward the cap");
  assert.equal(count("SELECT COUNT(*) AS n FROM guide_spend_log WHERE ebook_edition_id IS NULL"), ledger);
});

test("a single transient 502 during extraction retries once and commits the chunk", async () => {
  const bookE = await preparedFixture({ chapters: { "one.xhtml": chapter("One", `Captain Rhea sailed again. ${filler(38)}`) } });
  const editionE = await importBook("work-guide-e", "Guide E", bookE);
  let failures = 0;
  answer = (asked) => (++failures === 1 ? 502 : answerB(asked));
  const started = await call(admin, "POST", `/api/ebooks/${editionE}/guide/prepare`);
  const buildId = started.json().active.buildId as string;
  await tick();
  assert.equal(failures, 2);
  assert.equal(job(buildId).status, "ready");
  assert.equal(job(buildId).completed_chunks, 1);
  assert.equal(entries(buildId).length, 1);
});

test("transient empty text retries once, while exhausted reasoning budget does not retry and still records spend (#953)", async () => {
  // 1. Transient empty text with finish_reason=stop retries once and commits.
  const bookF = await preparedFixture({ chapters: { "one.xhtml": chapter("One", `Captain Rhea returned safely. ${filler(38)}`) } });
  const editionF = await importBook("work-guide-f", "Guide F", bookF);
  let attempts = 0;
  answer = (asked) =>
    ++attempts === 1
      ? { raw: { choices: [{ finish_reason: "stop", message: { content: "" } }], usage: { prompt_tokens: 500, completion_tokens: 10 }, model: "test-model" } }
      : answerB(asked);
  const buildF = (await call(admin, "POST", `/api/ebooks/${editionF}/guide/prepare`)).json().active.buildId as string;
  await tick();
  assert.equal(attempts, 2);
  assert.equal(job(buildF).status, "ready");
  assert.equal(job(buildF).input_tokens, 1500, "partial tokens from the failed empty attempt are accounted for");

  // 2. Exhausted reasoning budget (after provider-level max_tokens expansion) is NOT retried by extractChunk and logs spend.
  const bookG = await preparedFixture({ chapters: { "one.xhtml": chapter("One", `Captain Rhea anchored in harbor. ${filler(38)}`) } });
  const editionG = await importBook("work-guide-g", "Guide G", bookG);
  let exhaustedCalls = 0;
  answer = () => {
    exhaustedCalls++;
    return {
      raw: {
        choices: [{ finish_reason: "length", message: { content: null } }],
        usage: { prompt_tokens: 600, completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 8192 } },
        model: "test-model",
      },
    };
  };
  const spentBefore = monthSpent();
  const buildG = (await call(admin, "POST", `/api/ebooks/${editionG}/guide/prepare`)).json().active.buildId as string;
  await tick();
  // Provider makes 2 calls (8192 -> 16384), extractChunk does NOT retry again (would be 4 calls if treated as transient).
  assert.equal(exhaustedCalls, 2);
  assert.equal(job(buildG).status, "failed");
  assert.match(job(buildG).error, /used its whole output budget on reasoning/);
  assert.ok(monthSpent() > spentBefore, "billed reasoning tokens on failure are still logged to spend ledger");
});
