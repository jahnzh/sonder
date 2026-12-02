import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, isAdmin } from "../lib";
import { changeGuideState, guideEntry, guideListing } from "../keep-guide";
import { InfoMark } from "../parts/Tooltip";
import { Segmented } from "../parts/Segmented";
import { ChevronLeft } from "lucide-react";
import { GUIDE_BACK_STEPS, LinkedGuideText, type EntityLinkTarget } from "../components/LinkedGuideText";
import type { GuideDetail, GuideListing, GuideMode, GuidePassage } from "../guide-types";
import "./guide-page.css";

const kinds = [
  ["person", "People"], ["place", "Places"], ["concept", "Concepts"], ["term", "Terms"],
  ["group", "Groups"], ["event", "Events"], ["object", "Objects"], ["other", "Other"],
] as const;
type Patch = { mode?: GuideMode; action?: "update_to_position" | "step_back" | "step_forward" };

/**
 * Brings an entry to the top of the list's own scroller (the page, or the reader's side slot) and moves nothing else:
 * `scrollIntoView` would also scroll every clipped box around the reader.
 */
function bringToTop(node: HTMLElement) {
  let scroller = node.parentElement;
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
  const page = !scroller || scroller === document.documentElement || scroller === document.body;
  const box = page ? document.scrollingElement : scroller;
  if (box) box.scrollTop += node.getBoundingClientRect().top - (page ? 0 : scroller!.getBoundingClientRect().top);
}

