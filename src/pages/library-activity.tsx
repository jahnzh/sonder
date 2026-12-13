import { useMemo } from "react";
import { ChevronDown, ChevronRight, Download } from "lucide-react";
import type { LibraryWork } from "../types";
import { libraryActivity } from "./book-model";
import "./library-activity.css";

/** The same Library data for every account. Opening a book gives its Get, Retry, Listen and Read actions. */
export function LibraryActivity({ works, openWork }: { works: LibraryWork[]; openWork: (workId: string) => void }) {
  const items = useMemo(() => libraryActivity(works, Date.now()), [works]);
  if (!items.length) return null;
  const active = items.filter((item) => item.active).length;
  const failed = items.filter((item) => item.failed).length;
  const summary = [active && `${active} active`, failed && `${failed} failed`].filter(Boolean).join(" · ");
  return (
    <details className="library-activity">
      <summary className="type-label">
        <Download size={18} aria-hidden="true" />
        <span>Searches and downloads</span>
        <span className="library-activity-count" role="status">{summary || "Recent"}</span>
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      {items.map((item) => (
        <button key={item.workId} type="button" onClick={() => openWork(item.workId)}>
          <span>
            <span className="type-body">{[item.title, item.author].filter(Boolean).join(" · ")}</span>
            <span className="type-label">Audiobook · {item.audio}</span>
            <span className="type-label">Ebook · {item.ebook}</span>
          </span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      ))}
    </details>
  );
}
