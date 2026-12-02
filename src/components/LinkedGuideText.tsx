import { Fragment, useMemo } from "react";
import { segmentLinkedText, type LinkedEntity } from "../guide-links";
import "./linked-guide-text.css";

export type EntityLinkTarget = { entryId: string; canonicalName: string };
/** How many followed links the Lookup card's Back and the Guide's "Back to" remember. */
export const GUIDE_BACK_STEPS = 20;

/** A Guide entry's words, with the other Guide entries they name as links in the line of the text (#955). */
export function LinkedGuideText({
  text,
  entities,
  selfNames,
  onSelect,
}: {
  text: string;
  entities?: readonly LinkedEntity[];
  selfNames?: readonly string[];
  onSelect?: (target: EntityLinkTarget) => void;
}) {
  // The words are cut only when they or their entry change, never because the page drew again with a new handler.
  const linked = !!onSelect && !!entities?.length;
  const segments = useMemo(() => (linked ? segmentLinkedText(text, entities, selfNames) : null), [linked, text, entities, selfNames]);
  if (!onSelect || !segments?.some((segment) => segment.type === "entity")) return <>{text}</>;
  return (
    <>
      {segments.map((segment, index) =>
        segment.type === "text" ? (
          <Fragment key={index}>{segment.text}</Fragment>
        ) : (
          <button
            key={`${index}-${segment.entryId}`}
            type="button"
            className="guide-entity-link"
            onClick={() => onSelect({ entryId: segment.entryId, canonicalName: segment.canonicalName })}
          >
            {segment.text}
          </button>
        ),
      )}
    </>
  );
}
