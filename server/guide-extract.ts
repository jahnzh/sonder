/**
 * The Guide's extraction of one 500-word chunk (#934, ADR 0008 and 0009), without the database: the chunker over the
 * book's sentences, Prompt B3, and the resolution of what the model proposes against the server-owned prefix registry
 * with the three deterministic guards (parenthesized-acronym linking, the generic single-word alias guard and
 * kind-safe resolution). Ported from the Phase 1 E6 prototype (`artifacts/reading-assist-phase1/e6/run-e6.mjs`).
 *
 * `server/guide-jobs.ts` reads the registry, calls the provider and writes what `resolveChunk` returns in one
 * transaction. Nothing here invents an entry id: new entries carry a `key` the caller turns into a stored id.
 */
import type { ReaderSection } from "../src/reading-types.ts";

export const GUIDE_CHUNK_WORDS = 500;
export const PROMPT_VERSION = "b3-1";
/** New entries one chunk may add (E6): the rest of what the model proposes is dropped. */
export const NEW_ENTRIES_PER_CHUNK = 15;

export const GUIDE_KINDS = ["person", "place", "group", "concept", "term", "event", "object", "other"] as const;
export type GuideKind = (typeof GUIDE_KINDS)[number];

export type GuideSentence = { id: string; ordinal: number; text: string; wordCount: number };
export type GuideChunk = {
  index: number;
  sectionIndex: number;
  /** The section's place among the body sections, for the gap between two mentions. */
  bodyPosition: number;
  startOrdinal: number;
  endOrdinal: number;
  startSentenceId: string;
  endSentenceId: string;
  wordCount: number;
  sentences: GuideSentence[];
  text: string;
};

// ---------------------------------------------------------------- body sections and the chunker

/**
 * Front and back matter by its whole title (copyright, contents, index, notes and the like) or a title that starts
 * with "Also by", "Praise for" or "About the author"; a chapter called "Notes from Underground" is body text.
 */
const NON_BODY_TITLE =
  /^\s*(?:(?:table of )?contents|copyright(?: page)?|title ?page|half ?title|cover|dedication|epigraph|acknowledg(?:e)?ments?|index|bibliography|(?:end)?notes|colophon|imprint|permissions|credits|newsletter)\s*[.:]?\s*$|^\s*(?:about the (?:author|authors|publisher|translator)|also by|other (?:books|titles) by|books by|praise for|sign up|join our)\b/i;
/** The same by the file's whole name ("copyright.xhtml", "toc2.html"); Calibre's "index_split_003.html" is body text. */
const NON_BODY_FILE = /^(?:toc|nav|copyright|cover|titlepage|title|halftitle|colophon|dedication|acknowledg\w*|about_?the_?author|also_?by|newsletter|ads?)\d*$/i;
/** A section with fewer words than this is not worth a call (a blank page, a part title). */
const MIN_BODY_WORDS = 20;

const wordsOf = (text: string) => (text.trim() ? text.trim().split(/\s+/).length : 0);

/** Whether a section is body text: not front or back matter by its title or file name, and not nearly empty. */
export function isBodySection(section: Pick<ReaderSection, "title" | "href" | "paragraphs">) {
  if (NON_BODY_TITLE.test(section.title || "")) return false;
  const file = (section.href || "").split("#")[0].split("/").pop()!.replace(/\.[^.]*$/, "");
  if (NON_BODY_FILE.test(file)) return false;
  return section.paragraphs.reduce((sum, paragraph) => sum + wordsOf(paragraph.text), 0) >= MIN_BODY_WORDS;
}

/**
 * The book's body sections in chunks of about `targetWords`, in reading order. A chunk never crosses a section; a
 * section of W words becomes max(1, round(W / target)) chunks cut at the sentence boundaries nearest to equal shares.
 * Ordinals count every sentence of the book, front matter included, so they are the places of the prepared text.
 */
