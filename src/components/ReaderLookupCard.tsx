import { ChevronRight, Loader2, X } from "lucide-react";
import { MENTIONS_HEADING, NO_MENTIONS, shortSection, type LookupPassage, type LookupRequest } from "../lookup-card-model";
import "./reader-lookup.css";

type ReaderLookupCardProps = {
  layout: "dock" | "side";
  request: LookupRequest;
  answer: LookupPassage[] | null;
  failed: boolean;
  onRetry: () => void;
  onClose: () => void;
  onPassage: (id: string) => void;
};

export function ReaderLookupCard({ layout, request, answer, failed, onRetry, onClose, onPassage }: ReaderLookupCardProps) {
  const Shell = layout === "side" ? "aside" : "section";
  return (
    <Shell className="reader-lookup" data-layout={layout} aria-label="Look up" onKeyDown={(event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    }}>
      <div className="reader-lookup-top">
        <h2 className="reader-lookup-name type-heading">{request.surface}</h2>
        <span className="reader-lookup-gap" />
        <button type="button" className="reader-lookup-close" aria-label="Close" onClick={onClose}>
          <X size={20} aria-hidden="true" />
        </button>
      </div>
      <div className="reader-lookup-scroll">
        {failed ? (
          <div className="reader-lookup-failed">
            <p className="reader-lookup-muted type-label" role="status">This could not be looked up. Check the connection and try again.</p>
            <button type="button" className="reader-lookup-action type-label" onClick={onRetry}>Retry</button>
          </div>
        ) : !answer ? (
          <p className="reader-lookup-muted type-label" role="status"><Loader2 className="spin" size={16} aria-hidden="true" /> Looking it up…</p>
        ) : (
          <>
            <h3 className="reader-lookup-heading type-caption">{MENTIONS_HEADING}</h3>
            {answer.length ? (
              <div className="reader-lookup-passages" role="list" aria-label={MENTIONS_HEADING}>
                {answer.map((mention) => (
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
      </div>
    </Shell>
  );
}
