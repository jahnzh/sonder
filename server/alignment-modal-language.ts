/** The Modal image is English-only: admit it only when metadata and text both support English.
 * This deliberately errs toward the local CPU for short, multilingual or uncertain text. */
import type { ReaderBook } from "../src/reading-types.ts";
import { language } from "./language.ts";

const ENGLISH = new Set("the and that with was this from they were their which would she his her not have had for you said your what when there could".split(" "));
const OTHER = new Set("und der das eine einer einen ist nicht sich sie mit auf von den dem des hatte ich auch für les des une dans avec était pour elle nous vous est sur que mais los las una para con por del pero sus estaba como ella".split(" "));

export function verifiedEnglishForModal(book: Pick<ReaderBook, "sections" | "language">) {
  if (language(book.language ?? "") !== "en") return false;
  let words = 0, english = 0, other = 0, windowWords = 0, windowEnglish = 0, windowOther = 0;
  const distinct = new Set<string>();
  const foreignWindow = () => windowWords >= 30 && windowOther >= 6 && windowOther * 2 >= windowEnglish;
  for (const section of book.sections) {
    for (const paragraph of section.paragraphs) {
      for (const match of paragraph.text.normalize("NFKC").toLowerCase().matchAll(/\p{L}+/gu)) {
        const word = match[0];
        // Han, kana, Cyrillic and other scripts cannot establish English.
        if (!/^\p{Script=Latin}+$/u.test(word)) return false;
        words++;
        windowWords++;
        if (ENGLISH.has(word)) {
          english++;
          windowEnglish++;
          distinct.add(word);
        }
        if (OTHER.has(word)) {
          other++;
          windowOther++;
        }
        if (windowWords === 200) {
          if (foreignWindow()) return false;
          windowWords = windowEnglish = windowOther = 0;
        }
      }
    }
  }
  if (foreignWindow()) return false;
  return words >= 40 && english >= 10 && distinct.size >= 5 && english >= words * .08 && english > 3 * other;
}
