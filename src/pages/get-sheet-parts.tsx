// What the Get sheets have in common (#604, spec #600 "The sheet"; boards GetAudiobook.dc.html, GetEbook.dc.html):
// book heading, search form, source failures and links, and scrolling the chosen row into view.
import { useLayoutEffect, type FormEvent, type ReactNode } from "react";
import { Button } from "../parts/Button";
import type { LibraryWork } from "../types";
import type { SourceLink } from "./get-source-link";
import { Cover } from "../parts/Cover";
import "./get-audiobook-sheet.css";

export function SearchIcon() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-3.5-3.5" />
    </svg>
  );
}

export function RowChevron() {
  return (
    <svg className="part-row-chevron" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

/** The leaving-the-app mark of a row that opens another site in a new tab (board GetEbook.dc.html). */
export function LeavingMark() {
  return (
    <svg className="get-sheet-leaving" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 5h5v5M19 5l-8 8M11 7H6v11h11v-5" />
    </svg>
  );
}

/**
 * The footer's link to the chosen candidate's own page, a 44 high row opened in a new tab (#889); nothing, and no
 * space, without a link.
 */
export function SourceLinkLine({ link }: { link: SourceLink | null }) {
  if (!link) return null;
  return (
    <a className="get-sheet-source" href={link.href} target="_blank" rel="noopener noreferrer">
      <span className="type-label">{link.text}</span>
      <LeavingMark />
    </a>
  );
}

/**
 * Keeps the chosen row in view when the footer grows over the list (a link, a sentence or a refusal arrives): the body
 * is shorter then, so the row is scrolled back into it. `footerKey` changes with what the footer says.
 */
export function useChosenRowInView(footerKey: string) {
  useLayoutEffect(() => {
    document.querySelector<HTMLElement>('.part-sheet [role="radio"][aria-checked="true"]')?.scrollIntoView({ block: "nearest" });
  }, [footerKey]);
}

/** The book the sheet gets a file for: its cover, the title as the sheet's one heading, the author under it. */
export function GetSheetBook({ work }: { work: (Pick<LibraryWork, "title" | "author" | "cover"> & { workId?: string }) | null }) {
  return (
    <div className="get-sheet-book">
      <Cover className="get-sheet-cover" src={work?.cover} title={work?.title ?? ""} workId={work?.workId} compact />
      <div className="get-sheet-names">
        <h1 className="get-sheet-title type-heading">{work?.title ?? ""}</h1>
        {work?.author && <p className="get-sheet-author type-label">{work.author}</p>}
      </div>
    </div>
  );
}

export function GetSheetSearch({ name, words, onWords, onSearch, submittingDisabled, children }: {
  name: string;
  words: string;
  onWords: (words: string) => void;
  onSearch: () => void;
  submittingDisabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <form
      className="get-sheet-search"
      role="search"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (!submittingDisabled) onSearch();
      }}
    >
      <label className="get-sheet-field">
        <SearchIcon />
        <input
          type="search"
          className="get-sheet-input"
          aria-label={name}
          enterKeyHint="search"
          maxLength={150}
          value={words}
          onChange={(event) => onWords(event.target.value)}
        />
      </label>
      <Button type="submit" disabled={submittingDisabled}>Search</Button>
      {children}
    </form>
  );
}

/** A failing source: "<Source> could not be searched.", the server's sentence, and Retry for that source. */
export function SourceFailureLine({ source, sentence, reason, onRetry }: { source: string; sentence: string; reason: string; onRetry: () => void }) {
  return (
    <div className="get-sheet-failure" role="status">
      <p className="type-label">
        {sentence}
        {reason && <span className="get-sheet-reason"> {reason}</span>}
      </p>
      <Button kind="secondary" aria-label={`Retry ${source}`} onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}