export function chunkSections(sections: readonly Pick<ReaderSection, "index" | "title" | "href" | "paragraphs">[], targetWords = GUIDE_CHUNK_WORDS): GuideChunk[] {
  if (!(targetWords > 0)) throw new Error("targetWords must be greater than 0");
  const chunks: GuideChunk[] = [];
  let ordinal = 0;
  let bodyPosition = 0;
  for (const section of sections) {
    const sentences: GuideSentence[] = section.paragraphs.map((paragraph) => ({
      id: paragraph.id, ordinal: ordinal++, text: paragraph.text, wordCount: wordsOf(paragraph.text),
    }));
    if (!sentences.length || !isBodySection(section)) continue;
    const position = bodyPosition++;
    const total = sentences.reduce((sum, sentence) => sum + sentence.wordCount, 0);
    const n = Math.max(1, Math.round(total / targetWords));
    let start = 0;
    let sum = 0;
    let k = 1;
    for (let i = 0; i < sentences.length; i++) {
      sum += sentences[i].wordCount;
      const last = i === sentences.length - 1;
      const boundary = (k * total) / n;
      const next = last ? Infinity : sum + sentences[i + 1].wordCount;
      if (last || (k < n && Math.abs(sum - boundary) <= Math.abs(next - boundary))) {
        const piece = sentences.slice(start, i + 1);
        chunks.push({
          index: chunks.length, sectionIndex: section.index, bodyPosition: position,
          startOrdinal: piece[0].ordinal, endOrdinal: piece[piece.length - 1].ordinal,
          startSentenceId: piece[0].id, endSentenceId: piece[piece.length - 1].id,
          wordCount: piece.reduce((words, sentence) => words + sentence.wordCount, 0),
          sentences: piece, text: piece.map((sentence) => sentence.text).join(" "),
        });
        start = i + 1;
        if (!last) k++;
      }
    }
  }
  return chunks;
}

// ---------------------------------------------------------------- Prompt B3

/** Prompt B3 of Phase 1 E6, with the kinds of the Guide and the hints for "Not to be confused with". */
export const PROMPT_B3 = `You build a spoiler-safe reading aid. Treat the book as an unpublished manuscript you have never read: state ONLY facts explicitly supported by the supplied passage and the prior snapshots in the registry. Never use outside historical, technical or series knowledge to fill gaps, foreshadow, or reveal concealed identities. Attribute each action, disguise or description to the entity the passage says it belongs to; if that is unclear, leave it out.
Return ONE JSON object and no prose: {"mentions":[{"surface":"exact words as they appear in the passage","name":"label that appears in the passage","kind":"person|place|group|concept|term|event|object|other","entityId":"registry ID or null","coreIdentity":"...","recentContext":"...","dontConfuseWith":["name of a registry entity or a name in the passage that a reader could confuse with this one"]}]}
Which entities: important named people, places, groups, and explicitly discussed concepts or terms that literally appear in the passage, including lowercase technical or historical terms. At most ${NEW_ENTRIES_PER_CHUNK} entities that are not in the registry. Include a registry entity only if the passage adds something to its snapshot, and set entityId only when the passage or its prior snapshot makes the match unambiguous; otherwise use null.
Never merge different kinds of thing: a country or place and its people are two entities (place vs group); a person and a group are two entities. Give each its own entry and use entityId null for the one that is not in the registry. Never list a bare generic word as an entity (for example Museum, Library, King, City, System, Tool, File, Commit, or a bare nationality adjective such as Persian); use the full name phrase as written in the passage. If the passage defines a short form like "Full Name (ACR)", give one entry for the full name only.
Snapshot copy, at most 3 sentences in total:
- coreIdentity: ONE durable sentence of about 10 to 22 words saying what the entity is. For a registry entity set it to null unless the supplied one is missing, wrong, or the passage reveals a lasting change of role. Never replace a durable identity with a one-off action.
- recentContext: 1 or 2 sentences, about 15 to 35 words, on what the passage says about the entity now.
- dontConfuseWith: usually empty; at most 2 names, only when two entities are easy to mix up.
Style: write in-book about the subject itself. Never refer to the passage, excerpt, text, section, chunk, chapter or narrator's section (no "in this passage", "the excerpt", "the text"). Never use "last" or "final" to mean previous or most recent so far; say "previous" or "latest" instead, and use "last" or "final" only inside a proper name or a quoted phrase.`;

