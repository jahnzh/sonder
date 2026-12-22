// The Add sheet of a saved series (#563) and the Save series sheet of one that is not saved (#564).
// Format and language controls come before the quick picks and book checkboxes (#990).
import { useEffect, useId, useMemo, useState } from "react";
import { api } from "../lib";
import { useStoredWorksWithPlaces } from "../library-works-store";
import { goBackFrom, navigate } from "../navigation";
import { Button } from "../parts/Button";
import { ChoiceList } from "../parts/ChoiceRow";
import { SeriesCover } from "./library-series";
import { Group } from "../parts/Group";
import { Row } from "../parts/Row";
import { Sheet } from "../parts/Sheet";
import { Switch } from "../parts/Switch";
import { InfoMark } from "../parts/Tooltip";
import { normalizeSeriesLanguage } from "../series-selection";
import { tip } from "../tooltip-texts";
import { ADD_SHEET_TITLE, SAVE_SHEET_TITLE, pickSeriesBooks, seriesAddModel, type SeriesAddManual, type SeriesAddOpening, type SeriesAddResult, type SeriesAddSeries } from "./series-add-model";
import "./series-add-sheet.css";

/** The Get switches as they were last set on this device; off the first time. */
export const SERIES_GET_AUDIO_KEY = "sonder-series-get-audio";
export const SERIES_GET_EBOOKS_KEY = "sonder-series-get-ebooks";
function stored(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}
function store(key: string, on: boolean) {
  try {
    localStorage.setItem(key, on ? "1" : "0");
  } catch {
    // A device without storage keeps the switch for this sheet only.
  }
}

/**
 * The book a row's Add asked for, by series, until the sheet opens. Held in memory only: a reload (or a link) opens
 * the sheet with the server's `selected`.
 */
const askedFor = new Map<string, string>();

/** A row's Add: the sheet opens with that book chosen. */
export function openAddSheet(seriesId: string, bookId: string) {
  askedFor.set(seriesId, bookId);
  navigate({ name: "series-add", id: String(seriesId) });
}

/** Open the sheet with the series' default selection. */
export function openSeriesPicker(seriesId: string) {
  askedFor.delete(seriesId);
  navigate({ name: "series-add", id: String(seriesId) });
}

/** How the sheet that opens now was opened (the sheet forgets the row's Add once it closes). */
function openingOf(seriesId: string): SeriesAddOpening {
  const bookId = askedFor.get(seriesId);
  return bookId === undefined ? { from: "address" } : { from: "row", bookId };
}

function languageName(language: string) {
  try {
    return new Intl.DisplayNames([navigator.language || "en"], { type: "language" }).of(language) || language;
  } catch {
    return language;
  }
}

function deviceLanguage() {
  return normalizeSeriesLanguage(navigator.language || "en") || "en";
}

