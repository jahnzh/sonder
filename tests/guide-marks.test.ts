// Term highlights (#937): the Appearance choice, and which mentions the text band marks under Off, Smart (the
// smart-gap5 rule) and All, never past the knowledge cutoff in spoiler-free mode.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appearanceSchema, defaultAppearance, keepTermHighlights } from "../src/appearance.ts";
import { locateSurface, markLimit, selectTermMarks, withoutOverlaps, type MarkState } from "../src/guide-marks.ts";
import type { GuideBundle } from "../src/guide-types.ts";

test("Term highlights is Smart by default and keeps Off, Smart or All; an older client's save keeps the stored choice", () => {
  assert.equal(defaultAppearance.reader.termHighlights, "smart");
  assert.equal(appearanceSchema.parse({ reader: {} }).reader.termHighlights, "smart");
  for (const choice of ["off", "smart", "all"] as const) {
    const saved = appearanceSchema.parse({ reader: { termHighlights: choice } });
    assert.equal(saved.reader.termHighlights, choice);
    // A save and a read again keep it, as the server stores the parsed value.
    assert.equal(appearanceSchema.parse(JSON.parse(JSON.stringify(saved))).reader.termHighlights, choice);
  }
  assert.throws(() => appearanceSchema.parse({ reader: { termHighlights: "some" } }));
  const stored = appearanceSchema.parse({ reader: { termHighlights: "off" } });
  const older = { reader: { size: 20 } };
  assert.equal(keepTermHighlights(appearanceSchema.parse(older), older, stored).reader.termHighlights, "off");
  const newer = { reader: { termHighlights: "all" } };
  assert.equal(keepTermHighlights(appearanceSchema.parse(newer), newer, stored).reader.termHighlights, "all");
});

// Five sections of ten sentences each; s<ordinal> is a sentence's id.
const sections = [0, 1, 2, 3, 4, 5, 6].map((index) => ({ index, title: `Chapter ${index + 1}`, startOrdinal: index * 10, endOrdinal: index * 10 + 9, body: true }));
const entry = (id: string, name: string, firstOrdinal: number) => ({ id, canonicalName: name, kind: "person", firstOrdinal, firstSentenceId: `s${firstOrdinal}`, firstSection: Math.floor(firstOrdinal / 10) });
const snapshot = (entryId: string, endOrdinal: number) => ({
  entryId, chunkIndex: Math.floor(endOrdinal / 10), startOrdinal: endOrdinal - 9, endOrdinal, endSentenceId: `s${endOrdinal}`, sectionIndex: Math.floor(endOrdinal / 10),
  coreIdentity: `${entryId} at ${endOrdinal}`, recentContext: "", dontConfuseWith: [], salienceScore: 1,
});
type Mention = GuideBundle["mentions"][number];
const mention = (entryId: string, ordinal: number, surface: string, first: boolean, since: number | null, salience = 1, charStart = 0): Mention => ({
  entryId, sentenceId: `s${ordinal}`, ordinal, sectionIndex: Math.floor(ordinal / 10), charStart, charEnd: charStart + surface.length, surface,
  isFirstInSection: first, sectionsSincePrior: since, salienceScore: salience,
});
const bundle: GuideBundle = {
  editionId: "e", buildId: "b", status: "ready", completedEndOrdinal: 69, completedChunks: 7, totalChunks: 7, modelId: null, updatedAt: 1, sentenceCount: 70,
  sections,
  entries: [entry("ann", "Ann", 1), entry("bo", "Bo", 2), entry("cy", "Cy", 25), entry("dee", "Dee", 3)],
  aliases: [
    { entryId: "ann", surface: "Ann", normalizedSurface: "ann", firstOrdinal: 1, isGlobalMatch: true },
    { entryId: "ann", surface: "the Queen", normalizedSurface: "the queen", firstOrdinal: 31, isGlobalMatch: true },
  ],
  // Dee has no snapshot until 59: the Guide does not show it before.
  snapshots: [snapshot("ann", 9), snapshot("bo", 9), snapshot("cy", 29), snapshot("dee", 59)],
  mentions: [
    mention("ann", 1, "Ann", true, null), mention("ann", 4, "Ann", false, 0),
    mention("bo", 2, "Bo", true, null), mention("dee", 3, "Dee", true, null),
    // Section 2: Ann back after one section (not Smart), Bo with a high salience (Smart).
    mention("ann", 11, "Ann", true, 1), mention("bo", 12, "Bo", true, 1, 1.5),
    mention("cy", 25, "Cy", true, null),
    // Section 4: Ann by an alias revealed at 31.
    mention("ann", 31, "the Queen", true, 2),
    // Section 6: Ann back after five sections (Smart), Bo after four (not Smart).
    mention("ann", 61, "Ann", true, 5), mention("bo", 62, "Bo", true, 4),
  ],
};
const ids = (marks: Map<string, { entryId: string }[]>) => [...marks].flatMap(([sentence, list]) => list.map((mark) => `${mark.entryId}@${sentence}`)).sort();
const complete: MarkState = { mode: "complete", cutoffOrdinal: 0, currentOrdinal: 0 };

