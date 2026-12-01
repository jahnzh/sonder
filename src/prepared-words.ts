// The words of the prepared text for the Guide's lookup (#936): the word under a long press, a selected phrase, and
// the neutral mark on the looked-up words. A sentence may stand in several elements (its `data-s` spans) and hold
// inline markup, so its text is read as the page holds it: its text nodes in order, joined. A character offset is an
// offset into that text, as `textOf` of the prepared view gives it.

/** A sentence's text as the page holds it, and where each of its text nodes starts in it. */
export type SentenceText = { whole: string; nodes: { node: Text; start: number }[] };

export function sentenceText(elements: readonly Element[]): SentenceText {
  const nodes: SentenceText["nodes"] = [];
  let whole = "";
  for (const element of elements) {
    const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      nodes.push({ node: node as Text, start: whole.length });
      whole += (node as Text).data;
    }
  }
  return { whole, nodes };
}

const WORD = /[\p{L}\p{N}\p{M}]/u;
/** An apostrophe or a hyphen joins two runs of letters into one word ("Katia's", "Gore-Gore"). */
const JOINER = /['’‐‑-]/u;

/**
 * The word at a character offset of a text: the run of letters and digits it is in, joined across an apostrophe or a
 * hyphen between letters. An offset just after a word (a caret at its end) is that word. Null where there is none
 * (a space, punctuation).
 */
export function wordAround(text: string, offset: number): { start: number; end: number } | null {
  const isWord = (at: number) => at >= 0 && at < text.length && WORD.test(text[at]!);
  const joins = (at: number) => at > 0 && at < text.length - 1 && JOINER.test(text[at]!) && isWord(at - 1) && isWord(at + 1);
  let at = isWord(offset) ? offset : isWord(offset - 1) ? offset - 1 : -1;
  if (at < 0) return null;
  let start = at;
  while (isWord(start - 1) || joins(start - 1)) start--;
  let end = at + 1;
  while (isWord(end) || joins(end)) end++;
  return { start, end };
}

/** The offset in the sentence's text of a caret in one of its text nodes; null for a node that is not its own. */
export function offsetIn(sentence: SentenceText, node: Node, offset: number): number | null {
  const found = sentence.nodes.find((item) => item.node === node);
  return found ? found.start + Math.min(offset, found.node.length) : null;
}

/** A range over the sentence's characters from `start` to `end`. */
export function rangeOver(sentence: SentenceText, start: number, end: number): Range | null {
  const first = sentence.nodes.find((item) => start >= item.start && start < item.start + item.node.length);
  const last = [...sentence.nodes].reverse().find((item) => end > item.start && end <= item.start + item.node.length);
  if (!first || !last) return null;
  const range = first.node.ownerDocument.createRange();
  range.setStart(first.node, start - first.start);
  range.setEnd(last.node, end - last.start);
  return range;
}

/** The caret at a point of the window: the text node and the offset in it, by either browser's call. */
export function caretAt(doc: Document, x: number, y: number): { node: Node; offset: number } | null {
  const position = (doc as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null }).caretPositionFromPoint?.(x, y);
  if (position) return { node: position.offsetNode, offset: position.offset };
  const range = (doc as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null }).caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

/** Whether a point lies on one of a range's line boxes, with a little room around them. */
export function rangeHolds(range: Range, x: number, y: number, slack = 2) {
  return Array.from(range.getClientRects()).some((rect) => x >= rect.left - slack && x <= rect.right + slack && y >= rect.top - slack && y <= rect.bottom + slack);
}

/** The class of the neutral mark on the looked-up words (prepared-text.css): never the narration's accent. */
export const LOOKUP_MARK = "sonder-lookup";

/** The class of a Term highlight (#937, prepared-text.css): a dotted underline, a tap opens its Lookup card. */
export const TERM_MARK = "sonder-term-mark";

/** Marks the sentence's characters from `start` to `end`: each text node's share in an element of its own. */
export function markRange(sentence: SentenceText, start: number, end: number, className: string = LOOKUP_MARK): HTMLElement[] {
  const marks: HTMLElement[] = [];
  for (const { node, start: at } of sentence.nodes) {
    const from = Math.max(start, at) - at, to = Math.min(end, at + node.length) - at;
    if (to <= from) continue;
    let piece = node;
    if (from > 0) piece = piece.splitText(from);
    if (to - from < piece.length) piece.splitText(to - from);
    const mark = node.ownerDocument.createElement("span");
    mark.className = className;
    piece.replaceWith(mark);
    mark.append(piece);
    marks.push(mark);
  }
  return marks;
}

/** Takes the marks out again, joining the text they split. */
export function unmark(marks: readonly HTMLElement[]) {
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    mark.replaceWith(...Array.from(mark.childNodes));
    parent.normalize();
  }
}
