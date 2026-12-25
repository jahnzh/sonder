// Discover (#575, spec #572 "Discover"; boards Discover.dc.html, DiscoverResults.dc.html, DiscoverNothing.dc.html,
// DiscoverSeries.dc.html): one search field with Books or Series under it. Before a search it lists the works on the
// server outside the user's library; a book search asks the server, AudiobookDB (audiobooks and series) and Open Library
// (books without an audiobook) at once (#721 part c2) and shows each group when its answer arrives, a failed one with
// its reason and Retry; every row opens its Book page, a series its Series page. "Search for a recording" is
// available as soon as there is a title or author to search. Back restores the search from its history entry.
// A reload runs the query again. Discover-model.ts merges the providers' answers.
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ChevronRight, Headphones, Loader2, Search } from "lucide-react";
import { AuthorLinks } from "../parts/AuthorLinks";
import { BookRow } from "../parts/BookRow";
import { Button } from "../parts/Button";
import { Group } from "../parts/Group";
import { PageHeader } from "../parts/PageHeader";
import { Segmented } from "../parts/Segmented";
import { api, ApiError } from "../lib";
import { refreshLibraryWorks } from "../library-works-store";
import { wantToReadNote } from "../status-lines";
import type { Notify } from "./shared";
import { pageData, setPageData } from "../navigation";
import { writeAddress } from "../routes";
import type { WorkResult } from "../types";
import {
  bookResults,
  creditedTo,
  discoverHandoff,
  keptOf,
  searchWords,
  seriesMatches,
  startRows,
  wantToReadActionName,
  wantToReadTarget,
  withWantToRead,
  type Answer,
  type DiscoverRow,
  type CatalogueHit,
  type DiscoverSegment,
  type SeriesResult,
} from "./discover-model";
import { SeriesListItem } from "./library-series";
import { openSeriesPicker } from "./series-add-sheet";
import "./discover-page.css";

/** Want to read's mark: a bookmark, filled while the book is on it. */
function WantToReadIcon({ on }: { on: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 4h12v16l-6-4-6 4z" />
    </svg>
  );
}

/** A search from the Library starts in Discover with the same words and segment. */
let searchAsked: ReturnType<typeof discoverHandoff> | null = null;
export function askDiscoverSearch(segment: DiscoverSegment, query?: string) {
  searchAsked = discoverHandoff(segment, query);
}

/**
 * This load of the app. Answers kept in a history entry are shown again by Back within the same load; a reload (a new
 * load) runs the kept query again instead of showing what an earlier load received.
 */
const LOAD = Math.random().toString(36).slice(2);

export const AUDIOBOOKDB_FAILED_LINE = "AudiobookDB could not be searched.";
export const OPENLIBRARY_FAILED_LINE = "Open Library could not be searched.";
export const AUDIOBOOKDB_KEY_LINE = "Add the AudiobookDB API key in Settings to search audiobooks";
export const AUDIOBOOKDB_CREDIT = "Data from AudiobookDB";
export const SERVER_FAILED_LINE = "The server could not be searched.";
export const OFFLINE_SEARCH_LINE = "Searching needs a connection.";
/** Series come from AudiobookDB (#721): its search failed; the server's reason follows. */
export const SERIES_FAILED_LINE = "AudiobookDB could not be searched";

const waiting = { state: "waiting" } as const;
const answered = <T,>(value: T): Answer<T> => ({ state: "done", value });

type State = {
  segment: DiscoverSegment;
  text: string;
  searched: string | null;
  works: Answer<WorkResult[]>;
  audiobookdb: Answer<CatalogueHit[]>;
  openlibrary: Answer<CatalogueHit[]>;
  series: Answer<SeriesResult[]>;
};
type BookGroup = "works" | "audiobookdb" | "openlibrary";
const BOOK_GROUPS: readonly BookGroup[] = ["works", "audiobookdb", "openlibrary"];
type SearchGroup = BookGroup | "series";
type Failure = Extract<Answer<never>, { state: "failed" }>;

