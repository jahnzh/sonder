// Discover only. A close spelling can suggest a book, never identify a work, edition or download.
import { normaliseQuery } from "./catalogue-provider.ts";
import { languagesNamed, titleLanguages } from "./release-language.ts";

type SearchFields = { names: string[]; languages: string[] };

function folded(text: string) {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[øæœßđłþ]/g, (letter) => ({ ø: "o", æ: "ae", œ: "oe", ß: "ss", đ: "d", ł: "l", þ: "th" })[letter]!)
    .replace(/['’‘]/g, "")
    .match(/\p{N}+(?:[.]\p{N}+)?|\p{L}+/gu)?.join(" ") ?? "";
}

// Only break ties. Han alone is a hint, kana and Hangul are stronger. Avoid guessing from
// a surname, a single accent or an ambiguous word like "die".
function languageHint(query: string) {
  const marked = titleLanguages(query, { strict: true });
  if (marked.length) return marked.length === 1 ? marked[0] : null;
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(query)) return "ja";
  if (/\p{Script=Hangul}/u.test(query)) return "ko";
  if (/\p{Script=Han}/u.test(query)) return "zh";
  const words = folded(query).split(" ");
  if (words.length < 2) return null;
  if (["der", "das", "ein", "eine"].includes(words[0]) || words.includes("und") || /ß/i.test(query)) return "de";
  if (words[0] === "die" && (/[äöü]/i.test(query) || words.some((word) => /(?:ung|heit|keit|schaft|ische|chen)$/.test(word)))) return "de";
  if (words[0] === "the") return "en";
  return null;
}

// One insertion, deletion, substitution or adjacent swap in one substantial word.
// Numbers, short words and non-alphabetic scripts never get a spelling correction.
function oneEdit(a: string, b: string): boolean {
  if (a.length < 5 || b.length < 5 || Math.abs(a.length - b.length) > 1 ||
      !/^[a-z]+$/.test(a) || !/^[a-z]+$/.test(b)) return false;
  if (a.length < b.length) return oneEdit(b, a);
  let i = 0;
  while (i < b.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.slice(i + 1) === b.slice(i);
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

function relevance(query: string, words: string[], names: string[]) {
  if (names.includes(query)) return 3;
  const tokens = names.flatMap((name) => name.split(" "));
  let typo = false;
  for (const word of words) {
    if (tokens.some((token) => token === word ||
        (!/\p{N}/u.test(word) && (word.length >= 3 || /\p{Script=Han}/u.test(word)) && token.includes(word)))) continue;
    if (typo || !tokens.some((token) => oneEdit(word, token))) return 0;
    typo = true;
  }
  return typo ? 1 : 2;
}

/** Local results and relaxed provider results must explain the whole query. A provider's
 * original answer can also match e.g. a subtitle or an alternate title we never see. */
export function rankDiscover<T>(
  query: string, items: T[], fields: (item: T) => SearchFields,
  options: { originalAnswer?: boolean; tieBreak?: (a: T, b: T) => number } = {},
): T[] {
  const text = folded(query);
  if (!text) return [];
  const words = text.split(" ");
  const scored = items.flatMap((item) => {
    const { names, languages } = fields(item);
    const score = relevance(text, words, names.map(folded));
    if (!score && !options.originalAnswer) return [];
    return [{ item, score, codes: languages.flatMap(languagesNamed) }];
  });
  // A full title with a single known language can inform partial matches, even
  // when the words alone say little. Conflicting editions leave provider order intact.
  const exact = new Set(scored.filter((row) => row.score === 3).flatMap((row) => row.codes));
  const hint = languageHint(query) ?? (exact.size === 1 ? [...exact][0] : null);
  const matches = (codes: string[]) => Number(!!hint && codes.includes(hint));
  return scored.sort((a, b) => b.score - a.score || matches(b.codes) - matches(a.codes) ||
    (options.tieBreak?.(a.item, b.item) ?? 0)).map(({ item }) => item);
}

/** One additional cached, metered search only after an empty answer. Use a whole
 * anchor where possible, otherwise a prefix. Never use local/private titles as queries. */
export async function discoverSearch<T>(
  query: string, search: (q: string) => Promise<T[]>, fields: (item: T) => SearchFields,
) {
  const text = folded(query);
  if (!text) return [];
  const direct = await search(query);
  if (direct.length) return rankDiscover(query, direct, fields, { originalAnswer: true });
  const words = text.split(" ");
  const anchors = words.filter((word) => /^[a-z]{4,}$/.test(word));
  if (!anchors.length) return [];
  let relaxed = text;
  if (text === normaliseQuery(query)) {
    const first = anchors[0];
    if (anchors.length < 2 && first.length < 6) return [];
    const anchor = anchors.length > 1 ? first : first.slice(0, 4);
    relaxed = [anchor, ...words.filter((word) => /^\p{N}/u.test(word))].join(" ");
  }
  return rankDiscover(query, await search(relaxed), fields);
}
