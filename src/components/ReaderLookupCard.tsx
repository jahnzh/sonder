// The Lookup card (#936; boards ReaderLookupCard, ReaderLookupExpanded, ReaderLookupCutoff, ReaderLookupFallback and
// DesktopReaderLookup). On a phone it docks under the text in the foot's place, as Appearance does, at most 480 high
// and scrolling inside; on a desktop it stands in the side panel beside the text. Nothing of it is drawn over the
// book's text (ADR 0019). It shows a Guide entry up to the reader's knowledge cutoff, or the earlier mentions of words
// the Guide does not hold; its cutoff pill opens the Mode and knowledge cutoff editor in place, with Done. The card's
// cutoff stays as it is while the narration plays on (ADR 0007). Passage links move the reader, never the narration.
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Loader2, X } from "lucide-react";
import { LinkedGuideText, type EntityLinkTarget } from "./LinkedGuideText";
import { Segmented } from "../parts/Segmented";
import { InfoMark } from "../parts/Tooltip";
import { tip } from "../tooltip-texts";
import { api } from "../lib";
import { connection } from "../connection";
import {
  MENTIONS_HEADING, MILESTONES_LABEL, NOT_IN_GUIDE, NO_MENTIONS, PASSAGE_LABELS,
  canStepBack, canStepForward, cutoffPill, cutoffPillLabel, cutoffStep, kindCaption, passageLabel, previewLine, shortSection,
  type GuideMode, type GuideSuggestion, type LiveAiAnswer, type LookupAnswer, type LookupPassage, type LookupRequest,
} from "../lookup-card-model";
import "./reader-lookup.css";

export type CutoffChange = { mode?: GuideMode; action?: "step_back" | "step_forward" | "update_to_position" };

export type ReaderLookupCardProps = {
  /** Docked under the text (a phone) or in the side panel beside it (a desktop). */
  layout: "dock" | "side";
  editionId: string;
  ordinal: number | null;
  positionOrdinal: () => number | null;
  request: LookupRequest;
  /** The server's answer; null while it is on its way. */
  answer: LookupAnswer | null;
  /** The lookup could not be answered (offline, an error): the card says so and offers Retry. */
  failed: boolean;
  onRetry: () => void;
  onClose: () => void;
  /** A passage link: the reader shows that sentence; the narration is not touched. */
  onPassage: (sentenceId: string) => void;
  /** A change in the cutoff editor: saved, and the card shows the entry at the new cutoff. */
  onCutoff: (change: CutoffChange) => void;
  /** The editor's change is on its way. */
  changing: boolean;
  /** All entries: the Guide's browser (beside the text on a desktop, the Guide page on a phone). */
  onAllEntries?: () => void;
  onSuggest: (suggestion: GuideSuggestion) => void;
  /** Another Guide entity mentioned inside the current entry (#955): open it in-place at the same cutoff. */
  onSelectEntity?: (target: EntityLinkTarget) => void;
  /** Previous entry label when drilled in via an entity link; tapping Back returns to it. */
  backLabel?: string | null;
  onBack?: () => void;
};

function Passage({ label, passage, quote, onPassage }: { label: string; passage: LookupPassage; quote: boolean; onPassage: (id: string) => void }) {
  return (
    <button type="button" className="reader-lookup-passage" data-quote={quote ? "" : undefined} aria-label={passageLabel(label, passage)} onClick={() => onPassage(passage.sentenceId)}>
      {quote ? (
        <>
          <span className="reader-lookup-passage-head">
            <span>{label} · {shortSection(passage.sectionTitle)}</span>
            <ChevronRight size={16} aria-hidden="true" />
          </span>
          {passage.quote && <span className="reader-lookup-quote">“{passage.quote}”</span>}
        </>
      ) : (
        <>
          <span className="reader-lookup-passage-name">{label}</span>
          <span className="reader-lookup-passage-place">{shortSection(passage.sectionTitle)}</span>
          <ChevronRight size={16} aria-hidden="true" />
        </>
      )}
    </button>
  );
}

