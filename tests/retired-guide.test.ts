import assert from "node:assert/strict";
import { test } from "node:test";
import { earlierMentions } from "../src/lookup-card-model.ts";
import { cleanReaderAppearance, removeGuideSummaries, retiredGuideKey } from "../src/retired-guide.ts";
import { appearanceSchema } from "../src/appearance.ts";

test("only Guide bundles and state are retired, including older account and fingerprint keys", () => {
  for (const key of ["guide-bundle:one", "guide-state:one", "sonder-user-42:guide-state:two:fingerprint"]) {
    assert.equal(retiredGuideKey(key), true, key);
  }
  for (const key of ["reader-file:guide-bundle:one", "reader-book:two", "reader-position:one", "guide", "guide-stateful:one", "device-save:one"]) {
    assert.equal(retiredGuideKey(key), false, key);
  }
  const work = { workId: "one", ebooks: [{ id: "epub", guide: { active: null }, reading: 0.3 }, { id: "pdf" }], readingSync: [{ id: 1 }] };
  assert.equal(removeGuideSummaries(work), true);
  assert.deepEqual(work, { workId: "one", ebooks: [{ id: "epub", reading: 0.3 }, { id: "pdf" }], readingSync: [{ id: 1 }] });
  assert.equal(removeGuideSummaries(work), false);
});

test("retiring highlights preserves other reader choices for every account and ignores stale saves", () => {
  const appearance = { reader: { termHighlights: "smart", mode: "scroll" }, speed: 1.5 };
  const keys = ["sonder-appearance", "sonder-user-3:sonder-appearance", "unrelated:sonder-appearance"];
  const rows = new Map(keys.map((key) => [key, JSON.stringify(appearance)]));
  cleanReaderAppearance({
    length: rows.size,
    key: (index: number) => keys[index] ?? null,
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => rows.set(key, value),
  });
  for (const key of keys.slice(0, 2)) assert.deepEqual(JSON.parse(rows.get(key)!), { reader: { mode: "scroll" }, speed: 1.5 });
  assert.equal(rows.get(keys[2]!), JSON.stringify(appearance));
  assert.equal("termHighlights" in appearanceSchema.parse(appearance).reader, false);
});

test("lookup lists the five nearest literal mentions before the selection and never scans forward", () => {
  const section = (index: number, texts: string[]) => ({
    index, href: "", title: String(index),
    paragraphs: texts.map((text, i) => ({ id: index + "-" + i, text, blockIndex: i, start: 0, end: text.length })),
  });
  const sections = [section(1, Array(6).fill("O'Brien walked.")), section(2, ["O’BRIEN ran.", "O’Briens", "O’Brien’s", "O'Brien left."])];
  const request = { sentence: "2-2", surface: "O’Brien’s", charStart: 0, charEnd: 9 };
  assert.deepEqual(earlierMentions(sections, request).map((p) => p.sentenceId), ["2-0", "1-5", "1-4", "1-3", "1-2"]);
  assert.deepEqual(earlierMentions(sections, { ...request, sentence: "unknown" }), []);
  assert.deepEqual(earlierMentions(sections, { ...request, surface: "O'Brien  walked." }).map((p) => p.sentenceId), ["1-5", "1-4", "1-3", "1-2", "1-1"]);
});
