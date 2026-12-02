/**
 * The Guide on this device (#937): the server's reads of a Guide (server/guide-read.ts), its Lookup card's answer
 * (server/guide-lookup.ts) and its knowledge cutoff rules (server/guide-state.ts), answered from a kept bundle of the
 * edition's active build (`GuideBundle`) and the kept book's sentences, for a device without a connection.
 *
 * The rule is the server's spoiler safety, line for line: in spoiler-free mode the cutoff used is never above the
 * reader's position; an entry is shown only when it is introduced at or before it and has a milestone snapshot that
 * ends at or before it; its aliases, mentions, passages and milestones are those up to it; a build still being
 * prepared is read only as far as its committed chunks. Complete mode reads the whole build. The unit tests answer the
 * same questions here and on the server and compare.
 *
 * Pure: no React, no Dexie, no fetch. The server must not import this file.
 */
import type { GuideBundle, GuideDetail, GuideEntry, GuideListing, GuideMilestone, GuideMode, GuidePassage, GuideSection, GuideState } from "./guide-types";
import { findLinkedEntities, type EntityLinkCandidate } from "./guide-links";
import type { LookupAnswer, LookupPassage } from "./lookup-card-model";

/** One sentence of the book, in the Guide's flat order (`guideBook` on the server). */
export type LocalSentence = { id: string; text: string; sectionIndex: number; sectionTitle: string };
/** The kept book's sentences and where each stands. */
export type LocalBook = { sentences: LocalSentence[]; ordinals: Map<string, number> };

/** The book's sentences from its sections (the reader's book, kept with its prepared text): the server's order. */
export function localBook(sections: readonly { index: number; title: string; paragraphs: readonly { id: string; text: string }[] }[]): LocalBook {
  const sentences = sections.flatMap((section) => section.paragraphs.map((sentence) => ({ id: sentence.id, text: sentence.text, sectionIndex: section.index, sectionTitle: section.title })));
  const ordinals = new Map<string, number>();
  sentences.forEach((sentence, index) => { if (!ordinals.has(sentence.id)) ordinals.set(sentence.id, index); });
  return { sentences, ordinals };
}
const NO_BOOK: LocalBook = { sentences: [], ordinals: new Map() };

// ---------------------------------------------------------------- names, as the server compares them