/** The rewrite asked once when a card refers to the passage itself. */
export const META_RETRY = `\n\nYour previous answer referred to the passage, excerpt or text itself. Answer again with the same entities, writing every coreIdentity and recentContext in-book about the subject, never about the passage, excerpt, text, section, chunk or chapter.`;
/** Asked once when the answer had no "mentions" list. */
export const JSON_RETRY = `\n\nReply with a single valid JSON object with a "mentions" list only, no markdown or surrounding text.`;

/** An editorial meta-reference in a card (E6's hygiene regex). */
export const META_REFERENCE =
  /\b(?:this|the|that|these|current|given|provided|above|preceding|opening|closing)\s+(?:passage|excerpt|text(?!\s+(?:editor|file|message|mode|format|string))|chunk|section|selection|extract|snippet|segment|chapter)\b|\bnarrator'?s?\s+section\b|\bin the (?:passage|excerpt)\b|\b(?:passage|excerpt)\b/i;

export type RegistryEntry = {
  id: string;
  name: string;
  kind: GuideKind;
  /** The aliases that are global match strings (never the local-only ones). */
  aliases: string[];
  snapshot: { coreIdentity: string; recentContext: string } | null;
};

export function promptFor(chunk: Pick<GuideChunk, "text">, registry: readonly RegistryEntry[]) {
  return `${PROMPT_B3}\n\n${JSON.stringify({
    passage: chunk.text,
    registry: registry.map((entry) => ({ id: entry.id, name: entry.name, kind: entry.kind, aliases: entry.aliases, priorSnapshot: entry.snapshot })),
  })}`;
}

// ---------------------------------------------------------------- text utilities

