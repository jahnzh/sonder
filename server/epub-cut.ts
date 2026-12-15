import JSZip from "jszip";
import { XMLParser } from "fast-xml-parser";
import { parse, type HTMLElement } from "node-html-parser";
import { posix } from "node:path";
import { createHash } from "node:crypto";
import {
  LOW_SHARE_BOOK,
  chapterBlockRule,
  countedBlocks,
  normalizeReaderText,
  readerSkippedSelector,
  readerTextOffset,
  type ReaderBlockRule,
  type ReaderBook,
} from "../src/reading-types.ts";

export function paragraphsOf(root: HTMLElement, rule?: ReaderBlockRule) {
  return countedBlocks(root, (node) => node.text, rule)
    .map((node) => normalizeReaderText(node.text))
    .filter(Boolean);
}
const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
/** A chapter's sentences: each counted block's text, cut into sentences that are numbered through the chapter. */
function sentencesOf(body: HTMLElement, index: number, rule?: ReaderBlockRule, blocks = paragraphsOf(body, rule)) {
  let fragment = 0;
  return blocks.flatMap((value, blockIndex) =>
    [...segmenter.segment(value)]
      .filter((sentence) => sentence.segment.trim())
      .map((sentence) => ({
        id: `${index}:${fragment++}`,
        text: sentence.segment.trim(),
        blockIndex,
        start: sentence.index,
        end: sentence.index + sentence.segment.length,
      })),
  );
}
/**
 * Where each sentence of a chapter starts in the chapter's normalised text, whatever rule counted its blocks: what
 * two cuts of one chapter have in common. Null when the chapter's text cannot be walked node by node.
 */
function sentencePlaces(body: HTMLElement, sentences: ReturnType<typeof sentencesOf>, rule?: ReaderBlockRule) {
  const before = new Map<unknown, string>();
  let raw = "";
  const walk = (node: HTMLElement) => {
    before.set(node, raw);
    if (!node.childNodes.length) raw += node.text;
    else for (const child of node.childNodes) walk(child as HTMLElement);
  };
  walk(body);
  if (raw !== body.text) return null;
  const starts = countedBlocks(body, (node) => node.text, rule)
    .filter((block) => normalizeReaderText(block.text))
    .map((block) => readerTextOffset((before.get(block) ?? "") + (/^\s*/.exec(block.text)?.[0] ?? "")));
  return sentences.map((sentence) => ({ ...sentence, place: (starts[sentence.blockIndex] ?? 0) + sentence.start }));
}
/** For a book cut by another rule (ADR 0026): each sentence of its standard cut, and the sentence that holds it now. */
export type Recut = Map<string, { id: string; text: string; was: string }>;
const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  removeNSPrefix: true,
  processEntities: false,
});
const array = (value: any): any[] =>
  value == null ? [] : Array.isArray(value) ? value : [value];
const text = (value: any): string => String(value?.["#text"] ?? value ?? "");
/**
 * The cut of an EPUB file into chapters and sentences, from the file alone: no database is read or written, so it
 * gives the same cut wherever it runs. `recut` is set for a book cut by another rule than the standard one.
 */