export function ReaderLookupCard({ layout, editionId, ordinal, positionOrdinal, request, answer, failed, onRetry, onClose, onPassage, onCutoff, changing, onAllEntries, onSuggest, onSelectEntity, backLabel, onBack }: ReaderLookupCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine && connection.get().reached);
  const [ai, setAi] = useState<LiveAiAnswer | null>(null);
  const [asking, setAsking] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const aiRun = useRef(0);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine && connection.get().reached);
    const unsubscribe = connection.subscribe(update);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => { unsubscribe(); window.removeEventListener("online", update); window.removeEventListener("offline", update); };
  }, []);
  useEffect(() => {
    aiRun.current++;
    setAi(answer?.cachedAi ?? null);
    setAsking(false);
    setAiError(null);
    return () => { aiRun.current++; };
  }, [answer]);
  // Another lookup starts on the card's first view.
  useEffect(() => {
    setExpanded(false);
    setEditing(false);
  }, [request.sentence, request.charStart, request.charEnd, request.surface, request.entryId]);
  const linkedEntities = answer?.kind === "entry" ? answer.entry.linkedEntities : undefined;
  const selfNames = useMemo(
    () => (answer?.kind === "entry" ? [answer.entry.canonicalName, ...answer.entry.aliases] : undefined),
    [answer],
  );
  const Shell = layout === "side" ? "aside" : "section";
  const shell = useRef<HTMLElement>(null);
  // A pressed link or Back is gone with the entry it stood in: the card takes the focus, so Escape still closes it.
  const holdFocus = () => shell.current?.focus({ preventScroll: true });
  const selectEntity = onSelectEntity && ((target: EntityLinkTarget) => { holdFocus(); onSelectEntity(target); });
  const keys = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    if (editing && changing) return;
    if (editing) setEditing(false);
    else onClose();
  };
  const state = answer?.state ?? null;
  const askAi = (refresh = false) => {
    if (!answer || !online || !answer.liveAiEnabled || asking) return;
    const run = ++aiRun.current;
    setAsking(true);
    setAiError(null);
    void api<LiveAiAnswer>(`/ebooks/${encodeURIComponent(editionId)}/guide/ask`, {
      method: "POST",
      body: JSON.stringify({ surface: request.surface, sentenceId: request.sentence, ordinal, positionOrdinal: positionOrdinal(),
        entryId: answer.kind === "entry" ? answer.entry.id : null, mode: answer.state.mode, cutoffOrdinal: answer.state.cutoffOrdinal, refresh }),
    }).then((result) => {
      if (aiRun.current === run) { setAi(result); setAsking(false); }
    }, (error: unknown) => {
      if (aiRun.current === run) { setAiError(error instanceof Error ? error.message : "The AI answer could not be prepared."); setAsking(false); }
    });
  };
  const name = answer?.kind === "entry" ? answer.entry.canonicalName : (answer?.query ?? request.surface);
  const close = (
    <button type="button" className="reader-lookup-close" aria-label="Close" onClick={onClose}>
      <X size={20} aria-hidden="true" />
    </button>
  );

  if (editing && state) {
    return (
      <Shell className="reader-lookup" data-layout={layout} data-view="cutoff" aria-label="Knowledge cutoff" onKeyDown={keys}>
        <div className="reader-lookup-top">
          <span className="reader-lookup-caption type-caption">{name} · knowledge cutoff</span>
          <span className="reader-lookup-gap" />
          <button type="button" className="reader-lookup-done type-label" disabled={changing} onClick={() => setEditing(false)}>Done</button>
        </div>
        <div className="reader-lookup-scroll">
          <div className="reader-lookup-row">
            <span className="reader-lookup-row-name type-body">Mode<InfoMark name="Mode" text={tip("guideMode")} /></span>
            <span className="reader-lookup-mode">
              <Segmented
                label="Mode"
                options={[{ value: "spoiler_free", label: "Spoiler-free" }, { value: "complete", label: "Complete" }]}
                value={state.mode}
                disabled={changing}
                onChange={(mode) => onCutoff({ mode })}
              />
            </span>
          </div>
          <div className="reader-lookup-row" data-off={state.mode === "complete" ? "" : undefined}>
            <span className="reader-lookup-row-name type-body">Up to<InfoMark name="Up to" text={tip("guideCutoff")} /></span>
            <span className="reader-lookup-stepper">
              <button type="button" aria-label="One chapter back" disabled={changing || state.mode === "complete" || !canStepBack(state)} onClick={() => onCutoff({ action: "step_back" })}>−</button>
              <span className="reader-lookup-step type-label" aria-live="polite">{cutoffStep(state)}</span>
              <button type="button" aria-label="One chapter forward" disabled={changing || state.mode === "complete" || !canStepForward(state)} onClick={() => onCutoff({ action: "step_forward" })}>+</button>
            </span>
          </div>
          {state.behindReading && state.mode === "spoiler_free" && (
            <div className="reader-lookup-row">
              <span className="reader-lookup-row-name type-body">Now in {shortSection(state.currentSectionTitle)}</span>
              <button type="button" className="reader-lookup-update type-label" disabled={changing} onClick={() => onCutoff({ action: "update_to_position" })}>Update to my position</button>
            </div>
          )}
          <div className="reader-lookup-preview">
            <p className="reader-lookup-muted type-label">{previewLine(state)}</p>
            {changing ? (
              <p className="reader-lookup-muted type-label" role="status"><Loader2 className="spin" size={16} aria-hidden="true" /> Looking it up…</p>
            ) : answer?.kind === "entry" ? (
              <p className="type-body">{answer.entry.recentContext || answer.entry.coreIdentity}</p>
            ) : (
              <p className="reader-lookup-muted type-label">{NOT_IN_GUIDE}.</p>
            )}
          </div>
        </div>
      </Shell>
    );
  }

  const pill = state && (
    <button type="button" className="reader-lookup-pill" aria-label={cutoffPillLabel(state)} onClick={() => setEditing(true)}>
      <span className="type-caption">{cutoffPill(state)}<ChevronDown size={12} strokeWidth={2.5} aria-hidden="true" /></span>
    </button>
  );
  const caption = answer?.kind === "entry" ? kindCaption(answer.entry.entryKind) : answer ? NOT_IN_GUIDE : "Look up";
  return (
    <Shell ref={shell} tabIndex={-1} className="reader-lookup" data-layout={layout} data-view={answer?.kind ?? (failed ? "failed" : "loading")} data-expanded={expanded ? "" : undefined} aria-label="Look up" onKeyDown={keys}>
      <div className="reader-lookup-top">
        {backLabel && onBack && (
          <button type="button" className="reader-lookup-back" aria-label={`Back to ${backLabel}`} title={`Back to ${backLabel}`} onClick={() => { holdFocus(); onBack(); }}>
            <ChevronLeft size={20} aria-hidden="true" />
          </button>
        )}
        <span className="reader-lookup-caption type-caption">{caption}</span>
        {pill}
        <span className="reader-lookup-gap" />
        {close}
      </div>
      <h2 className="reader-lookup-name type-heading">{name}</h2>
      {expanded && <span className="reader-lookup-rule" aria-hidden="true" />}
      <div className="reader-lookup-scroll">
        {!answer && !failed && (
          <p className="reader-lookup-muted type-label" role="status"><Loader2 className="spin" size={16} aria-hidden="true" /> Looking it up…</p>
        )}
        {!answer && failed && (
          <div className="reader-lookup-failed">
            <p className="reader-lookup-muted type-label" role="status">This could not be looked up. Check the connection and try again.</p>
            <button type="button" className="reader-lookup-action type-label" onClick={onRetry}>Retry</button>
          </div>
        )}
        {answer?.kind === "entry" && (
          <>
            {!expanded && <p className="type-body"><LinkedGuideText text={answer.entry.coreIdentity} entities={linkedEntities} selfNames={selfNames} onSelect={selectEntity} /></p>}
            {!expanded && answer.entry.recentContext && <p className="type-body"><LinkedGuideText text={answer.entry.recentContext} entities={linkedEntities} selfNames={selfNames} onSelect={selectEntity} /></p>}
            {!expanded && answer.entry.aliases.length > 0 && (
              <p className="reader-lookup-muted type-label">Also called <span className="reader-lookup-names">{answer.entry.aliases.join(", ")}</span></p>
            )}
            {!expanded && answer.entry.dontConfuseWith.length > 0 && (
              <p className="reader-lookup-muted type-label">
                Don’t confuse with{" "}
                <span className="reader-lookup-names">
                  {answer.entry.dontConfuseWith.map((item, index) => (
                    <Fragment key={`${index}-${item}`}>
                      {index > 0 ? ", " : ""}
                      <LinkedGuideText text={item} entities={linkedEntities} selfNames={selfNames} onSelect={selectEntity} />
                    </Fragment>
                  ))}
                </span>
              </p>
            )}
            <div className="reader-lookup-passages">
              <Passage label={PASSAGE_LABELS.first} passage={answer.entry.firstIntroduced} quote={expanded} onPassage={onPassage} />
              {answer.entry.mostRecentBeforeHere && <Passage label={PASSAGE_LABELS.recent} passage={answer.entry.mostRecentBeforeHere} quote={expanded} onPassage={onPassage} />}
            </div>
            {answer.entry.milestones.length > 0 && (
              <div className="reader-lookup-milestones">
                <div className="reader-lookup-actions">
                  <button type="button" className="reader-lookup-action type-label" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
                    {MILESTONES_LABEL} · {answer.entry.milestones.length}
                    {expanded ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
                  </button>
                </div>
                {expanded && (
                  <ul className="reader-lookup-milestone-list" aria-label={MILESTONES_LABEL}>
                    {answer.entry.milestones.map((milestone) => (
                      <li key={`${milestone.endOrdinal}-${milestone.recentContext}`} className="reader-lookup-milestone">
                        <span className="reader-lookup-muted reader-lookup-small">{shortSection(milestone.sectionTitle)}</span>
                        <span className="type-label"><LinkedGuideText text={milestone.recentContext || milestone.coreIdentity} entities={linkedEntities} selfNames={selfNames} onSelect={selectEntity} /></span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </>
        )}
        {answer?.kind === "fallback" && (
          <>
            {answer.suggestion && (
              <div className="reader-lookup-suggestion type-label">
                <span>Did you mean</span>
                <button type="button" onClick={() => onSuggest(answer.suggestion!)}>{answer.suggestion.canonicalName}<ChevronRight size={16} aria-hidden="true" /></button>
              </div>
            )}
            <h3 className="reader-lookup-heading type-caption">{MENTIONS_HEADING}</h3>
            {answer.earlierMentions.length ? (
              <div className="reader-lookup-passages" role="list" aria-label={MENTIONS_HEADING}>
                {answer.earlierMentions.map((mention) => (
                  <span role="listitem" key={mention.sentenceId}>
                    <button type="button" className="reader-lookup-passage" data-quote="" aria-label={`${shortSection(mention.sectionTitle)}: go to the passage`} onClick={() => onPassage(mention.sentenceId)}>
                      <span className="reader-lookup-passage-head">
                        <span>{shortSection(mention.sectionTitle)}</span>
                        <ChevronRight size={16} aria-hidden="true" />
                      </span>
                      <span className="reader-lookup-quote">“{mention.quote}”</span>
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <p className="reader-lookup-muted type-label">{NO_MENTIONS}</p>
            )}
          </>
        )}
        {answer && (answer.liveAiEnabled || !online) && ((!ai && !asking) || !online) && (
          <button type="button" className={answer.kind === "fallback" ? "reader-lookup-explain type-label" : "reader-lookup-action reader-lookup-ai-action type-label"}
            aria-label={answer.kind === "entry" ? "Ask AI about this passage" : undefined} disabled={!online || !answer.liveAiEnabled} onClick={() => askAi()}>
            {answer.kind === "entry" ? "Ask AI" : "Explain with AI"}
          </button>
        )}
        {asking && <p className="reader-lookup-muted type-label" role="status"><Loader2 className="spin" size={16} aria-hidden="true" /> Asking AI…</p>}
        {ai && (
          <div className="reader-lookup-ai">
            <div className="reader-lookup-ai-head"><span className="reader-lookup-caption type-caption">AI answer</span><span className="reader-lookup-ai-pill type-caption">{cutoffPill(ai)}</span></div>
            {ai.answer.split(/\n+/).filter(Boolean).map((paragraph, index) => (
              <p className="type-body" key={index}>
                <LinkedGuideText text={paragraph} entities={ai.linkedEntities} selfNames={selfNames} onSelect={selectEntity} />
              </p>
            ))}
            {ai.stale && ai.newerMentions > 0 && (
              <div className="reader-lookup-ai-head"><p className="reader-lookup-muted type-label">{ai.newerMentions} newer {ai.newerMentions === 1 ? "mention" : "mentions"} since this answer</p>
                {answer?.liveAiEnabled && <button type="button" className="reader-lookup-action reader-lookup-ai-action type-label" disabled={!online || asking} onClick={() => askAi(true)}>Refresh</button>}
              </div>
            )}
          </div>
        )}
        {aiError && online && <p className="reader-lookup-muted type-label" role="status">{aiError}</p>}
        {answer && !online && <p className="reader-lookup-muted type-label">No connection. An AI answer needs one; the guide and earlier mentions work without.</p>}
        {answer && onAllEntries && (
          <div className="reader-lookup-actions" data-end="">
            <button type="button" className="reader-lookup-action type-label" onClick={onAllEntries}>All entries<ChevronRight size={16} aria-hidden="true" /></button>
          </div>
        )}
      </div>
    </Shell>
  );
}