/** The server's `norm` (guide-extract.ts). */
export const norm = (text: unknown) => String(text ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** The server's `lookupKey` (guide-lookup.ts): a possessive taken off. */
export const lookupKey = (surface: string) => norm(surface.trim().replace(/['’]s$/iu, "").replace(/s['’]$/iu, "s"));
/** The server's `phrasePattern` (guide-lookup.ts): a word or phrase as a whole word. */
export function phrasePattern(surface: string, flags = "iu") {
  const words = surface.trim().replace(/['’]s$/iu, "").split(/\s+/u).filter(Boolean);
  if (!words.length) return null;
  const body = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/g, "['’]")).join("\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, flags);
}

// ---------------------------------------------------------------- the knowledge cutoff (guide-state.ts)

/** What a device keeps of a reader's Guide state: their mode and cutoff, and whether the server has not had it yet. */
export type StoredGuideState = { mode: GuideMode; cutoffOrdinal: number | null; pending?: boolean; at?: number };

const sectionAt = (sections: readonly GuideSection[], ordinal: number) =>
  sections.find((section) => ordinal >= section.startOrdinal && ordinal <= section.endOrdinal) ?? sections[0];
const clamp = (bundle: Pick<GuideBundle, "sentenceCount">, ordinal: number) => Math.max(0, Math.min(Math.max(0, bundle.sentenceCount - 1), ordinal));

/** The reader's position without the server: the device's, else the end of the book's first section (`readingOrdinal`). */
export function localReadingOrdinal(bundle: Pick<GuideBundle, "sections" | "sentenceCount">, device: number | null | undefined) {
  if (typeof device === "number" && device >= 0 && device < bundle.sentenceCount) return device;
  return Math.max(0, bundle.sections.find((section) => section.index === 0)?.endOrdinal ?? 0);
}

/**
 * The reader's position without the server, as the server counts it: its last known place, or the reader's place on
 * this device when it is later (read on without a connection); a narrated sentence (`narrated`) only lowers it, as on
 * the server. With neither, the end of the book's first section.
 */
export function offlinePosition(bundle: Pick<GuideBundle, "sections" | "sentenceCount">, stored: number | null | undefined, place: number | null | undefined, narrated?: number | null) {
  const known = Math.max(typeof stored === "number" ? stored : -1, typeof place === "number" ? place : -1);
  const base = known >= 0 ? known : null;
  const lowered = typeof narrated === "number" && narrated >= 0 ? (base === null ? narrated : Math.min(base, narrated)) : base;
  return localReadingOrdinal(bundle, lowered);
}

/** The server's `stateFor`: the cutoff used (spoiler-free: never above the position) and where things are. */
export function localStateFor(bundle: Pick<GuideBundle, "sections" | "sentenceCount">, value: StoredGuideState, currentOrdinal: number, book: LocalBook = NO_BOOK): GuideState {
  const saved = clamp(bundle, value.cutoffOrdinal ?? currentOrdinal);
  const cutoffOrdinal = value.mode === "spoiler_free" ? Math.min(saved, currentOrdinal) : saved;
  const sections = bundle.sections.map(({ index, title, startOrdinal, endOrdinal }) => ({ index, title, startOrdinal, endOrdinal }));
  const cutoff = sectionAt(sections, cutoffOrdinal);
  const current = sectionAt(sections, currentOrdinal);
  return {
    mode: value.mode, cutoffOrdinal, cutoffSentenceId: book.sentences[cutoffOrdinal]?.id ?? null,
    cutoffSectionIndex: cutoff?.index ?? 0, cutoffSectionTitle: cutoff?.title ?? "",
    cutoffAtSectionEnd: !!cutoff && cutoff.endOrdinal === cutoffOrdinal,
    cutoffPercent: bundle.sentenceCount > 1 ? Math.round(100 * cutoffOrdinal / (bundle.sentenceCount - 1)) : 0,
    currentOrdinal, currentSectionIndex: current?.index ?? 0, currentSectionTitle: current?.title ?? "",
    behindReading: value.mode === "spoiler_free" && currentOrdinal > cutoffOrdinal,
    sections: value.mode === "spoiler_free" ? sections.filter((section) => section.startOrdinal <= currentOrdinal) : sections,
  };
}

export type GuideStatePatch = { mode?: GuideMode; cutoffOrdinal?: number; action?: "update_to_position" | "step_back" | "step_forward" };

/** The server's `upsertUserGuideState` on a kept state: the stored value it leaves, to be sent when online again. */
export function localStatePatch(bundle: Pick<GuideBundle, "sections" | "sentenceCount">, stored: StoredGuideState, currentOrdinal: number, patch: GuideStatePatch, now = Date.now()): StoredGuideState {
  const initial = localStateFor(bundle, stored, currentOrdinal);
  let ordinal = initial.cutoffOrdinal;
  if (patch.cutoffOrdinal !== undefined) ordinal = clamp(bundle, patch.cutoffOrdinal);
  if (patch.action === "update_to_position") ordinal = initial.currentOrdinal;
  if (patch.action === "step_back" || patch.action === "step_forward") {
    const body = bundle.sections.filter((section) => section.body);
    const start = sectionAt(bundle.sections, ordinal)?.startOrdinal ?? 0;
    if (patch.action === "step_back") ordinal = [...body].reverse().find((section) => section.startOrdinal < start)?.endOrdinal ?? 0;
    else if (ordinal < initial.currentOrdinal) {
      const next = body.find((section) => section.startOrdinal > start);
      ordinal = Math.max(ordinal, Math.min(initial.currentOrdinal, next?.endOrdinal ?? initial.currentOrdinal));
    }
  }
  ordinal = clamp(bundle, ordinal);
  const mode = patch.mode ?? initial.mode;
  if (mode === "spoiler_free") ordinal = Math.min(ordinal, initial.currentOrdinal);
  return { mode, cutoffOrdinal: ordinal, pending: true, at: now };
}

// ---------------------------------------------------------------- what is visible at a cutoff

type Bundle = GuideBundle;
type Snapshot = Bundle["snapshots"][number];
type Mention = Bundle["mentions"][number];

/**
 * The last ordinal the Guide may be read to: spoiler-free, the cutoff (never above the position) and, for a build
 * still being prepared, its committed chunks; Complete, everything.
 */
export function guideLimit(bundle: Pick<Bundle, "status" | "completedEndOrdinal">, mode: GuideMode, cutoffOrdinal: number) {
  if (mode === "complete") return Number.MAX_SAFE_INTEGER;
  return bundle.status !== "ready" ? Math.min(cutoffOrdinal, bundle.completedEndOrdinal) : cutoffOrdinal;
}

const byEntry = <T extends { entryId: string }>(rows: readonly T[]) => {
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const group = result.get(row.entryId);
    if (group) group.push(row);
    else result.set(row.entryId, [row]);
  }
  return result;
};
/** Newest first, as the server's reads order them. */
const newestFirst = <T extends { endOrdinal?: number; ordinal?: number }>(rows: T[], key: "endOrdinal" | "ordinal") =>
  rows.map((row, at) => ({ row, at })).sort((a, b) => (b.row[key] as number) - (a.row[key] as number) || b.at - a.at).map(({ row }) => row);

/** SQLite's `COLLATE NOCASE`, as the server orders the entries: ASCII letters folded, the rest by code. */
const nocase = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

type ListQuery = { q?: string; kind?: string; inSection?: boolean; sectionIndex?: number; mode?: GuideMode; cutoffOrdinal?: number };

/** The server's `visibleGuide`: the entries at the cutoff, with their snapshots, aliases and mentions up to it. */
function visibleGuide(bundle: Bundle, saved: GuideState, query: ListQuery, book: LocalBook) {
  const mode: GuideMode = saved.mode === "complete" && query.mode !== "spoiler_free" ? "complete" : "spoiler_free";
  const state = mode === "spoiler_free" ? localStateFor(bundle, { mode: "spoiler_free", cutoffOrdinal: saved.cutoffOrdinal }, saved.currentOrdinal, book) : saved;
  const requested = Math.min(query.cutoffOrdinal ?? state.cutoffOrdinal, state.cutoffOrdinal, state.currentOrdinal);
  const limit = mode === "complete" ? Number.MAX_SAFE_INTEGER : guideLimit(bundle, mode, requested);
  const sectionIndex = query.sectionIndex ?? state.currentSectionIndex;
  const entries = bundle.entries.filter((entry) => entry.firstOrdinal <= limit)
    .sort((a, b) => compare(nocase(a.canonicalName), nocase(b.canonicalName)) || compare(a.id, b.id));
  const snapshotsOf = byEntry(newestFirst(bundle.snapshots.filter((snapshot) => snapshot.endOrdinal <= limit), "endOrdinal"));
  const visibleAliases = bundle.aliases.filter((alias) => alias.firstOrdinal <= limit);
  const aliasesOf = byEntry(visibleAliases);
  const globalAliasesOf = byEntry(visibleAliases.filter((alias) => alias.isGlobalMatch));
  const mentionsOf = byEntry(newestFirst(bundle.mentions.filter((mention) => mention.ordinal <= limit), "ordinal"));
  const sectionTitle = (index: number) => bundle.sections.find((section) => section.index === index)?.title ?? "";
  const visible = entries.flatMap((entry): GuideEntry[] => {
    const snapshot = snapshotsOf.get(entry.id)?.[0];
    if (!snapshot) return [];
    const entryMentions = mentionsOf.get(entry.id) ?? [];
    return [{ ...entry, firstSectionTitle: sectionTitle(entry.firstSection), coreIdentity: snapshot.coreIdentity, recentContext: snapshot.recentContext,
      aliases: [...new Set((aliasesOf.get(entry.id) ?? []).map((alias) => alias.surface))], mentionCount: entryMentions.length,
      inCurrentSection: entryMentions.some((mention) => mention.sectionIndex === sectionIndex) }];
  });
  const readyOrdinal = mode === "spoiler_free" ? Math.min(bundle.completedEndOrdinal, limit) : bundle.completedEndOrdinal;
  const readySection = bundle.sections.find((section) => readyOrdinal >= section.startOrdinal && readyOrdinal <= section.endOrdinal);
  const plain = bundle.sections.map(({ index, title, startOrdinal, endOrdinal }) => ({ index, title, startOrdinal, endOrdinal }));
  const sections = mode === "spoiler_free" ? plain.filter((section) => section.startOrdinal <= limit) : plain;
  return { state, visible, snapshotsOf, globalAliasesOf, mentionsOf, sectionTitle, sections, readyUpToSectionTitle: readySection?.title ?? null };
}

/** The build as the Guide page's status reads it (`GuideSummary`), from the bundle. */
export function bundleSummary(bundle: Bundle): GuideListing["build"] {
  return {
    active: { buildId: bundle.buildId, status: bundle.status, entries: bundle.entries.length, completedChunks: bundle.completedChunks, totalChunks: bundle.totalChunks,
      completedEndOrdinal: bundle.completedEndOrdinal, modelId: bundle.modelId, error: null, updatedAt: bundle.updatedAt },
    rebuild: null,
  };
}

/** `GET /api/ebooks/<id>/guide` on this device. */
export function queryLocalGuideList(bundle: Bundle, state: GuideState, query: ListQuery = {}, book: LocalBook = NO_BOOK): GuideListing {
  const guide = visibleGuide(bundle, state, query, book);
  const kinds = [...new Set(guide.visible.map((entry) => entry.kind))];
  const search = query.q?.trim().toLocaleLowerCase();
  const entries = guide.visible.filter((entry) =>
    (!query.kind || query.kind === "all" || entry.kind === query.kind) &&
    (!query.inSection || entry.inCurrentSection) &&
    (!search || [entry.canonicalName, ...entry.aliases, entry.coreIdentity, entry.recentContext].some((value) => value.toLocaleLowerCase().includes(search))),
  );
  return { build: bundleSummary(bundle), state: guide.state, sections: guide.sections, kinds, entries, readyUpToSectionTitle: guide.readyUpToSectionTitle };
}

/** `GET /api/ebooks/<id>/guide/entries/<entryId>` on this device; null where the server answers 404. */
export function queryLocalGuideEntry(bundle: Bundle, state: GuideState, entryId: string, book: LocalBook = NO_BOOK, query: ListQuery = {}): GuideDetail | null {
  const guide = visibleGuide(bundle, state, query, book);
  const entry = guide.visible.find((item) => item.id === entryId);
  if (!entry) return null;
  const snapshots = guide.snapshotsOf.get(entry.id) ?? [];
  const passage = (sentenceId: string, ordinal: number, sectionIndex: number): GuidePassage => ({
    sentenceId, ordinal, sectionIndex, sectionTitle: guide.sectionTitle(sectionIndex), quote: book.sentences[ordinal]?.text ?? "",
  });
  const recent = (guide.mentionsOf.get(entry.id) ?? []).find((mention) => mention.ordinal > entry.firstOrdinal);
  const milestones: GuideMilestone[] = snapshots.map((snapshot) => ({
    chunkIndex: snapshot.chunkIndex, endOrdinal: snapshot.endOrdinal, endSentenceId: snapshot.endSentenceId, sectionIndex: snapshot.sectionIndex,
    sectionTitle: guide.sectionTitle(snapshot.sectionIndex), coreIdentity: snapshot.coreIdentity, recentContext: snapshot.recentContext,
  }));
  const dontConfuseWith = snapshots[0]!.dontConfuseWith;
  const linkedEntities = findLinkedEntities(
    entry.id,
    [entry.canonicalName, ...entry.aliases],
    [entry.coreIdentity, entry.recentContext, ...dontConfuseWith, ...milestones.flatMap((item) => [item.coreIdentity, item.recentContext])],
    guide.visible.map((item) => ({
      id: item.id,
      canonicalName: item.canonicalName,
      names: (guide.globalAliasesOf.get(item.id) ?? []).map((alias) => alias.surface),
      latestOrdinal: guide.mentionsOf.get(item.id)?.[0]?.ordinal ?? item.firstOrdinal,
    })),
  );
  return { ...entry, dontConfuseWith, firstIntroduced: passage(entry.firstSentenceId, entry.firstOrdinal, entry.firstSection),
    mostRecentBeforeHere: recent ? passage(recent.sentenceId, recent.ordinal, recent.sectionIndex) : null, milestones, linkedEntities };
}

// ---------------------------------------------------------------- the Lookup card's answer (guide-lookup.ts)

export type LocalLookupRequest = {
  surface: string; sentenceId?: string | null; ordinal?: number | null; entryId?: string | null; charStart?: number | null; charEnd?: number | null;
  mode?: GuideMode; cutoffOrdinal?: number | null;
};
/** How many earlier mentions the fallback lists (`EARLIER_MENTIONS`). */
export const EARLIER_MENTIONS = 5;
const QUOTE_CHARACTERS = 300;

const passageOf = (book: LocalBook, ordinal: number): LookupPassage | null => {
  const sentence = book.sentences[ordinal];
  if (!sentence) return null;
  return { sentenceId: sentence.id, ordinal, sectionIndex: sentence.sectionIndex, sectionTitle: sentence.sectionTitle, quote: sentence.text.trim().slice(0, QUOTE_CHARACTERS) };
};

/** The latest kept sentences at or before `limit` that hold the phrase, newest first (`earlierMentions`). */
export function localEarlierMentions(book: LocalBook, surface: string, limit: number, count = EARLIER_MENTIONS) {
  const pattern = phrasePattern(surface);
  const found: LookupPassage[] = [];
  if (!pattern) return found;
  for (let ordinal = Math.min(limit, book.sentences.length - 1); ordinal >= 0 && found.length < count; ordinal--) {
    if (pattern.test(book.sentences[ordinal]!.text)) found.push(passageOf(book, ordinal)!);
  }
  return found;
}

type BundleEntry = Bundle["entries"][number];
/** The server's `findEntry`: a mention at the looked-up words first, then a name or a global alias. */
function findEntry(bundle: Bundle, input: LocalLookupRequest, place: number | null, known: number): BundleEntry | null {
  const key = lookupKey(input.surface);
  if (!key) return null;
  const limit = Number.isFinite(known) ? known : Number.MAX_SAFE_INTEGER;
  const entries = new Map(bundle.entries.map((entry) => [entry.id, entry]));
  if (input.sentenceId) {
    const mentions = bundle.mentions
      .filter((mention) => mention.sentenceId === input.sentenceId && mention.ordinal <= limit && (entries.get(mention.entryId)?.firstOrdinal ?? Infinity) <= limit)
      .map((mention, at) => ({ mention, at })).sort((a, b) => a.mention.charStart - b.mention.charStart || a.at - b.at).map(({ mention }) => mention);
    const { charStart, charEnd } = input;
    const overlapping = typeof charStart === "number" && typeof charEnd === "number" && charEnd > charStart
      ? mentions.filter((mention) => mention.charStart < charEnd && mention.charEnd > charStart && lookupKey(mention.surface).includes(key.split(" ")[0]!))
      : [];
    const named = mentions.filter((mention) => {
      const surface = lookupKey(mention.surface);
      return surface === key || ` ${surface} `.includes(` ${key} `);
    });
    const hit = overlapping[0] ?? named.find((mention) => lookupKey(mention.surface) === key) ?? named[0];
    if (hit) return entries.get(hit.entryId)!;
  }
  const candidates = new Map<string, BundleEntry>();
  for (const entry of bundle.entries) if (entry.firstOrdinal <= limit && lookupKey(entry.canonicalName) === key) candidates.set(entry.id, entry);
  const surfaces = new Set([key, norm(input.surface)]);
  for (const alias of bundle.aliases) {
    const entry = entries.get(alias.entryId);
    if (entry && alias.isGlobalMatch && alias.firstOrdinal <= limit && entry.firstOrdinal <= limit && surfaces.has(alias.normalizedSurface)) candidates.set(entry.id, entry);
  }
  if (candidates.size <= 1) return [...candidates.values()][0] ?? null;
  const before = Math.min(limit, place === null ? limit : place - 1);
  let best: { entry: BundleEntry; ordinal: number } | null = null;
  for (const entry of candidates.values()) {
    let latest = -1;
    for (const mention of bundle.mentions) if (mention.entryId === entry.id && mention.ordinal <= before && mention.ordinal > latest) latest = mention.ordinal;
    const ordinal = latest >= 0 ? latest : entry.firstOrdinal;
    if (!best || ordinal > best.ordinal) best = { entry, ordinal };
  }
  return best!.entry;
}

function localLinkCandidates(bundle: Bundle, snapshotLimit: number): EntityLinkCandidate[] {
  const hasSnapshot = new Set<string>();
  for (const snapshot of bundle.snapshots) if (snapshot.endOrdinal <= snapshotLimit) hasSnapshot.add(snapshot.entryId);
  const globalAliases = new Map<string, string[]>();
  for (const alias of bundle.aliases) {
    if (!alias.isGlobalMatch || alias.firstOrdinal > snapshotLimit) continue;
    const list = globalAliases.get(alias.entryId);
    if (list) list.push(alias.surface);
    else globalAliases.set(alias.entryId, [alias.surface]);
  }
  const latestMention = new Map<string, number>();
  for (const mention of bundle.mentions) {
    if (mention.ordinal > snapshotLimit) continue;
    const prev = latestMention.get(mention.entryId);
    if (prev === undefined || mention.ordinal > prev) latestMention.set(mention.entryId, mention.ordinal);
  }
  return bundle.entries
    .filter((item) => item.firstOrdinal <= snapshotLimit && hasSnapshot.has(item.id))
    .map((item) => ({
      id: item.id,
      canonicalName: item.canonicalName,
      names: globalAliases.get(item.id) ?? [],
      latestOrdinal: latestMention.get(item.id) ?? item.firstOrdinal,
    }));
}

/**
 * `POST /api/ebooks/<id>/guide/lookup` on this device (the server's `resolveLookup`): `saved` is the reader's state
 * (spoiler-free: its cutoff already no higher than the position); the request may narrow it, never widen it. The
 * fallback reads the kept sentences, never one after the cutoff nor the place of the lookup.
 */
export function queryLocalLookup(bundle: Bundle | null, saved: GuideState, input: LocalLookupRequest, book: LocalBook): LookupAnswer {
  const mode: GuideMode = saved.mode === "complete" && input.mode !== "spoiler_free" ? "complete" : "spoiler_free";
  const sentenceOrdinal = input.sentenceId ? book.ordinals.get(input.sentenceId) ?? -1 : -1;
  const place = sentenceOrdinal >= 0 ? sentenceOrdinal : typeof input.ordinal === "number" && input.ordinal < book.sentences.length ? input.ordinal : null;
  const ceiling = Math.min(saved.cutoffOrdinal, saved.currentOrdinal);
  const requested = typeof input.cutoffOrdinal === "number" ? input.cutoffOrdinal : ceiling;
  const cutoff = mode === "spoiler_free" ? Math.max(-1, Math.min(requested, ceiling)) : saved.cutoffOrdinal;
  const shape = bundle ?? { sections: saved.sections.map((section) => ({ ...section, body: true })), sentenceCount: book.sentences.length };
  const shownState: GuideState = mode === "spoiler_free"
    ? { ...localStateFor(shape, { mode, cutoffOrdinal: Math.max(0, cutoff) }, saved.currentOrdinal, book), cutoffOrdinal: cutoff, ...(cutoff < 0 ? { cutoffSentenceId: null } : {}) }
    : saved;
  const spoilerFree = mode === "spoiler_free";
  const query = input.surface.trim();
  const prepared = !!bundle && bundle.completedEndOrdinal >= 0;
  const known = spoilerFree ? Math.min(cutoff, bundle && bundle.status !== "ready" ? bundle.completedEndOrdinal : cutoff) : Number.POSITIVE_INFINITY;
  const snapshotLimit = Number.isFinite(known) ? known : Number.MAX_SAFE_INTEGER;
  const selected = input.entryId && prepared && known >= 0
    ? bundle!.entries.find((item) => item.id === input.entryId && item.firstOrdinal <= snapshotLimit)
    : undefined;
  const chosen = selected && (
    lookupKey(selected.canonicalName) === lookupKey(input.surface) ||
    bundle!.aliases.some((item) => item.entryId === selected.id && item.firstOrdinal <= snapshotLimit && lookupKey(item.surface) === lookupKey(input.surface)) ||
    bundle!.mentions.some((item) => item.entryId === selected.id && item.ordinal <= snapshotLimit && lookupKey(item.surface) === lookupKey(input.surface))
  ) ? selected : undefined;
  const entry = input.entryId ? chosen ?? null : prepared && known >= 0 ? findEntry(bundle!, input, place, known) : null;
  const snapshots: Snapshot[] = entry ? newestFirst(bundle!.snapshots.filter((snapshot) => snapshot.entryId === entry.id && snapshot.endOrdinal <= snapshotLimit), "endOrdinal") : [];
  if (entry && snapshots.length) {
    const [latest, ...earlier] = snapshots;
    const names = new Set<string>([lookupKey(entry.canonicalName)]);
    const aliases: string[] = [];
    const own = bundle!.aliases.map((alias, at) => ({ alias, at })).filter(({ alias }) => alias.entryId === entry.id && alias.firstOrdinal <= snapshotLimit)
      .sort((a, b) => a.alias.firstOrdinal - b.alias.firstOrdinal || a.at - b.at).map(({ alias }) => alias);
    for (const alias of own) {
      const key = lookupKey(alias.surface);
      if (!key || names.has(key)) continue;
      names.add(key);
      aliases.push(alias.surface.trim());
    }
    const firstIntroduced = passageOf(book, entry.firstOrdinal) ?? {
      sentenceId: entry.firstSentenceId, ordinal: entry.firstOrdinal, sectionIndex: entry.firstSection,
      sectionTitle: bundle!.sections.find((section) => section.index === entry.firstSection)?.title ?? "", quote: "",
    };
    const recentLimit = Math.min(snapshotLimit, place === null ? snapshotLimit : place - 1);
    let recent: Mention | null = null;
    for (const mention of bundle!.mentions) if (mention.entryId === entry.id && mention.ordinal <= recentLimit && (!recent || mention.ordinal > recent.ordinal)) recent = mention;
    const mostRecentBeforeHere = recent && recent.ordinal !== firstIntroduced.ordinal
      ? passageOf(book, recent.ordinal) ?? { sentenceId: recent.sentenceId, ordinal: recent.ordinal, sectionIndex: recent.sectionIndex, sectionTitle: bundle!.sections.find((section) => section.index === recent!.sectionIndex)?.title ?? "", quote: "" }
      : null;
    const dontConfuseWith = latest!.dontConfuseWith.filter((name) => typeof name === "string" && !!name.trim());
    const linkedEntities = findLinkedEntities(
      entry.id,
      [entry.canonicalName, ...aliases],
      [latest!.coreIdentity, latest!.recentContext, ...dontConfuseWith, ...earlier.flatMap((snapshot) => [snapshot.coreIdentity, snapshot.recentContext])],
      localLinkCandidates(bundle!, snapshotLimit),
    );
    return {
      kind: "entry", query, state: shownState, liveAiEnabled: false, cachedAi: null,
      entry: {
        id: entry.id, canonicalName: entry.canonicalName, entryKind: entry.kind, coreIdentity: latest!.coreIdentity, recentContext: latest!.recentContext,
        dontConfuseWith, aliases, firstIntroduced, mostRecentBeforeHere,
        milestones: earlier.map((snapshot) => ({
          sectionIndex: snapshot.sectionIndex, sectionTitle: bundle!.sections.find((section) => section.index === snapshot.sectionIndex)?.title ?? "",
          endOrdinal: snapshot.endOrdinal, endSentenceId: snapshot.endSentenceId, coreIdentity: snapshot.coreIdentity, recentContext: snapshot.recentContext,
        })),
        linkedEntities,
      },
    };
  }
  const before = place === null ? Number.POSITIVE_INFINITY : place - 1;
  const limit = spoilerFree ? Math.min(cutoff, before) : Math.min(book.sentences.length - 1, before);
  return { kind: "fallback", query, state: shownState, guidePrepared: prepared, earlierMentions: limit >= 0 ? localEarlierMentions(book, query, limit) : [], liveAiEnabled: false, cachedAi: null };
}
