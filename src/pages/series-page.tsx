// The Series page (#562, spec #560 "The Series page"; boards Series.dc.html, SeriesMore.dc.html, DesktopSeries.dc.html
// for the column): `#series/<id>` for a saved series. The Page header (the back button named after where it goes, the
// series' name as its Title), the intro line, Books · N with the series rows, Related works · N, then Remove series.
// It replaced the series dialog (#569) for a saved series and for one that is not saved (#564). A row's Add
// opens the Add sheet (#563) at `#series/<id>/add`, over the page. The words and
// rules are in series-model.ts; the books in the library come from the library by work on this device (#528).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, userId } from "../lib";
import { refreshLibraryWorks, useLibraryDecided, useStoredWorksWithPlaces } from "../library-works-store";
import { useAddress } from "../navigation";
import { LEAVING_MS, pageLeaving } from "../page-leaving";
import { AuthorLinks } from "../parts/AuthorLinks";
import { BookRow } from "../parts/BookRow";
import { Button } from "../parts/Button";
import { Group } from "../parts/Group";
import { PageHeader } from "../parts/PageHeader";
import { Row } from "../parts/Row";
import { InfoMark } from "../parts/Tooltip";
import { useOpenListen } from "../open-listen";
import { normalizeSeriesLanguage } from "../series-selection";
import { forgetSeriesAnswer, isNoConnection, keepSeriesAnswer, seriesAnswerKey, storedSeriesAnswer } from "../series-store";
import { tip } from "../tooltip-texts";
import type { Book } from "../types";
import { chosenRecording } from "./book-model";
import { openAddSheet, openSeriesPicker, SeriesAddSheet } from "./series-add-sheet";
import { SeriesRemoveDialog } from "./series-remove-dialog";
import { SeriesBookSheet } from "./series-book-sheet";
import { preferredSeriesLanguage, type SeriesAddResult, type SeriesAddSeries } from "./series-add-model";
import { DISMISS_LABEL, NEW_CARD_LINE, NEW_MARK, seriesPageModel, withoutNew, type SeriesPageSeries, type SeriesRow } from "./series-model";
import { MATCH_SERIES_AUTOMATICALLY, seriesMatchLine, type SeriesMatchStatus } from "./metadata-compare-model";
import "./series-page.css";

/** The preferred language of a series' books, under the key the series dialog of an older build keeps it. */
export const SERIES_LANGUAGE_KEY = "sonder-series-language";
export function seriesLanguage(): string {
  try {
    return normalizeSeriesLanguage(localStorage.getItem(SERIES_LANGUAGE_KEY) || navigator.language || "en") || "en";
  } catch {
    return normalizeSeriesLanguage(navigator.language || "en") || "en";
  }
}

type SavedSeries = SeriesAddSeries;

/** While a book of the series is on its way (a search or a download), the page reads the series again this often. */
export const SERIES_SAVED_POLL_MS = 2500;

/** Without a connection the page asks for the series again this often, until it is answered (#568). */
export const SERIES_OFFLINE_RETRY_MS = 5000;

/**
 * The series last read, by account and id: Back to the page shows it at once (and so at its scroll position) while
 * it is read again.
 */
const lastRead = new Map<string, { series: SavedSeries; saved: boolean }>();

type Props = {
  id: string;
  admin: boolean;
  /** The account may Get (src/access.ts): the Add sheet's Get switches, a book's search sheet and the run line. */
  mayGet: boolean;
  online: boolean;
  /** Every book of `GET /api/books` the app holds: the recordings as the player plays them. */
  books: Book[];
  /** Grows when a series was saved or removed: the page reads the series again. */
  revision: number;
  /** Save series saved the series: the app reads its saved series and library again. */
  onSaved: (result: SeriesAddResult) => void;
  /** Opened directly from Discover or a book, with no series page beneath it. */
  pickerOnly?: boolean;
  /** The series was removed. */
  onRemoved: () => void;
  /**
   * The page stands beside the Library's list of saved series (a desktop, #567; board DesktopSeries.dc.html): the
   * Library holds the page's Title and the way back, so the series' name is a heading with the intro beside it.
   */
  beside?: boolean;
};

function PlayIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor">
      <path d="M8 5l11 7-11 7z" />
    </svg>
  );
}