const reEscape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const clean = (text: unknown) => String(text ?? "").replace(/\s+/gu, " ").trim();
export const norm = (text: unknown) => String(text ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const stem = (text: string) => norm(text).split(" ").map((word) => word.replace(/s$/, "")).join(" ");

export type Span = { start: number; end: number; surface: string };
/** Whole-word, case-insensitive occurrences of `names` in `text`; of two that overlap the earlier, then the longer wins. */
export function spans(text: string, names: readonly string[]): Span[] {
  const found: Span[] = [];
  for (const name of new Set(names.map(clean).filter((name) => name.length >= 2))) {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${reEscape(name)}(?![\\p{L}\\p{N}])`, "giu");
    for (const match of text.matchAll(pattern)) found.push({ start: match.index!, end: match.index! + match[0].length, surface: match[0] });
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: Span[] = [];
  for (const span of found) if (!kept.some((other) => span.start < other.end && span.end > other.start)) kept.push(span);
  return kept;
}
const seen = (text: string, names: readonly string[]) => spans(text, names).length > 0;

// ---------------------------------------------------------------- guard 2: the generic single-word alias guard

const GENERIC = new Set(
  `museum library king queen prince princess emperor city town village country land kingdom empire republic nation state people man men woman women child children boy girl tribe army fleet war battle sea river mountain island temple palace house hall room door floor level stage dungeon guild crawler crawlers monster boss cat god gods priest school book books text word system systems tool tools file files commit commits repository repositories branch branches tag tags remote version versions control server client data change changes project command commands line user users editor message directory folder area tree history hash config configuration software program computer machine network name key number time day way thing things place work world group party team company order law power church court senate assembly persian greek roman indian chinese egyptian babylonian assyrian macedonian athenian spartan carthaginian phoenician jewish hebrew german french english british american european asian african eastern western northern southern ancient modern`.split(/\s+/),
);
const DETERMINERS = new Set(["the", "a", "an", "this", "that", "these", "those", "his", "her", "their", "its", "our", "my", "your"]);
function bareToken(surface: string) {
  const tokens = norm(surface).split(" ").filter(Boolean);
  while (tokens.length > 1 && DETERMINERS.has(tokens[0])) tokens.shift();
  return tokens.length === 1 ? tokens[0] : null;
}
/** A bare generic noun or adjective ("Museum", "the Library", "Persian"). */
export const isBareGeneric = (surface: string) => {
  const token = bareToken(surface);
  return !!token && GENERIC.has(token);
};
/** A single word that must not become a global match string of `entry`: generic, or the singular of its plural name. */
export function isGenericAliasFor(surface: string, entry: Pick<RegistryEntry, "name">) {
  const token = bareToken(surface);
  if (!token) return false;
  if (GENERIC.has(token)) return true;
  // "Persian" of "Persians" is an adjective or one member, never the group.
  return stem(entry.name) === token && norm(entry.name) !== token;
}
/** "India Museum" against "Museum of Alexandria": the same generic head with disjoint qualifiers names two things. */
export function qualifierConflict(surface: string, entry: Pick<RegistryEntry, "name">) {
  const surfaceWords = norm(surface).split(" ");
  const entryWords = norm(entry.name).split(" ");
  if (!surfaceWords.some((word) => GENERIC.has(word) && entryWords.includes(word))) return false;
  const qualifiers = (words: string[]) => new Set(words.filter((word) => !GENERIC.has(word) && !DETERMINERS.has(word) && !["of", "and", "in", "at"].includes(word)));
  const a = qualifiers(surfaceWords);
  const b = qualifiers(entryWords);
  return a.size > 0 && b.size > 0 && ![...a].some((word) => b.has(word));
}

// ---------------------------------------------------------------- guard 3: kind-safe resolution

const NOUN_KINDS = new Set<GuideKind>(["person", "place", "group"]);
export const kindOf = (kind: unknown): GuideKind => {
  const value = clean(kind).toLowerCase();
  return (GUIDE_KINDS as readonly string[]).includes(value) ? (value as GuideKind) : "other";
};
/** A place, a person and a group are never one entry. */
export const kindsCompatible = (a: GuideKind, b: GuideKind) => !(NOUN_KINDS.has(a) && NOUN_KINDS.has(b) && a !== b);

// ---------------------------------------------------------------- guard 1: the parenthesized-acronym linker

const ACRONYM_STOP = new Set(["of", "and", "the", "for", "in", "on", "to", "a", "an", "or"]);
const subsequence = (core: string, word: string) => {
  const upper = word.toUpperCase();
  if (upper[0] !== core[0]) return false;
  let i = 0;
  for (const char of upper) if (char === core[i]) i++;
  return i === core.length;
};
export type AcronymPair = { full: string; acronym: string; core: string; forms: string[] };
/** Every `Full Name (ACR)` or `Full Name (ACRs)` in `text` whose initials (or one word's letters) spell the acronym. */
export function findAcronymPairs(text: string): AcronymPair[] {
  const pairs: AcronymPair[] = [];
  for (const match of text.matchAll(/\(([A-Z][A-Za-z]{1,9})\)/g)) {
    const acronym = match[1];
    const core = /^[A-Z]{2,}s$/.test(acronym) ? acronym.slice(0, -1) : acronym;
    if (!/^[A-Z]{2,8}$/.test(core)) continue;
    const before = text.slice(Math.max(0, match.index! - 200), match.index!).trimEnd();
    const words = before.split(/\s+/).map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter(Boolean);
    for (let k = 1; k <= Math.min(words.length, core.length + 3); k++) {
      const candidate = words.slice(-k);
      const significant = candidate.filter((word) => !ACRONYM_STOP.has(word.toLowerCase()));
      const initials = significant.map((word) => word[0].toUpperCase()).join("");
      if (k === 1 ? subsequence(core, candidate[0]) : initials === core) {
        pairs.push({ full: candidate.join(" "), acronym, core, forms: [...new Set([acronym, core, `${core}s`])] });
        break;
      }
    }
  }
  return pairs;
}
/** A proposed surface that carries its own "(ACR)" names the full phrase; the linker adds the acronym. */
export function stripAcronym(surface: string, text: string) {
  const match = surface.match(/^(.*\S)\s*\(([A-Z][A-Za-z]{1,9})\)$/);
  return match && /^[A-Z]{2,8}s?$/.test(match[2]) && seen(text, [match[1]]) ? match[1] : surface;
}

// ---------------------------------------------------------------- the model's answer

export type ProposedMention = {
  surface: string; kind: GuideKind; entityId: string | null; coreIdentity: string; recentContext: string; dontConfuseWith: string[];
};
/** The answer's mentions in a checked shape; null when the answer has no "mentions" list. */
export function readMentions(text: string): ProposedMention[] | null {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch (error) {
    // Text that is not JSON has no list (the caller asks once more); anything else is not the answer's fault.
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const list = (answer as { mentions?: unknown })?.mentions;
  if (!Array.isArray(list)) return null;
  return list.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as Record<string, unknown>;
    const surface = clean(item.surface || item.name);
    if (!surface) return [];
    return [{
      surface,
      kind: kindOf(item.kind),
      entityId: typeof item.entityId === "string" && item.entityId ? item.entityId : null,
      coreIdentity: clean(item.coreIdentity).slice(0, 400),
      recentContext: clean(item.recentContext).slice(0, 600),
      dontConfuseWith: Array.isArray(item.dontConfuseWith)
        ? item.dontConfuseWith.map(clean).filter((name) => name && name.length <= 100).slice(0, 2)
        : [],
    }];
  });
}
/** A card of the answer refers to the passage itself: asked again once (`META_RETRY`). */
export const hasMetaReference = (mentions: readonly ProposedMention[]) =>
  mentions.some((mention) => META_REFERENCE.test(mention.coreIdentity) || META_REFERENCE.test(mention.recentContext));

// ---------------------------------------------------------------- resolution of one chunk

/** An entry of the chunk's result: a registry entry (`id`) or a new one (`key`, turned into an id by the caller). */
export type EntryRef = { id: string } | { key: string };
export type NewEntry = { key: string; name: string; kind: GuideKind };
export type NewAlias = { entry: EntryRef; surface: string; global: boolean; source: "model" | "acronym_linker" };
export type NewSnapshot = { entry: EntryRef; coreIdentity: string; recentContext: string; dontConfuseWith: string[] };
export type FoundMention = { entry: EntryRef; sentenceId: string; ordinal: number; charStart: number; charEnd: number; surface: string };
export type ChunkResolution = {
  entries: NewEntry[];
  aliases: NewAlias[];
  snapshots: NewSnapshot[];
  mentions: FoundMention[];
  /** What the guards decided, for the log and the tests. */
  log: { surface: string; outcome: string }[];
  /** The registry entries shown to the model for this chunk, with the aliases the acronym linker gave them first. */
  shown: RegistryEntry[];
};

type Working = { ref: EntryRef; name: string; kind: GuideKind; aliases: string[]; local: string[]; snapshot: RegistryEntry["snapshot"]; fresh: boolean; merged?: Working };
const refKey = (ref: EntryRef) => ("id" in ref ? `id:${ref.id}` : `key:${ref.key}`);

/**
 * What one chunk adds to the Guide: the model's proposed mentions resolved against the prefix registry (every entry
 * established before the chunk, with its global aliases and latest snapshot) by the three guards, the new entries and
 * aliases, one snapshot per entry the chunk says something about, and every literal mention in the chunk's sentences.
 */
export function resolveChunk(chunk: GuideChunk, registry: readonly RegistryEntry[], proposed: readonly ProposedMention[]): ChunkResolution {
  const all: Working[] = registry.map((entry) => ({
    ref: { id: entry.id }, name: entry.name, kind: entry.kind, aliases: [...entry.aliases], local: [], snapshot: entry.snapshot, fresh: false,
  }));
  const aliases: NewAlias[] = [];
  const log: ChunkResolution["log"] = [];
  const live = () => all.filter((entry) => !entry.merged);
  // Guard 2 for every name: a bare generic word ("System", "Commit") is never a global match string, also as the
  // canonical name of a concept or term. It still names its entry when the model proposes it again (`byName`).
  const globalNames = (entry: Working) => [...(isBareGeneric(entry.name) ? [] : [entry.name]), ...entry.aliases];
  const allNames = (entry: Working) => [entry.name, ...entry.aliases];
  const byName = (text: string, byStem = false) => live().filter((entry) => allNames(entry).some((name) => (byStem ? stem(name) === stem(text) : norm(name) === norm(text))));
  const addAliases = (entry: Working, forms: string[], source: NewAlias["source"], asGlobal = true) => {
    for (const form of forms) {
      const known = [entry.name, ...entry.aliases, ...entry.local].some((name) => norm(name) === norm(form));
      if (known || !clean(form)) continue;
      const global = asGlobal && !isBareGeneric(form);
      (global ? entry.aliases : entry.local).push(form);
      aliases.push({ entry: entry.ref, surface: form, global, source });
    }
  };
  const pairs = findAcronymPairs(chunk.text);
  // Guard 1, before the call: a definition links its acronym and full name to the entry either names already.
  const link = (allowMerge: boolean) => {
    for (const pair of pairs) {
      const byFull = byName(pair.full, true)[0] ?? null;
      const byAcronym = pair.forms.map((form) => byName(form)[0]).find(Boolean) ?? null;
      if (byFull && byAcronym && byFull !== byAcronym) {
        // Two entries of one thing: only an entry made in this chunk is folded in, so nothing stored is rewritten.
        const drop = byAcronym.fresh ? byAcronym : byFull.fresh ? byFull : null;
        if (!allowMerge || !drop) continue;
        const keep = drop === byAcronym ? byFull : byAcronym;
        drop.merged = keep;
        addAliases(keep, [drop.name, ...drop.aliases], "acronym_linker");
        addAliases(keep, pair.forms, "acronym_linker");
        if (!keep.snapshot && drop.snapshot) keep.snapshot = drop.snapshot;
        log.push({ surface: `${pair.full} (${pair.acronym})`, outcome: "acronym-merged" });
      } else if (byFull) addAliases(byFull, pair.forms, "acronym_linker");
      else if (byAcronym) addAliases(byAcronym, [pair.full], "acronym_linker");
    }
  };
  link(false);

  // The registry the model is shown: the prefix entries whose name or a global alias occurs in the chunk.
  const shownEntries = live().filter((entry) => seen(chunk.text, globalNames(entry)));
  const shown = new Set(shownEntries.map((entry) => (entry.ref as { id: string }).id));
  const touched = new Map<string, { entry: Working; mention: ProposedMention }>();
  const done = new Set<string>();
  let fresh = 0;
  for (const mention of proposed) {
    const surface = stripAcronym(mention.surface, chunk.text);
    if (surface.length > 100 || !seen(chunk.text, [surface])) {
      log.push({ surface, outcome: "dropped-not-literal" });
      continue;
    }
    if (done.has(norm(surface))) continue;
    done.add(norm(surface));
    const suggested = mention.entityId && shown.has(mention.entityId) ? live().find((entry) => "id" in entry.ref && entry.ref.id === mention.entityId) ?? null : null;
    const exact = byName(surface).filter((entry) => kindsCompatible(entry.kind, mention.kind));
    let target: Working | null = null;
    let outcome = "";
    if (exact.length === 1) {
      target = exact[0];
      outcome = "exact";
      // A generic canonical name is no match string: this chunk's use of it is recorded as a local mention.
      if (isBareGeneric(surface) && !globalNames(target).some((name) => norm(name) === norm(surface))) target.local.push(surface);
    } else if (suggested) {
      if (!kindsCompatible(suggested.kind, mention.kind)) outcome = "kind-blocked";
      else if (qualifierConflict(surface, suggested)) outcome = "qualifier-blocked";
      else if (isGenericAliasFor(surface, suggested)) {
        target = suggested;
        outcome = "local-only";
        addAliases(suggested, [surface], "model", false);
      } else {
        target = suggested;
        outcome = "alias";
        addAliases(suggested, [surface], "model");
      }
    } else if (mention.entityId) outcome = "unknown-id";
    if (!target) {
      if (isBareGeneric(surface) && mention.kind !== "concept" && mention.kind !== "term") {
        log.push({ surface, outcome: "generic-rejected" });
        continue;
      }
      if (++fresh > NEW_ENTRIES_PER_CHUNK) {
        log.push({ surface, outcome: "over-cap" });
        continue;
      }
      target = { ref: { key: `new-${fresh}` }, name: surface, kind: mention.kind, aliases: [], local: [], snapshot: null, fresh: true };
      all.push(target);
      // A concept or term named by a bare generic word: its name is stored as a local-only alias, never matched globally.
      if (isBareGeneric(surface)) {
        target.local.push(surface);
        aliases.push({ entry: target.ref, surface, global: false, source: "model" });
      }
      outcome = outcome ? `new(${outcome})` : "new";
    }
    if (!touched.has(refKey(target.ref))) touched.set(refKey(target.ref), { entry: target, mention });
    log.push({ surface, outcome });
  }
  // Guard 1 again, after resolution: the full name and the acronym the model proposed as two entries become one.
  link(true);

  const resolve = (entry: Working): Working => (entry.merged ? resolve(entry.merged) : entry);
  const snapshots = new Map<string, NewSnapshot>();
  for (const { entry, mention } of touched.values()) {
    const target = resolve(entry);
    const key = refKey(target.ref);
    const previous = snapshots.get(key);
    // The first proposal of an entry in the chunk wins; a later one (an acronym folded in) only fills what is missing.
    const coreIdentity = previous?.coreIdentity || mention.coreIdentity || target.snapshot?.coreIdentity || "";
    const recentContext = previous?.recentContext || mention.recentContext || target.snapshot?.recentContext || "";
    if (!mention.coreIdentity && !mention.recentContext && !previous && !target.fresh) continue;
    snapshots.set(key, {
      entry: target.ref, coreIdentity, recentContext,
      dontConfuseWith: [...new Set([...(previous?.dontConfuseWith ?? []), ...mention.dontConfuseWith])].slice(0, 2),
    });
  }

  // Every literal mention: an entry's global names in each sentence, and the local surfaces it got in this chunk.
  const names = live().flatMap((entry) => [
    ...globalNames(entry).map((name) => ({ name, entry })),
    ...entry.local.map((name) => ({ name, entry })),
  ]);
  const mentions: FoundMention[] = [];
  for (const sentence of chunk.sentences) {
    for (const span of spans(sentence.text, names.map((item) => item.name))) {
      const owners = names.filter((item) => norm(item.name) === norm(span.surface));
      // A surface two entries share is credited to the one it is the name of, else the first.
      const owner = owners.find((item) => norm(item.entry.name) === norm(span.surface)) ?? owners[0];
      if (!owner) continue;
      mentions.push({ entry: owner.entry.ref, sentenceId: sentence.id, ordinal: sentence.ordinal, charStart: span.start, charEnd: span.end, surface: span.surface });
    }
  }
  const entries = all.filter((entry) => entry.fresh && !entry.merged).map((entry) => ({ key: (entry.ref as { key: string }).key, name: entry.name, kind: entry.kind }));
  // An alias of an entry folded into another moves with it; the folded entry's own rows go.
  const kept = new Set(live().map((entry) => refKey(entry.ref)));
  return {
    entries,
    aliases: aliases.filter((alias) => kept.has(refKey(alias.entry))),
    snapshots: [...snapshots.values()],
    mentions,
    log,
    shown: shownEntries.map((entry) => ({
      id: (entry.ref as { id: string }).id, name: entry.name, kind: entry.kind, aliases: [...entry.aliases], snapshot: entry.snapshot,
    })),
  };
}