/** The entry's kept state, its answers only when they came in this load. */
function initialState(author?: string): State {
  const data = pageData();
  const kept = keptOf(data);
  const asked = author ? (kept?.searched === author ? null : discoverHandoff("books", author)) : searchAsked;
  if (!kept || asked)
    return { ...(asked ?? discoverHandoff("books")), works: waiting, audiobookdb: waiting, openlibrary: waiting, series: waiting };
  const saved = data as { discoverLoad?: string; discoverFailures?: Partial<Record<SearchGroup, Failure>> };
  const sameLoad = saved.discoverLoad === LOAD;
  const keep = <T,>(group: SearchGroup, value: T[] | undefined): Answer<T[]> =>
    sameLoad ? saved.discoverFailures?.[group] ?? (value ? answered(value) : waiting) : waiting;
  return {
    segment: kept.segment,
    text: kept.text,
    searched: kept.searched,
    works: keep("works", kept.works),
    audiobookdb: keep("audiobookdb", kept.audiobookdb),
    openlibrary: keep("openlibrary", kept.openlibrary),
    series: keep("series", kept.series),
  };
}

export function DiscoverPage({
  author,
  admin,
  mayGet,
  online,
  onBook,
  savedSeries,
  onSeries,
  onRecording,
  onConnect,
  notify,
}: {
  /** An author's page (`#discover/author/<name>`): the same search for the name, only what is credited to the author. */
  author?: string;
  admin: boolean;
  /** The account may Get (src/access.ts): "Search for a recording". */
  mayGet: boolean;
  online: boolean;
  onBook: (workId: string) => void;
  savedSeries?: readonly { id: string }[];
  onSeries: (id: string) => void;
  onRecording: (query: string) => void;
  onConnect: () => void;
  /** Says what a row's Want to read action did. */
  notify?: Notify;
}) {
  const [state, setState] = useState(() => initialState(author));
  const [start, setStart] = useState<Answer<WorkResult[]>>(waiting);
  const field = useRef<HTMLInputElement>(null);
  const recordingHint = useId();
  // Track requests per source. A new query invalidates all of them, a retry only its own.
  const requests = useRef<Partial<Record<SearchGroup, symbol>>>({});
  // The search the requests are for, counted by resetSearch, and that of this render.
  const latest = useRef(0);
  const [search, setSearch] = useState(0);
  const beginRequest = (group: SearchGroup) => {
    const id = Symbol(group);
    requests.current[group] = id;
    return () => requests.current[group] === id;
  };
  const { segment, text, searched } = state;

  useEffect(() => {
    const asked = searchAsked;
    searchAsked = null;
    if (asked && !asked.searched) field.current?.focus();
  }, []);

  // The entry keeps the query, the segment and the answers (#455): Back to it shows them as they were left.
  // Only while Discover's own entry is the current one: under the Get sheet without a book after a reload (#576) the
  // current entry is the sheet's, whose kept search this would replace.
  useEffect(() => {
    if (location.hash !== writeAddress(author ? { name: "author", author } : { name: "discover" })) return;
    const done = <T,>(answer: Answer<T>) => (answer.state === "done" ? answer.value : undefined);
    const failures: Partial<Record<SearchGroup, Failure>> = {};
    for (const group of [...BOOK_GROUPS, "series"] as const) {
      const answer = state[group];
      if (answer.state === "failed") failures[group] = answer;
    }
    setPageData({
      discover: {
        segment,
        text,
        searched,
        works: done(state.works),
        audiobookdb: done(state.audiobookdb),
        openlibrary: done(state.openlibrary),
        series: done(state.series),
      },
      discoverLoad: LOAD,
      discoverFailures: failures,
    });
  }, [author, segment, text, searched, state.works, state.audiobookdb, state.openlibrary, state.series]);

  // Before a search: the works on the server that are not in the user's library.
  useEffect(() => {
    if (!online || searched || segment !== "books") return;
    let active = true;
    api<{ works: WorkResult[] }>("/works")
      .then((answer) => active && setStart(answered(answer.works)))
      .catch(() => active && setStart({ state: "failed" }));
    return () => {
      active = false;
    };
  }, [online, searched, segment]);

  const searchBooks = (words: string, groups: readonly BookGroup[]) => {
    const q = encodeURIComponent(words);
    // The requests go at once; each group shows when its own answer arrives.
    if (groups.includes("works")) {
      const current = beginRequest("works");
      api<{ works: WorkResult[] }>(`/works?q=${q}`)
        .then((answer) => current() && setState((s) => ({ ...s, works: answered(creditedTo(answer.works, author)) })))
        .catch(() => current() && setState((s) => ({ ...s, works: { state: "failed" } })));
    }
    // A provider's failure keeps its reason (#716/#717); without a key (409) AudiobookDB is not set up.
    const failure = (error: unknown): Answer<CatalogueHit[]> =>
      error instanceof ApiError
        ? { state: "failed", reason: error.status >= 500 || error.status === 409 ? error.message : null, missingKey: error.status === 409 }
        : { state: "failed", reason: null };
    for (const provider of ["audiobookdb", "openlibrary"] as const) {
      if (!groups.includes(provider)) continue;
      const current = beginRequest(provider);
      api<{ books?: CatalogueHit[] }>(`/discover/${provider}?q=${q}`)
        .then((answer) => current() && setState((s) => ({ ...s, [provider]: answered(creditedTo(answer.books ?? [], author)) })))
        .catch((error: unknown) => current() && setState((s) => ({ ...s, [provider]: failure(error) })));
    }
  };
  const searchSeries = (words: string) => {
    const current = beginRequest("series");
    api<SeriesResult[]>(`/discover/series?q=${encodeURIComponent(words)}`)
      .then((answer) => current() && setState((s) => ({ ...s, series: answered(creditedTo(answer, author)) })))
      .catch((error: Error) => current() && setState((s) => ({ ...s, series: { state: "failed", reason: error.message } })));
  };
  // Both segments use the same series search. Resume only missing answers after Back, including
  // the book sources when switching from a Series-only search to Books for the first time.
  const pendingBooks = BOOK_GROUPS.filter((group) => state[group].state === "waiting");
  useEffect(() => {
    // An effect of a render before the new search can still run after resetSearch: it would ask the old words again and
    // mark every source as asked, and the new words would never be asked.
    if (!online || !searched || search !== latest.current) return;
    const missing = pendingBooks.filter((group) => !requests.current[group]);
    if (segment === "books" && missing.length) searchBooks(searched, missing);
    if (state.series.state === "waiting" && !requests.current.series) searchSeries(searched);
  });

  const retry = (group: SearchGroup) => {
    delete requests.current[group];
    setState((s) => ({ ...s, [group]: waiting }));
  };
  const typedWords = searchWords(text);
  const busy = online && !!searched && (state.series.state === "waiting" || (segment === "books" && pendingBooks.length > 0));
  const canSubmit = online && !!typedWords && (!busy || typedWords !== searched);
  const resetSearch = (next: DiscoverSegment, value: string, words: string | null) => {
    requests.current = {};
    setSearch(++latest.current);
    setState({ segment: next, text: value, searched: words, works: waiting, audiobookdb: waiting, openlibrary: waiting, series: waiting });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!typedWords || !canSubmit) return;
    field.current?.blur();
    resetSearch(segment, text, typedWords);
  };
  const choose = (next: DiscoverSegment) => {
    if (typedWords === searched) setState((s) => ({ ...s, segment: next }));
    else resetSearch(next, text, typedWords);
  };
  const changeText = (value: string) => {
    if (value.trim()) setState((s) => ({ ...s, text: value }));
    else resetSearch(segment, value, null);
  };

  // Want to read on a row (#721 part c1): the row's own action, by work id, until the answers are read again.
  const [tapped, setTapped] = useState<Record<string, boolean>>({});
  const [wanting, setWanting] = useState<string | null>(null);
  // A catalogue row's work (`work-abdb-<id>`, `work-ol-<id>`, #721 part c2) is made by its first PUT: the answered work
  // id is the one a second tap takes off Want to read.
  const [made, setMade] = useState<Record<string, string>>({});
  const toggleWantToRead = async (row: DiscoverRow) => {
    const on = !row.wantToRead;
    const target = wantToReadTarget(row.workId, made);
    setWanting(row.workId);
    try {
      const answer = await api<{ workId?: string }>(`/works/${encodeURIComponent(target)}/want-to-read`, { method: on ? "PUT" : "DELETE" });
      if (on && answer?.workId && answer.workId !== row.workId) setMade((m) => ({ ...m, [row.workId]: answer.workId! }));
      setTapped((t) => ({ ...t, [row.workId]: on }));
      notify?.(wantToReadNote(on));
      window.dispatchEvent(new Event("sonder:library-changed"));
      await refreshLibraryWorks().catch(() => {});
    } catch (error) {
      notify?.((error as Error).message, true);
    } finally {
      setWanting(null);
    }
  };
  // Keep structured catalogue credits so a comma in a single name is not a separator.
  const credits = new Map<string, string[]>();
  for (const source of [state.openlibrary, state.audiobookdb]) {
    if (source.state === "done") for (const hit of source.value) credits.set(hit.workId, hit.authors);
  }
  // The server has a work's authors as one text; its catalogue hit with the same text names them one by one.
  for (const source of [state.works, start]) {
    if (source.state === "done")
      for (const work of source.value) if (credits.get(work.workId)?.join(", ") !== work.author) credits.set(work.workId, [work.author]);
  }
  const rows = (list: DiscoverRow[]) =>
    list.map((listed) => {
      const row = withWantToRead(listed, tapped[listed.workId]);
      const names = credits.get(row.workId) ?? [];
      const byline = names.join(", ");
      return (
        <BookRow
          key={row.workId}
          title={row.title}
          status={row.status}
          linkedStatus={byline && row.status.startsWith(byline) ? (
            <><AuthorLinks names={names} current={author} />{row.status.slice(byline.length)}</>
          ) : undefined}
          cover={row.cover}
          workId={row.workId}
          onClick={() => onBook(row.workId)}
          action={
            <Button
              kind="quiet"
              label={wantToReadActionName(row)}
              aria-pressed={row.wantToRead}
              disabled={!online || wanting === row.workId}
              icon={<WantToReadIcon on={row.wantToRead} />}
              onClick={() => void toggleWantToRead(row)}
            />
          }
        />
      );
    });
  const failed = (line: string, group: SearchGroup, reason: string | null = null) => (
    <div className="discover-failed" role="alert">
      <p className="discover-failed-text type-label">
        <span>{line}</span>
        {reason && <span className="discover-failed-reason">{reason}</span>}
      </p>
      <Button kind="secondary" disabled={!online} onClick={() => retry(group)}>
        Retry
      </Button>
    </div>
  );
  const recordingRow = !author && segment === "books" && typedWords && mayGet && online && (
    <Group label="Search for a recording">
      <li>
        <button
          type="button"
          className="discover-recording"
          aria-label={`Search for a recording of “${typedWords}”`}
          aria-describedby={recordingHint}
          onClick={() => onRecording(typedWords)}
        >
          <span className="discover-recording-icon"><Headphones size={20} aria-hidden="true" /></span>
          <span className="discover-recording-text">
            <span className="type-body">Search for a recording</span>
            <span id={recordingHint} className="discover-recording-line type-label">Compare recordings and check availability</span>
          </span>
          <ChevronRight className="discover-chevron" size={16} aria-hidden="true" />
        </button>
      </li>
    </Group>
  );

  const credit = (
    <p className="discover-credit type-label">
      <a href="https://audiobookdb.org" target="_blank" rel="noreferrer">
        {AUDIOBOOKDB_CREDIT}
      </a>
    </p>
  );
  const matches = seriesMatches(state.series, author ? "series" : segment, savedSeries);
  const seriesGroup = searched && matches.count > 0 && (
    <Group
      caption={`Series · ${matches.count}`}
      info={matches.count > matches.rows.length && (
        <Button kind="quiet" onClick={() => setState((s) => ({ ...s, segment: "series", text: searched }))}>
          Show all series
        </Button>
      )}
    >
      {matches.rows.map((series) => (
        <SeriesListItem
          key={series.id}
          linkedLine={series.author ? (
            <><AuthorLinks names={[series.author]} current={author} />{series.line.slice(series.author.length)}</>
          ) : undefined}
          row={{ id: series.id, name: series.name, line: series.line, covers: [series.cover, null, null], current: false }}
          beside={false}
          onOpen={onSeries}
          action={
            <Button
              kind="secondary"
              aria-label={`Choose books from ${series.name} ${series.line}`.trim()}
              disabled={!online}
              onClick={() => openSeriesPicker(series.id)}
            >
              Choose books
            </Button>
          }
        />
      ))}
    </Group>
  );
  let body: React.ReactNode = null;
  if (!searched && segment === "books") {
    const list = start.state === "done" ? startRows(start.value) : [];
    body = list.length ? <Group caption="On the server, not in your library">{rows(list)}</Group> : null;
  } else if (searched && segment === "books") {
    const results = bookResults({ server: state.works, audiobookdb: state.audiobookdb, openlibrary: state.openlibrary, mayGet });
    const titles = author ? [...(results.server ?? []), ...(results.audiobookdb ?? []), ...(results.openlibrary ?? [])] : [];
    body = (
      <>
        {seriesGroup}
        {author && state.series.state === "failed" && failed(SERIES_FAILED_LINE, "series", state.series.reason)}
        {titles.length > 0 && <Group caption={`Books · ${titles.length}`}>{rows(titles)}</Group>}
        {results.nothing && !matches.count && state.series.state !== "waiting" ? (
          <div className="discover-nothing" role="status">
            <p className="discover-nothing-title type-body">No books found</p>
            <p className="type-label">
              {results.audiobookdbMissingKey
                ? `Nothing on the server or on Open Library matches “${searched}”.`
                : `Nothing on the server, on AudiobookDB or on Open Library matches “${searched}”.`}
            </p>
          </div>
        ) : (
          <>
            {results.serverFailed && failed(SERVER_FAILED_LINE, "works")}
            {!author && !!results.server?.length && <Group caption="On the server">{rows(results.server)}</Group>}
            {results.audiobookdbFailed && failed(AUDIOBOOKDB_FAILED_LINE, "audiobookdb", results.audiobookdbFailed.reason)}
            {!!results.audiobookdb?.length && (
              <>
                {!author && <Group caption="From AudiobookDB">{rows(results.audiobookdb)}</Group>}
                {credit}
              </>
            )}
            {results.openlibraryFailed && failed(OPENLIBRARY_FAILED_LINE, "openlibrary", results.openlibraryFailed.reason)}
            {!author && !!results.openlibrary?.length && <Group caption="From Open Library">{rows(results.openlibrary)}</Group>}
          </>
        )}
        {seriesGroup && !results.audiobookdb?.length && credit}
        {results.audiobookdbMissingKey && admin && (
          <p className="discover-line type-label">
            <button type="button" className="discover-link" onClick={onConnect}>
              {AUDIOBOOKDB_KEY_LINE}
            </button>
          </p>
        )}
      </>
    );
  } else if (searched) {
    const found = state.series;
    body =
      found.state === "failed" ? (
        failed(found.reason ? `${SERIES_FAILED_LINE} · ${found.reason.replace(/\.$/, "")}` : SERIES_FAILED_LINE, "series")
      ) : found.state === "done" ? (
        seriesGroup ? (
          <>
            {seriesGroup}
            {credit}
          </>
        ) : (
          <div className="discover-nothing" role="status">
            <p className="type-label">No series found.</p>
          </div>
        )
      ) : null;
  }
  return (
    <section className="discover-page" aria-label={author ?? "Discover"}>
      <PageHeader title={author ?? "Discover"} back={!!author} />
      {author ? (
        <p className="discover-line type-label">{online ? "Author" : OFFLINE_SEARCH_LINE}</p>
      ) : (
      <div className="discover-head">
        <form role="search" onSubmit={submit}>
          <label className="discover-field">
            <Search size={18} aria-hidden="true" />
            <input
              ref={field}
              className="discover-input"
              data-search-key=""
              type="search"
              enterKeyHint="search"
              aria-label={segment === "books" ? "Search for a book" : "Search for a series"}
              placeholder={segment === "books" ? "Title, author or series" : "Series name or author"}
              value={text}
              maxLength={150}
              onChange={(event) => changeText(event.target.value)}
            />
          </label>
          <Button kind="primary" type="submit" disabled={!canSubmit}>
            Search
          </Button>
        </form>
        <Segmented
          label="Search for"
          options={[
            { value: "books", label: "Books" },
            { value: "series", label: "Series" },
          ]}
          value={segment}
          onChange={choose}
        />
        {!online ? (
          <p className="discover-line type-label" role="status">
            {OFFLINE_SEARCH_LINE}
          </p>
        ) : null}
        {online && !typedWords && text.trim() && <p className="discover-line type-label">Enter at least two characters.</p>}
        {online && !text.trim() && (
          <p className="discover-line type-label">
            {segment === "books"
              ? "Open a book to see its files, or use the bookmark to save it to Want to read."
              : "Find a series to browse its books in order."}
          </p>
        )}
      </div>
      )}
      {recordingRow}
      {busy && (
        <p className="discover-searching type-label" role="status">
          <Loader2 size={16} className="spin" aria-hidden="true" /> Searching for “{searched}”…
        </p>
      )}
      <div className="discover-results" aria-busy={busy || undefined}>
        {body}
      </div>
    </section>
  );
}