export async function cutEpub(buffer: Buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const entries = Object.values(zip.files);
  if (
    entries.length > 5000 ||
    entries.reduce(
      (size, entry) => size + ((entry as any)._data?.uncompressedSize || 0),
      0,
    ) >
      256 * 1024 * 1024
  )
    throw new Error("This EPUB contains too many or oversized resources.");
  const load = async (name: string) => {
    const entry = zip.file(name);
    if (
      !entry ||
      name.includes("..") ||
      ((entry as any)._data?.uncompressedSize || 0) > 5 * 1024 * 1024
    )
      throw new Error("The EPUB contains an invalid or oversized chapter.");
    const value = await entry.async("string");
    if (value.length > 5 * 1024 * 1024)
      throw new Error("The EPUB chapter is too large.");
    return value;
  };
  const container = xml.parse(await load("META-INF/container.xml")),
    opfPath = array(container.container?.rootfiles?.rootfile)[0]?.["full-path"];
  if (typeof opfPath !== "string")
    throw new Error("This EPUB has no readable book manifest.");
  const pkg = xml.parse(await load(opfPath)).package;
  if (!pkg?.manifest || !pkg.spine)
    throw new Error("This EPUB has no reading order.");
  const items = new Map(
      array(pkg.manifest.item).map((item) => [item.id, item]),
    ),
    base = posix.dirname(opfPath);
  const chapter = async (index: number, item: any) => {
    const href = posix.normalize(
      posix.join(base, decodeURIComponent(item.href.split("#")[0])),
    );
    if (href.startsWith("../") || href.startsWith("/"))
      throw new Error("This EPUB contains an invalid chapter path.");
    const root = parse(await load(href));
    root
      .querySelectorAll(readerSkippedSelector)
      .forEach((node) => node.remove());
    return root.querySelector("body") || root;
  };
  const section = (index: number, item: any, body: HTMLElement, paragraphs: ReturnType<typeof sentencesOf>) => ({
    index,
    href: String(item.href),
    title: (body.querySelector("h1,h2,h3")?.text || `Section ${index + 1}`)
      .trim()
      .slice(0, 180),
    paragraphs,
  });
  const chapters = (array(pkg.spine.itemref) as any[])
    .map((ref, index) => ({ index, item: items.get(ref.idref) as any }))
    .filter(({ item }) => item && String(item["media-type"]).includes("html"));
  let sections: ReaderBook["sections"] = [];
  // The standard cut, and with it how much of the book's text its blocks hold.
  let held = 0,
    total = 0;
  for (const { index, item } of chapters) {
    const body = await chapter(index, item);
    const blocks = paragraphsOf(body);
    const paragraphs = sentencesOf(body, index, undefined, blocks);
    total += normalizeReaderText(body.text).length;
    held += blocks.reduce((sum, text) => sum + text.length, 0);
    if (paragraphs.length) sections.push(section(index, item, body, paragraphs));
  }
  let carried: Recut | null = null;
  if (total && held / total < LOW_SHARE_BOOK) {
    // The book's paragraphs are not the standard blocks (ADR 0026): each chapter is cut by the first rule that
    // holds its text. Places saved in the standard cut are found again by where their sentence starts.
    sections = [];
    carried = new Map();
    for (const { index, item } of chapters) {
      const body = await chapter(index, item);
      const rule = chapterBlockRule(body, (node) => node.text);
      const paragraphs = sentencesOf(body, index, rule);
      if (paragraphs.length) sections.push({ ...section(index, item, body, paragraphs), ...(rule ? { blocks: rule } : {}) });
      if (!rule) continue;
      const standard = sentencesOf(body, index),
        was = sentencePlaces(body, standard),
        now = sentencePlaces(body, paragraphs, rule);
      for (const [ordinal, old] of standard.entries()) {
        // The sentence that holds the old one's first character; where the chapter's text cannot be walked, the
        // first that holds its text.
        const to = was && now ? now.filter((sentence) => sentence.place <= was[ordinal].place).at(-1) : paragraphs.find((sentence) => sentence.text.includes(old.text));
        const target = to ?? paragraphs[0];
        if (target) carried.set(old.id, { id: target.id, text: target.text, was: old.text });
      }
    }
  }
  if (!sections.length) throw new Error("This EPUB contains no readable text.");
  return {
    sections,
    language: text(pkg.metadata?.language) || "en",
    fingerprint: createHash("sha256").update(buffer).digest("hex"),
    recut: carried,
  };
}
/**
 * Version of extractBook's cut: which text is a sentence and what id it gets. Raise it with any change to that
 * (here, `countedBlocks` or `normalizeReaderText`), so that prepared text kept on disk (server/prepared-text-cache.ts)
 * is made again from the new cut. It changes nothing in the output itself. 2: a book without paragraph elements is
 * cut by another rule (ADR 0026).
 */
export const EXTRACTOR_VERSION = 2;