/** Something of the series is moving: a series search waits or runs, or a download is on its way. */
function moving(series: SavedSeries | null) {
  return !!series?.works.some(
    (work) =>
      work.acquisition?.audio?.status === "pending" ||
      work.acquisition?.audio?.status === "searching" ||
      work.acquisition?.ebook?.status === "pending" ||
      work.acquisition?.ebook?.status === "searching" ||
      work.mediaState?.state === "queued",
  );
}

export function SeriesPage({ id, admin, mayGet, online, books, revision, onSaved, onRemoved, beside = false, pickerOnly = false }: Props) {
  const address = useAddress();
  const openListen = useOpenListen();
  const library = useStoredWorksWithPlaces();
  // Which of the series' books are in the library decides what stands above Remove series (Match all automatically) and
  // each row's action: until the library is known the page is still loading, so its rows do not move under a tap (#820).
  const libraryKnown = useLibraryDecided();
  const key = `${userId()}:${id}`;
  // AudiobookDB's id (#721): text; an address from before (a Hardcover number) finds no saved series.
  const seriesId = id;
  const [series, setSeries] = useState<SavedSeries | null>(() => pickerOnly ? null : lastRead.get(key)?.series ?? null);
  // This account saved the series; a series that is not saved is AudiobookDB's, with Save series (#564).
  const [saved, setSaved] = useState(() => lastRead.get(key)?.saved ?? true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // The server could not be reached: the page shows the series this device kept, with the No connection card (#568).
  // The browser going offline says so at once; a read that is answered says the connection is back.
  const [offline, setUnreached] = useState(!online);
  // The page is left or its series was removed: an answer still on its way changes nothing. Without this, removing
  // the series read it once more (the revision grows), and showed the series just removed as not saved, over the
  // Library (#567).
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);
  const [removeOpen, setRemoveOpen] = useState(false);
  // The preferred language: the Add sheet changes it, for the page under it too.
  const [choice, setChoice] = useState<{ key: string; language: string } | null>(null);
  const languageOverride = choice?.key === key ? choice.language : undefined;
  const language = preferredSeriesLanguage(series, seriesLanguage(), languageOverride);
  const changeLanguage = (next: string) => {
    setChoice({ key, language: next });
    try {
      localStorage.setItem(SERIES_LANGUAGE_KEY, next);
    } catch {
      // Without storage the language holds for this page only.
    }
  };
  // When the series was last read (#898): the run line counts the seconds to the next search from it.
  const [readAt, setReadAt] = useState(() => Date.now());
  const [clock, setClock] = useState(() => Date.now());
  /** Dismiss of the New card: sending, and its failure, shown on the card. */
  const [dismissing, setDismissing] = useState(false);
  const [dismissError, setDismissError] = useState("");

  const load = useCallback(
    async (refresh = false) => {
      if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(seriesId)) {
        address.navigate({ name: "library" }, { replace: true });
        return;
      }
      if (gone.current) return;
      const language = encodeURIComponent(seriesLanguage());
      // Not the browser's HTTP cache: without a connection it would answer as if the server had (Firefox does), and
      // the page would offer what cannot be done; the device's own copy stands in for it (#568).
      const fresh = { cache: "no-store" as const };
      const show = (value: SavedSeries, isSaved: boolean, unreached = false) => {
        lastRead.set(key, { series: value, saved: isSaved });
        setSeries(value);
        setReadAt(Date.now());
        setClock(Date.now());
        setSaved(isSaved);
        setError("");
        setUnreached(unreached);
      };
      try {
        // Whether this account saved the series (spec #560 "The Series page"): its saved series, or AudiobookDB's.
        const list = await api<{ id: string }[]>("/series", fresh);
        if (gone.current) return;
        if (list.some((item) => item.id === seriesId)) {
          const value = await api<SavedSeries>(`/series/${encodeURIComponent(seriesId)}${refresh ? "?refresh=1" : ""}`, fresh);
          if (gone.current) return;
          show(value, true);
          // The last answer of a saved series opened on this device: shown without a connection (#568).
          void keepSeriesAnswer(seriesAnswerKey(seriesId), value);
          return;
        }
        // Not saved by this account: the page of AudiobookDB's series, with Save series. A copy this device kept from
        // when it was saved is not this series any more.
        void forgetSeriesAnswer(seriesAnswerKey(seriesId));
        const value = await api<SavedSeries>(`/discover/series/${encodeURIComponent(seriesId)}?language=${language}`, fresh);
        if (gone.current) return;
        show(value, false);
      } catch (reason) {
        if (gone.current) return;
        // No connection: the saved series this page holds, else the one this device kept; a series this device never
        // opened, or one that is not saved (it needs a connection), shows the Library.
        if (!pickerOnly && isNoConnection(reason)) {
          const held = lastRead.get(key);
          const kept = held?.saved ? held.series : await storedSeriesAnswer<SavedSeries>(seriesAnswerKey(seriesId));
          if (gone.current) return;
          if (kept) show(kept, true, true);
          else if (pageLeaving()) setTimeout(() => void (gone.current || load()), LEAVING_MS);
          else address.navigate({ name: "library" }, { replace: true });
          return;
        }
        // A series that cannot be read at all: the message, and Back.
        setError((reason as Error).message);
      }
    },
    [key, seriesId, pickerOnly],
  );
  useEffect(() => {
    setRemoveOpen(false);
    setDismissError("");
    void load();
  }, [load]);
  // A series was saved or removed elsewhere in the app: the series and the library by work are read again.
  const previousRevision = useRef(revision);
  useEffect(() => {
    if (pickerOnly || revision === previousRevision.current) return;
    previousRevision.current = revision;
    void load();
    void refreshLibraryWorks().catch(() => {});
  }, [revision, load, pickerOnly]);
  // The connection is back: the page reads the series again (#568). The browser's word is not always given (a network
  // that answers nothing, a browser that does not say it is back online), so without a connection it also asks again
  // every few seconds.
  const wasOnline = useRef(online);
  useEffect(() => {
    if (!online) setUnreached(true);
    else if (!wasOnline.current) void load();
    wasOnline.current = online;
  }, [online, load]);
  useEffect(() => {
    if (!offline) return;
    const timer = setInterval(() => void load(), SERIES_OFFLINE_RETRY_MS);
    return () => clearInterval(timer);
  }, [offline, load]);
  const isMoving = !pickerOnly && moving(series);
  useEffect(() => {
    if (!isMoving) return;
    const timer = setInterval(() => void load(), SERIES_SAVED_POLL_MS);
    return () => clearInterval(timer);
  }, [isMoving, load]);

  // While the queue waits to start the series' next search, the run line counts down each second (#898).
  const counting = !!series?.queue?.nextAt && !offline;
  useEffect(() => {
    if (!counting) return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [counting]);
  const elapsed = Math.max(0, clock - readAt);
  const model = useMemo(
    () => (series && libraryKnown ? seriesPageModel(series, { library, admin, mayGet, language, offline, saved, elapsed }) : null),
    [series, libraryKnown, library, admin, mayGet, language, offline, saved, elapsed],
  );

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const retryRefresh = () => run(() => load(true));
  // Stop searching for this series, and Resume what was stopped (#898).
  const steerQueue = (step: "stop" | "resume") =>
    run(async () => {
      await api(`/series/${encodeURIComponent(seriesId)}/queue/${step}`, { method: "POST", body: JSON.stringify({}) });
      await load();
    });
  // Dismiss: acknowledges every work the answer marks new; the card and the marks clear, then the series is read again.
  const dismiss = async (bookIds: string[]) => {
    setDismissing(true);
    setDismissError("");
    try {
      await api(`/series/${encodeURIComponent(seriesId)}/ack`, { method: "POST", body: JSON.stringify({ bookIds }) });
      setSeries((current) => {
        if (!current) return current;
        const cleared = withoutNew(current);
        lastRead.set(key, { series: cleared, saved: true });
        return cleared;
      });
      void load();
    } catch (reason) {
      setDismissError((reason as Error).message);
    } finally {
      setDismissing(false);
    }
  };
  const play = (workId: string) => {
    const work = library.get(workId);
    const recording = work ? chosenRecording(work) : null;
    const book = recording && books.find((b) => b.recordingId === recording.recordingId);
    if (book) openListen(book);
  };
  const retry = (row: SeriesRow) =>
    run(async () => {
      const action = row.action;
      if (action?.kind === "retry-search") {
        for (const kind of action.kinds)
          await api(`/series/${encodeURIComponent(seriesId)}/works/${encodeURIComponent(row.bookId)}/acquisition/retry`, { method: "POST", body: JSON.stringify({ kind }) });
      } else if (action?.kind === "retry-download" && row.workId) {
        await api(`/works/${encodeURIComponent(row.workId)}/media/retry`, { method: "POST" });
        await refreshLibraryWorks().catch(() => {});
      }
      await load();
    });

  const renderRow = (row: SeriesRow) => {
    // A book a series search was asked for opens its search sheet (#898); the sheet opens the Book page.
    const open = row.searchSheet
      ? () => address.navigate({ name: "series-book", id: seriesId, bookId: row.bookId })
      : row.workId
        ? () => address.navigate({ name: "book", workId: row.workId! })
        : undefined;
    const action =
      row.action?.kind === "add" ? (
        <Button kind="secondary" aria-label={`Add ${row.title}`} disabled={row.actionOff} onClick={() => openAddSheet(seriesId, row.bookId)}>
          Add
        </Button>
      ) : row.action?.kind === "retry-search" || row.action?.kind === "retry-download" ? (
        <Button kind="secondary" aria-label={`Retry ${row.title}`} disabled={busy || row.actionOff} onClick={() => void retry(row)}>
          Retry
        </Button>
      ) : row.action?.kind === "play" ? (
        <Button kind="primary" className="series-page-play" icon={<PlayIcon />} label={`Listen to ${row.title}`} onClick={() => play(row.workId!)} />
      ) : undefined;
    return (
      <BookRow
        key={row.bookId}
        title={row.title}
        status={row.status}
        lead={row.isNew ? NEW_MARK : null}
        cover={row.cover}
        number={row.label ?? row.number}
        marks={row.marks}
        progress={row.progress}
        failed={row.failed}
        onClick={open}
        action={action}
        raised={row.action?.kind === "play"}
      />
    );
  };

  const picker = address.route.name === "series-add" && (
    <SeriesAddSheet
      seriesId={seriesId}
      series={series}
      saved={saved}
      mayGet={mayGet}
      online={!offline && online}
      language={language}
      languageOverride={languageOverride}
      onLanguage={changeLanguage}
      loadError={error}
      onRetry={() => void retryRefresh()}
      onAdded={(result) => {
        // A direct add leaves the sheet immediately. Never reuse the pre-add list on the next visit.
        lastRead.delete(key);
        onSaved(result);
      }}
    />
  );
  if (pickerOnly) return picker;
  const intro = series?.author && model?.intro.startsWith(series.author)
    ? <><AuthorLinks names={[series.author]} />{model.intro.slice(series.author.length)}</>
    : model?.intro;

  return (
    <section className="series-page" aria-label="Series">
      {beside ? (
        <div className="series-page-beside-head">
          <h2 className="type-heading">{model?.title ?? ""}</h2>
          <span className="type-label">{model ? intro : error ? "" : "Loading…"}</span>
        </div>
      ) : (
        <>
          <PageHeader title={model?.title ?? ""} back />
          {model && <p className="series-page-intro type-label">{intro}</p>}
          {!model && !error && <p className="series-page-intro type-label">Loading…</p>}
        </>
      )}

      {model?.save && (
        <Button kind="primary" className="series-page-save" disabled={!online} onClick={() => openSeriesPicker(seriesId)}>
          {model.save.label}
        </Button>
      )}

      {model?.saved && !series?.local && [...model.books, ...model.related].some((row) => row.action?.kind === "add") && (
        <Button className="series-page-save" disabled={!online || offline} onClick={() => openSeriesPicker(seriesId)}>
          Choose books
        </Button>
      )}

      {model?.noConnection && (
        <div className="series-page-card" role="group" aria-label={model.noConnection}>
          <p className="type-label" role="status">
            {model.noConnection}
          </p>
        </div>
      )}

      {model?.refreshError && (
        <div className="series-page-card" role="group" aria-label="AudiobookDB could not be read">
          <p className="type-label" role="alert">
            {model.refreshError}
          </p>
          <Button kind="secondary" disabled={busy || !online} onClick={() => void retryRefresh()}>
            Retry
          </Button>
        </div>
      )}

      {model?.newCard && (
        <div className="series-page-card series-page-new" role="group" aria-label={NEW_CARD_LINE}>
          <div className="series-page-new-text">
            <span className="type-body">{NEW_CARD_LINE}</span>
            <span className="series-page-new-titles type-label">{model.newCard.titles}</span>
            {dismissError && (
              <span className="series-page-new-error type-label" role="alert">
                {dismissError}
              </span>
            )}
          </div>
          <Button kind="quiet" disabled={dismissing || model.dismissOff} onClick={() => void dismiss(model.newCard!.bookIds)}>
            {DISMISS_LABEL}
          </Button>
        </div>
      )}

      {model?.run && (
        <div className="series-page-card series-page-run" role="group" aria-label="Series search">
          <p className="type-label" role="status">
            {model.run.line}
          </p>
          {model.run.stop && (
            <Button kind="secondary" aria-label="Stop searching for this series" disabled={busy || !online} onClick={() => void steerQueue("stop")}>
              Stop searching
            </Button>
          )}
          {model.run.resume && (
            <Button kind="secondary" aria-label="Resume searching for this series" disabled={busy || !online} onClick={() => void steerQueue("resume")}>
              Resume
            </Button>
          )}
        </div>
      )}

      {model && model.books.length > 0 && (
        <Group caption={`Books · ${model.books.length}`} info={<InfoMark name="Books" text={tip("seriesBooks")} />}>
          {model.books.map(renderRow)}
        </Group>
      )}
      {model && model.related.length > 0 && <Group caption={`Related works · ${model.related.length}`}>{model.related.map(renderRow)}</Group>}

      {admin && saved && model && model.books.some((book) => !!book.workId) && <SeriesMatch seriesId={seriesId} onDone={() => void refreshLibraryWorks()} />}

      {model?.removable && (
        <div className="series-page-remove">
          <Group label="Series">
            <Row label="Remove series" disabled={busy || model.removeOff} onClick={() => setRemoveOpen(true)} />
          </Group>
        </div>
      )}

      {error && (
        <p className="series-page-error type-label" role="alert">
          {error}
        </p>
      )}

      {picker}

      {address.route.name === "series-book" && address.route.id === seriesId && saved && mayGet && (
        <SeriesBookSheet
          seriesId={seriesId}
          bookId={address.route.bookId}
          cover={model ? [...model.books, ...model.related].find((row) => row.bookId === (address.route as { bookId: string }).bookId)?.cover ?? null : null}
          online={!offline && online}
          onChanged={() => {
            void load();
            void refreshLibraryWorks().catch(() => {});
          }}
        />
      )}

      {series && saved && (
        <SeriesRemoveDialog
          seriesId={seriesId}
          name={model?.title ?? series.name}
          admin={admin}
          online={online}
          open={removeOpen}
          onClose={() => setRemoveOpen(false)}
          onRemoved={() => {
            gone.current = true;
            setRemoveOpen(false);
            lastRead.delete(key);
            void forgetSeriesAnswer(seriesAnswerKey(seriesId));
            onRemoved();
            void refreshLibraryWorks().catch(() => {});
            if (address.backTarget().name === "library") address.goBack();
            else address.navigate({ name: "library" }, { replace: true });
          }}
        />
      )}
    </section>
  );
}

