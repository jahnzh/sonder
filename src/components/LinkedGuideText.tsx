import { Fragment, useMemo } from "react";
import { segmentLinkedText, type LinkedEntity } from "../guide-links";

export type EntityLinkTarget = { entryId: string; canonicalName: string };

/** Renders Guide entry copy with clickable inline links to other mentioned Guide entities (#955). */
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
  const segments = useMemo(
    () => (onSelect && entities?.length ? segmentLinkedText(text, entities, selfNames) : [{ type: "text" as const, text }]),
    [text, entities, selfNames, onSelect],
  );
  if (!onSelect || !entities?.length || (segments.length === 1 && segments[0]!.type === "text")) return <>{text}</>;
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
