// Book row (spec #480, "Parts"; boards LanguageFiles.dc.html, Series.dc.html): a cover of 40 with corner 8, the
// title and one status line, 64 high. With a number in front (its place in a series) it is 56 high: the series row.
// Small marks before the status line say which files the book has; a thin accent bar under the line shows that
// something moves. It is an item of a Group; a row that opens the book is one button with a chevron.
// For a plain status line, the functions that make it are in src/status-lines.ts; the Library's list passes its own lines.
import { useId, type ReactNode } from "react";
import { Chevron, FileIcon, fileKindName, type FileKind } from "./icons";
import { ProgressBar } from "./ProgressBar";
import { Cover } from "./Cover";
import "./book-row.css";

export type BookRowProps = {
  title: string;
  /** The button's name in place of the row's texts; the status and the marks are then its description. */
  actionLabel?: string;
  /** One status line. */
  status: ReactNode;
  /** The status line with links in it (an author's page, `AuthorLinks`): the row's own button then lies under them. */
  linkedStatus?: ReactNode;
  /** A word in front of the status line, in the accent colour ("New · Not in your library" on the Series page). */
  lead?: string | null;
  /** The cover's address; without one the cover is an empty raised square. */
  cover?: string | null;
  /** Its place in a series ("1", "2.5"): drawn in front, and the row is 56 high. */
  number?: string | number | null;
  /** Which files the book has, as 16 px marks before the status line. */
  marks?: FileKind[];
  /** 0 to 1 while something moves; draws the bar under the status line. */
  progress?: number | null;
  /** The row opens the book. */
  onClick?: () => void;
  /**
   * One button on the right edge (Pause, Remove), named by itself. With `onClick` the rest of the row stays the
   * button that opens the book, without its chevron.
   */
  action?: ReactNode;
  /** The status line is in the failed colour (Activity's Now: "Download failed"). */
  failed?: boolean;
  /** A short muted text on the right edge in place of the chevron ("2 h ago" in Now's Finished today). */
  trailing?: string | null;
  /** A 20 px icon in the cover's slot, for a row that is not a book (Now's server rows); drawn when there is no cover. */
  coverIcon?: ReactNode;
  /** The row stands out on the raised fill (the Series page's book to continue). */
  raised?: boolean;
  /**
   * Which files the book has, as muted 12 px marks on the right edge in place of the chevron (the Library's list,
   * LibraryList.dc.html); read out after the status line, by their own name ("Reading sync ready") or the kind's.
   */
  edgeMarks?: { kind: FileKind; name?: string }[];
  /**
   * The status line wraps instead of ending in an ellipsis, and the row grows past 64 to hold it (Now's failed series
   * search, whose line says why it failed, #717).
   */
  wrap?: boolean;
  /** The work the row is: a row without a cover (or an icon) draws its generated cover on the work's colour (#763). */
  workId?: string | null;
};

export function BookRow({ title, actionLabel, status, linkedStatus, lead, cover, number, marks = [], progress, onClick, action, failed, trailing, coverIcon, raised, edgeMarks, wrap, workId }: BookRowProps) {
  const id = useId();
  const numbered = number != null && number !== "";
  const names = [
    numbered && `${id}-number`,
    `${id}-title`,
    ...marks.map((_, index) => `${id}-mark-${index}`),
    `${id}-status`,
    trailing && !action && `${id}-trailing`,
    ...(edgeMarks ?? []).map((_, index) => `${id}-edge-${index}`),
  ]
    .filter(Boolean)
    .join(" ");
  const buttonName = actionLabel
    ? { "aria-label": actionLabel, "aria-describedby": names.split(" ").filter((name) => name !== `${id}-title`).join(" ") }
    : { "aria-labelledby": names };
  const body = (
    <>
      {numbered && (
        <span id={`${id}-number`} className="part-book-row-number type-label">
          {number}
        </span>
      )}
      <span className="part-book-row-cover" aria-hidden="true" data-icon={!cover && coverIcon ? "" : undefined}>
        {cover || (workId && !coverIcon) ? <Cover className="part-book-row-art" src={cover} title={title} workId={workId} compact lazy /> : coverIcon}
      </span>
      <span className="part-book-row-text">
        <span id={`${id}-title`} className="part-book-row-title type-body">
          {title}
        </span>
        <span className="part-book-row-line type-label">
          {marks.map((kind, index) => (
            <span key={`${kind}-${index}`} id={`${id}-mark-${index}`} className="part-book-row-mark">
              <FileIcon kind={kind} size={16} name={fileKindName[kind]} />
            </span>
          ))}
          <span id={`${id}-status`} className="part-book-row-status">
            {lead && (
              <>
                <span className="part-book-row-lead">{lead}</span>
                {" · "}
              </>
            )}
            {linkedStatus ?? status}
          </span>
        </span>
        {progress != null && <ProgressBar progress={progress} />}
      </span>
      {trailing && !action && (
        <span id={`${id}-trailing`} className="part-book-row-trailing">
          {trailing}
        </span>
      )}
      {edgeMarks && (
        <span className="part-book-row-edge-marks">
          {edgeMarks.map((mark, index) => (
            <span key={`${mark.kind}-${index}`} id={`${id}-edge-${index}`}>
              <FileIcon kind={mark.kind} size={12} name={mark.name ?? fileKindName[mark.kind]} />
            </span>
          ))}
        </span>
      )}
    </>
  );
  const data = {
    "data-numbered": numbered ? "" : undefined,
    "data-moving": progress != null ? "" : undefined,
    "data-failed": failed ? "" : undefined,
    "data-wrap": wrap ? "" : undefined,
  };
  if (action) {
    return (
      <li className="part-book-row-item" data-action="" data-raised={raised ? "" : undefined} aria-labelledby={onClick ? undefined : names}>
        {onClick && linkedStatus ? (
          <div className="part-book-row discover-linked-row" {...data}>
            <button type="button" className="discover-row-open" {...buttonName} onClick={onClick} />
            {body}
          </div>
        ) : onClick ? (
          <button type="button" className="part-book-row" {...data} {...buttonName} onClick={onClick}>
            {body}
          </button>
        ) : (
          <div className="part-book-row" {...data}>
            {body}
          </div>
        )}
        <span className="part-book-row-action">{action}</span>
      </li>
    );
  }
  if (onClick) {
    return (
      <li className="part-book-row-item">
        <button type="button" className="part-book-row" {...data} {...buttonName} onClick={onClick}>
          {body}
          {!trailing && !edgeMarks && (
            <span className="part-book-row-end">
              <Chevron />
            </span>
          )}
        </button>
      </li>
    );
  }
  return (
    <li className="part-book-row-item" aria-labelledby={names}>
      <div className="part-book-row" {...data}>
        {body}
      </div>
    </li>
  );
}