/** The same browser is used on the Guide page and in the reader's docked side slot. */
export function GuideBrowsePanel({ editionId, onSentence, onSearchBook, currentSectionIndex, onClose }: {
  editionId: string; onSentence: (sentenceId: string) => void; onSearchBook: () => void;
  currentSectionIndex?: number | null; onClose?: () => void;
}) {
  const [listing, setListing] = useState<GuideListing | null>(null);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("all");
  const [inSection, setInSection] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [history, setHistory] = useState<Array<{ id: string; canonicalName: string }>>([]);
  const [detail, setDetail] = useState<{ value: GuideDetail; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);
  const updating = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const pendingScrollId = useRef<string | null>(null);
  const base = `/ebooks/${encodeURIComponent(editionId)}/guide`;
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    let live = true;
    const read = async () => {
      if (updating.current) return;
      const request = ++generation.current;
      try {
        // The server's list, or without a connection the Guide kept on this device (#937).
        const result: GuideListing = await guideListing(editionId, { q: query, kind, inSection, sectionIndex: currentSectionIndex });
        if (live && request === generation.current) { setListing(result); setError(""); }
      } catch (cause) {
        if (live && request === generation.current) setError(cause instanceof Error ? cause.message : "The Guide could not be loaded.");
      }
    };
    void read();
    const timer = window.setInterval(() => void read(), 4000);
    return () => { live = false; window.clearInterval(timer); };
  }, [editionId, query, kind, inSection, currentSectionIndex, revision]);

  useEffect(() => {
    setDetail(null);
    if (!selected || !listing) return;
    let live = true;
    const { mode, cutoffOrdinal } = listing.state;
    const key = `${mode}:${cutoffOrdinal}`;
    void guideEntry(editionId, selected, { mode, cutoffOrdinal }).then(
      (result: GuideDetail) => { if (live) setDetail({ value: result, key }); },
      (cause) => { if (live) setError(cause instanceof Error ? cause.message : "The entry could not be loaded."); },
    );
    return () => { live = false; };
  }, [editionId, selected, revision, listing?.state.mode, listing?.state.cutoffOrdinal]);

  const changeState = async (patch: Patch) => {
    updating.current = true;
    setBusy(true); setError(""); setSelected(null); setHistory([]); setDetail(null); generation.current++; setListing(null);
    try { await changeGuideState(editionId, patch); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "The Guide setting could not be saved."); }
    finally { updating.current = false; setBusy(false); refresh(); }
  };
  // Opens an entry a link or Back names (#955). A search or a kind that hides it is cleared, so it is in the list.
  const revealEntry = useCallback((entryId: string) => {
    pendingScrollId.current = entryId;
    setSelected(entryId);
    if (listing && !listing.entries.some((entry) => entry.id === entryId)) {
      setQuery("");
      setKind("all");
      setInSection(false);
    }
  }, [listing]);
  const jumpToEntity = useCallback((target: EntityLinkTarget) => {
    if (detail?.value && detail.value.id !== target.entryId) {
      setHistory((prev) => [...prev, { id: detail.value.id, canonicalName: detail.value.canonicalName }].slice(-GUIDE_BACK_STEPS));
    }
    revealEntry(target.entryId);
  }, [detail, revealEntry]);
  const goBackEntry = useCallback(() => {
    const previous = history.at(-1);
    if (!previous) return;
    setHistory(history.slice(0, -1));
    revealEntry(previous.id);
  }, [history, revealEntry]);
  // Once the entry and its detail are on the page, its name goes to the top of what is shown and takes the focus
  // (the link that was pressed is gone with the entry it stood in).
  useEffect(() => {
    const targetId = pendingScrollId.current;
    if (!targetId || detail?.value.id !== targetId) return;
    const node = [...(listRef.current?.querySelectorAll<HTMLElement>(".guide-entry") ?? [])].find((el) => el.dataset.entryId === targetId);
    if (!node) return;
    pendingScrollId.current = null;
    bringToTop(node);
    node.querySelector<HTMLElement>(".guide-entry-toggle")?.focus({ preventScroll: true });
  }, [detail, listing]);
  const buildAction = async (action: "prepare" | "cancel") => {
    setBusy(true); setError("");
    try { await api(`${base}/${action}`, { method: "POST", body: "{}" }); refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Guide preparation could not be changed."); }
    finally { setBusy(false); }
  };
  const build = listing?.build.rebuild ?? listing?.build.active;
  const state = listing?.state;
  const status = build?.status;
  const notPrepared = !build || (status === "cancelled" && !build.entries);
  const moving = status === "preparing" || status === "queued";
  const stopped = status === "stopped" || status === "failed" || (status === "cancelled" && !notPrepared);
  const percent = build?.totalChunks ? Math.round(100 * build.completedChunks / build.totalChunks) : 0;
  const admin = isAdmin();

  return (
    <div className="guide-browse">
      {onClose && <div className="guide-panel-head"><h2 className="type-heading">Guide</h2><button type="button" aria-label="Hide the guide" onClick={onClose}>×</button></div>}
      <input className="guide-search type-body" type="search" placeholder="Search the guide" aria-label="Search the guide" value={query} onChange={(event) => setQuery(event.target.value)} />
      {error && <p role="alert" className="guide-note">{error}</p>}
      {!listing && !error && <p role="status" className="guide-note">Loading…</p>}
      {listing && <>
        {notPrepared && <div className="guide-status"><strong>Not prepared yet</strong><p>The Guide has not been prepared for this book.</p>
          {admin && <button type="button" className="guide-action" disabled={busy} onClick={() => void buildAction("prepare")}>Prepare the guide</button>}
          <button type="button" className="guide-link" onClick={onSearchBook}>Search this book</button>
        </div>}
        {(moving || stopped) && <div className="guide-status" role="status">
          <strong>{moving ? `Preparing · ${percent}%` : status === "failed" ? "Preparation failed" : "Preparation stopped"}</strong>
          {moving && <><progress max={100} value={percent} aria-label="Guide preparation progress" /><p>Preparing the book's Guide.</p></>}
          {build?.error && <p>{build.error}</p>}
          {listing.readyUpToSectionTitle && <p>Ready up to {listing.readyUpToSectionTitle}</p>}
          {admin && <div className="guide-actions">
            {stopped && <button type="button" className="guide-action" disabled={busy} onClick={() => void buildAction("prepare")}>{status === "failed" ? "Retry" : "Resume"}</button>}
            {status !== "cancelled" && <button type="button" className="guide-action" disabled={busy} onClick={() => void buildAction("cancel")}>Cancel</button>}
          </div>}
        </div>}
        {state && <div className="guide-settings">
          <div className="guide-setting-row"><span className="guide-setting-label">Mode <InfoMark name="Mode" text="Spoiler-free shows only what the book has told you up to the knowledge cutoff. Complete uses the whole book and may give away what comes later." /></span>
            <Segmented label="Mode" options={[{ value: "spoiler_free", label: "Spoiler-free" }, { value: "complete", label: "Complete" }]} value={state.mode} disabled={busy} onChange={(mode) => void changeState({ mode })} />
          </div>
          {state.mode === "spoiler_free" ? <>
            <div className="guide-setting-row"><span className="guide-setting-label">Up to <InfoMark name="Up to" text="The knowledge cutoff stays where you put it until you change it, even while reading or narration moves on." /></span>
              <div className="guide-step"><button type="button" aria-label="One chapter back" disabled={busy || state.cutoffOrdinal === 0} onClick={() => void changeState({ action: "step_back" })}>−</button>
                <span>{state.cutoffSectionTitle || "Start"} · {state.cutoffPercent}%</span>
                <button type="button" aria-label="One chapter forward" disabled={busy || state.cutoffOrdinal >= state.currentOrdinal} onClick={() => void changeState({ action: "step_forward" })}>+</button></div>
            </div>
            {state.behindReading && <div className="guide-setting-row"><span>Now in {state.currentSectionTitle}</span><button type="button" className="guide-link" disabled={busy} onClick={() => void changeState({ action: "update_to_position" })}>Update to my position</button></div>}
          </> : <p className="guide-warning">Showing the whole book. May contain spoilers.</p>}
        </div>}
        {!notPrepared && <>
          <div className="guide-chips" role="group" aria-label="Kind of entry">
            <button type="button" aria-pressed={inSection} onClick={() => setInSection((value) => !value)}>In this section</button>
            <button type="button" aria-pressed={kind === "all"} onClick={() => setKind("all")}>All</button>
            {kinds.filter(([value]) => listing.kinds.includes(value)).map(([value, label]) => <button key={value} type="button" aria-pressed={kind === value} onClick={() => setKind(value)}>{label}</button>)}
          </div>
          {!listing.entries.length ? <p className="guide-note">No entries found.</p> : <div className="guide-entries" ref={listRef}>
            {listing.entries.map((entry) => <div className="guide-entry" key={entry.id} data-entry-id={entry.id}>
              <button type="button" className="guide-entry-toggle" aria-expanded={selected === entry.id} onClick={() => { setHistory([]); setSelected(selected === entry.id ? null : entry.id); }}>
                <span><strong>{entry.canonicalName}</strong><small>{entry.coreIdentity}</small></span><span className="guide-entry-meta">{entry.kind}<small>{entry.mentionCount} {entry.mentionCount === 1 ? "mention" : "mentions"}</small></span>
              </button>
              {selected === entry.id && detail?.value.id === entry.id && detail.key === `${listing.state.mode}:${listing.state.cutoffOrdinal}` && (
                <EntryDetail detail={detail.value} onSentence={onSentence} onSelectEntity={jumpToEntity} backLabel={history.at(-1)?.canonicalName ?? null} onBack={goBackEntry} />
              )}
            </div>)}
          </div>}
          {admin && status === "ready" && <button type="button" className="guide-link guide-prepare-again" disabled={busy} onClick={() => void buildAction("prepare")}>Prepare again</button>}
        </>}
      </>}
    </div>
  );
}

function EntryDetail({ detail, onSentence, onSelectEntity, backLabel, onBack }: {
  detail: GuideDetail;
  onSentence: (id: string) => void;
  onSelectEntity: (target: EntityLinkTarget) => void;
  backLabel: string | null;
  onBack: () => void;
}) {
  const selfNames = useMemo(() => [detail.canonicalName, ...detail.aliases], [detail.canonicalName, detail.aliases]);
  const passage = (label: string, value: GuidePassage) => <div className="guide-passage"><strong>{label}</strong><button type="button" className="guide-link" onClick={() => onSentence(value.sentenceId)}>{value.sectionTitle}: {value.quote}</button></div>;
  return <div className="guide-detail">
    {backLabel && <button type="button" className="guide-link guide-back-link" onClick={onBack}><ChevronLeft size={16} aria-hidden="true" />Back to {backLabel}</button>}
    <p><LinkedGuideText text={detail.coreIdentity} entities={detail.linkedEntities} selfNames={selfNames} onSelect={onSelectEntity} /></p>
    {detail.recentContext && <p><LinkedGuideText text={detail.recentContext} entities={detail.linkedEntities} selfNames={selfNames} onSelect={onSelectEntity} /></p>}
    {!!detail.aliases.length && <p><strong>Also known as:</strong> {detail.aliases.join(", ")}</p>}
    {!!detail.dontConfuseWith.length && (
      <p>
        <strong>Don't confuse with:</strong>{" "}
        {detail.dontConfuseWith.map((item, index) => (
          <Fragment key={`${index}-${item}`}>
            {index > 0 ? ", " : ""}
            <LinkedGuideText text={item} entities={detail.linkedEntities} selfNames={selfNames} onSelect={onSelectEntity} />
          </Fragment>
        ))}
      </p>
    )}
    {passage("First introduced", detail.firstIntroduced)}
    {detail.mostRecentBeforeHere && passage("Most recent before here", detail.mostRecentBeforeHere)}
    {detail.milestones.length > 1 && <details><summary>Earlier milestones</summary>{detail.milestones.slice(1).map((item) => <div key={`${item.chunkIndex}:${item.endOrdinal}`}><strong>{item.sectionTitle}</strong><p><LinkedGuideText text={`${item.coreIdentity} ${item.recentContext}`.trim()} entities={detail.linkedEntities} selfNames={selfNames} onSelect={onSelectEntity} /></p></div>)}</details>}
  </div>;
}