function Chevron() {
  return (
    <svg className="part-row-chevron" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

type Props = {
  seriesId: string;
  series: SeriesAddSeries | null;
  /** The series is saved; false for the Save series sheet of a series that is not saved. */
  saved: boolean;
  /** The account may Get (src/access.ts): the two Get switches. */
  mayGet: boolean;
  online: boolean;
  /** The preferred language; the sheet changes it for the page too. */
  language: string;
  languageOverride?: string;
  onLanguage: (language: string) => void;
  loadError?: string;
  onRetry?: () => void;
  /** The page refreshes the series and library and reports the new books added. */
  onAdded: (result: SeriesAddResult) => void;
};

export function SeriesAddSheet({ seriesId, series, saved, mayGet, online, language, languageOverride, onLanguage, loadError, onRetry, onAdded }: Props) {
  const library = useStoredWorksWithPlaces();
  const quickPickHelp = useId();
  const [opening] = useState(() => openingOf(seriesId));
  useEffect(() => () => void askedFor.delete(seriesId), [seriesId]);
  const [manual, setManual] = useState<SeriesAddManual>({});
  const [getAudio, setGetAudio] = useState(() => stored(SERIES_GET_AUDIO_KEY));
  const [getEbooks, setGetEbooks] = useState(() => stored(SERIES_GET_EBOOKS_KEY));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const model = useMemo(
    () =>
      series
        ? seriesAddModel(series, { saved, library, mayGet, language, languageOverride, deviceLanguage: deviceLanguage(), opening, manual, getAudio, getEbooks })
        : null,
    [series, saved, library, mayGet, language, languageOverride, opening, manual, getAudio, getEbooks],
  );
  const hasQuickPickBooks = model?.choices.some((choice) => choice.quickPick);
  const showHelp = model?.choices.some((choice) => !choice.quickPick);

  const add = async () => {
    if (!model || model.button.disabled || busy || !online) return;
    setBusy(true);
    setError("");
    try {
      const result = await api<{ addedCount?: number; needsAdmin?: { id: string }[] }>("/series", { method: "POST", body: JSON.stringify(model.body) });
      const blocked = new Set(result?.needsAdmin?.map((work) => work.id));
      const skipped = model.choices.filter((choice) => choice.chosen && blocked.has(choice.bookId)).length;
      onAdded({ count: result?.addedCount ?? model.selectedCount - skipped, skipped, wasSaved: saved });
      goBackFrom({ name: "series-add", id: seriesId }, { name: "series", id: seriesId });
    } catch (reason) {
      // The server's message, above the button; the choice stays.
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const busyLabel = saved ? "Adding books…" : "Saving series…";
  const footer = model ? (
    <>
      {error && (
        <p className="series-add-error type-label" role="alert">
          {error}
        </p>
      )}
      <span className="series-add-announcement" role="status">{busy ? busyLabel : ""}</span>
      <Button kind="primary" disabled={model.button.disabled || busy || !online} onClick={() => void add()}>
        {busy ? busyLabel : model.button.label}
      </Button>
    </>
  ) : undefined;

  return (
    <Sheet title={model?.title ?? (saved ? ADD_SHEET_TITLE : SAVE_SHEET_TITLE)} parent={{ name: "series", id: String(seriesId) }} footer={footer}>
      {!model ? (
        loadError ? (
          <div className="series-add-load-error">
            <p className="series-add-error type-label" role="alert">{loadError}</p>
            {onRetry && <Button onClick={onRetry}>Retry</Button>}
          </div>
        ) : (
          <p className="type-label series-add-loading" role="status">Loading…</p>
        )
      ) : (
        <>
          <div className="series-add-head">
            <SeriesCover covers={model.covers} name={model.name} />
            <div className="series-add-name">
              <h1 className="type-heading">{model.name}</h1>
              {model.author && <p className="type-label">{model.author}</p>}
            </div>
          </div>

          <fieldset className="series-add-controls" disabled={busy}>
            <Group caption="For the books you add" note={model.note ?? undefined}>
              {model.switches && (
                <>
                  <Row
                    label="Get the audiobooks"
                    info={<InfoMark name="Get the audiobooks" text={tip("seriesAudio")} />}
                    control={
                      <Switch
                        label="Get the audiobooks"
                        on={model.switches.audio}
                        onChange={(on) => {
                          setGetAudio(on);
                          store(SERIES_GET_AUDIO_KEY, on);
                        }}
                      />
                    }
                  />
                  <Row
                    label="Get the ebooks"
                    info={<InfoMark name="Get the ebooks" text={tip("seriesEbooks")} />}
                    control={
                      <Switch
                        label="Get the ebooks"
                        on={model.switches.ebooks}
                        onChange={(on) => {
                          setGetEbooks(on);
                          store(SERIES_GET_EBOOKS_KEY, on);
                        }}
                      />
                    }
                  />
                </>
              )}
              <li className="part-row-item">
                <label className="part-row series-add-language">
                  <span className="part-row-label type-body">Preferred language</span>
                  <span className="part-row-value type-label" aria-hidden="true">
                    {languageName(model.language)}
                    <Chevron />
                  </span>
                  <select
                    aria-label="Preferred language"
                    value={model.language}
                    onChange={(event) => onLanguage(event.target.value)}
                  >
                    {model.languages.map((item) => (
                      <option key={item} value={item}>
                        {languageName(item)}
                      </option>
                    ))}
                  </select>
                </label>
              </li>
            </Group>

            <div className="part-group-block">
              <div className="series-add-selection-head">
                <h2 className="part-group-caption type-caption">{model.caption}</h2>
                {model.choices.length > 0 && (
                  <p className="series-add-selected type-label" role="status">{model.selectedCount} selected</p>
                )}
              </div>
              {model.choices.length > 0 ? (
                <>
                  <div className="series-add-quick-picks" role="group" aria-label="Quick selection" aria-describedby={showHelp ? quickPickHelp : undefined}>
                    <Button aria-label="First missing book" disabled={!hasQuickPickBooks} onClick={() => setManual(pickSeriesBooks(model.choices, "first"))}>
                      First missing
                    </Button>
                    <Button aria-label="All missing books" disabled={!hasQuickPickBooks} onClick={() => setManual(pickSeriesBooks(model.choices, "all"))}>
                      All missing
                    </Button>
                    <Button kind="quiet" aria-label="Clear selection" disabled={model.selectedCount === 0} onClick={() => setManual(pickSeriesBooks(model.choices, "clear"))}>
                      Clear
                    </Button>
                  </div>
                  {showHelp && <p id={quickPickHelp} className="series-add-help type-label">{hasQuickPickBooks ? "Choose upcoming books and related works individually." : "Choose individual titles below."}</p>}
                  <ChoiceList
                    label={model.caption}
                    options={model.choices.map((choice) => ({ value: choice.key, label: choice.title, detail: choice.detail, chosen: choice.chosen }))}
                    onToggle={(key, chosen) => setManual((current) => ({ ...current, [key]: chosen }))}
                  />
                </>
              ) : (
                <p className="series-add-help type-label">There are no missing books available to add.</p>
              )}
            </div>
          </fieldset>
        </>
      )}
    </Sheet>
  );
}