/**
 * The administrator's 'Match all automatically' (#719 part b): each book of the series in the library is matched in
 * the background (a sure match only, missing fields only); the line counts them, and Activity lists each with its reason.
 */
function SeriesMatch({ seriesId, onDone }: { seriesId: string; onDone: () => void }) {
  const [status, setStatus] = useState<SeriesMatchStatus | null>(null);
  const [error, setError] = useState("");
  const path = `/series/${encodeURIComponent(seriesId)}/metadata/auto`;
  useEffect(() => {
    if (!status?.waiting) return;
    const timer = window.setTimeout(() => {
      void api<SeriesMatchStatus>(path)
        .then((next) => {
          setStatus(next);
          if (!next.waiting) onDone();
        })
        .catch((reason: Error) => setError(reason.message));
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [status, path, onDone]);
  const start = () => {
    setError("");
    void api<SeriesMatchStatus>(path, { method: "POST", body: JSON.stringify({}) })
      .then(setStatus)
      .catch((reason: Error) => setError(reason.message));
  };
  const line = status ? seriesMatchLine(status) : null;
  return (
    <div className="series-page-remove" data-testid="series-match">
      <Group label="Match">
        <Row label={MATCH_SERIES_AUTOMATICALLY} value={line ?? undefined} disabled={!!status?.waiting} onClick={start} />
      </Group>
      {error && (
        <p className="series-page-error type-label" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