test("Off marks nothing; All marks each first mention in a section; Smart only new, long-absent or salient ones", () => {
  assert.equal(selectTermMarks(bundle, complete, "off").size, 0);
  assert.equal(selectTermMarks(null, complete, "all").size, 0);
  assert.deepEqual(ids(selectTermMarks(bundle, complete, "all")), [
    "ann@s1", "ann@s11", "ann@s31", "ann@s61", "bo@s12", "bo@s2", "bo@s62", "cy@s25", "dee@s3",
  ].sort());
  assert.deepEqual(ids(selectTermMarks(bundle, complete, "smart")), ["ann@s1", "ann@s61", "bo@s12", "bo@s2", "cy@s25", "dee@s3"].sort());
});

test("spoiler-free: nothing after the cutoff or the position, no entry the Guide does not show yet, no alias not revealed", () => {
  const at = (cutoffOrdinal: number, currentOrdinal = 69): MarkState => ({ mode: "spoiler_free", cutoffOrdinal, currentOrdinal });
  // At 20: Cy (introduced at 25) and Dee (no snapshot until 59) are not marked, nor anything after 20.
  assert.deepEqual(ids(selectTermMarks(bundle, at(20), "all")), ["ann@s1", "ann@s11", "bo@s12", "bo@s2"]);
  // The cutoff is never above the reader's position.
  assert.deepEqual(ids(selectTermMarks(bundle, at(69, 5), "all")), []);
  assert.equal(markLimit(bundle, at(69, 5)), 5);
  // At 9 the entries' snapshots end at 9: Ann and Bo; Bo's mention at 12 is after it.
  assert.deepEqual(ids(selectTermMarks(bundle, at(9), "all")), ["ann@s1", "bo@s2"]);
  // At 30 "the Queen" is not revealed yet (31), and its mention (31) is past the cutoff anyway; at 40 it is both.
  assert.ok(!ids(selectTermMarks(bundle, at(30), "all")).includes("ann@s31"));
  assert.ok(ids(selectTermMarks(bundle, at(40), "all")).includes("ann@s31"));
  // An alias revealed after a mention by it (a hand-made row) still hides that mention.
  const late = { ...bundle, aliases: [...bundle.aliases.slice(0, 1), { ...bundle.aliases[1]!, firstOrdinal: 50 }] };
  assert.ok(!ids(selectTermMarks(late, at(40), "all")).includes("ann@s31"));
  // A Guide still being prepared is read only as far as its committed chunks.
  const partial = { ...bundle, status: "preparing" as const, completedEndOrdinal: 9 };
  assert.deepEqual(ids(selectTermMarks(partial, at(69), "all")), ["ann@s1", "bo@s2"]);
  // No cutoff (a state before the book's first sentence): nothing.
  assert.equal(selectTermMarks(bundle, { mode: "spoiler_free", cutoffOrdinal: -1, currentOrdinal: 10 }, "all").size, 0);
});

test("marks in one sentence never overlap: the earlier, then the longer, wins", () => {
  const spans = [
    { charStart: 4, charEnd: 9 }, { charStart: 0, charEnd: 3 }, { charStart: 0, charEnd: 6 }, { charStart: 10, charEnd: 14 }, { charStart: 12, charEnd: 20 },
  ];
  assert.deepEqual(withoutOverlaps(spans), [{ charStart: 0, charEnd: 6 }, { charStart: 10, charEnd: 14 }]);
  const crowded = {
    ...bundle,
    entries: [...bundle.entries, entry("annie", "Ann Lee", 1)],
    snapshots: [...bundle.snapshots, snapshot("annie", 9)],
    mentions: [...bundle.mentions, mention("annie", 1, "Ann Lee", true, null)],
  };
  assert.deepEqual(selectTermMarks(crowded, complete, "all").get("s1")!.map((mark) => mark.entryId), ["annie"]);
});

test("a mention's words are found in the page's text near their stored place, as whole words in any case", () => {
  assert.deepEqual(locateSurface("Ann met ann and Annie.", "Ann", 8), { start: 8, end: 11 });
  assert.deepEqual(locateSurface("Ann met ann and Annie.", "Ann", 0), { start: 0, end: 3 });
  assert.equal(locateSurface("Annie.", "Ann", 0), null);
  // A space more or less than the server's text, and a typographic apostrophe.
  assert.deepEqual(locateSurface("  The  old   river’s bank", "old river's", 4), { start: 7, end: 20 });
  assert.equal(locateSurface("anything", "", 0), null);
});
