// Activity's This device (#518, spec #513 "This device"; boards ActivityDevice.dc.html, ActivityDeviceEmpty.dc.html,
// ActivityDeviceOffline.dc.html, ActivityDeviceMember.dc.html, DesktopActivityDevice.dc.html): Storage, Saving now
// and Kept on this device, for everyone. What the rows hold is decided in `device-part.ts`; this file draws it and
// asks the browser for its storage and its protection. In the Android app (ADR 0028) the kept files are the app's own,
// on the device's storage: Used by Sonder shows the use alone (the browser's allowance does not hold them) and there
// is no Protected storage, since Android keeps an app's files until it is uninstalled or its storage cleared.
import { useEffect, useState, type ReactNode } from "react";
import { isNativeApp } from "../api-config";
import { Trash2, WifiOff } from "lucide-react";
import { Group } from "../parts/Group";
import { Row } from "../parts/Row";
import { BookRow } from "../parts/BookRow";
import { Button } from "../parts/Button";
import { InfoMark } from "../parts/Tooltip";
import { useKeepClearedAt } from "../keep-runtime";
import { tip } from "../tooltip-texts";
import { deviceClearedNote } from "../status-lines";
import { bytes } from "../size-format";
import { buildDevicePart, protectedLine, usedLine, usedShare, type DeviceKeptRow, type DeviceSavingRow } from "../device-part";
import { deviceSaveEntries, type DeviceSaveInput } from "../device-saves";
import type { Book, SavedEbook } from "../types";
import "./activity-device.css";

export type ActivityDeviceProps = {
  books: Book[];
  downloads: DeviceSaveInput["downloads"];
  downloadParts: DeviceSaveInput["downloadParts"];
  running: DeviceSaveInput["running"];
  records: DeviceSaveInput["records"];
  /** Ebook editions saved on this device for reading offline. */
  ebooks: SavedEbook[];
  /** The works with Keep on and what each needs (#552): every one is listed. */
  kept?: DeviceSaveInput["kept"];
  online: boolean;
  /** Stops a running save; what is saved stays. A kept book's pause is its Keep record's. */
  onPause: (row: DeviceSavingRow) => void;
  /** Retry of a kept book whose save failed (#552). */
  onRetry?: (row: DeviceKeptRow) => void;
  /** Opens a book (today's book dialog, until the Book page exists). */
  onOpen: (book: Book) => void;
  /** Removes every file of a work from this device; the place, the bookmarks and the library entry stay. */
  onRemove: (row: DeviceKeptRow) => Promise<void>;
};

/** What the browser allows and whether it protects the files. */
function useStorage(used: number) {
  const [quota, setQuota] = useState<number | null>(null);
  const [persisted, setPersisted] = useState(false);
  const [refused, setRefused] = useState(false);
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    let live = true;
    void navigator.storage?.estimate?.().then((estimate) => live && setQuota(estimate.quota ?? null)).catch(() => {});
    void navigator.storage?.persisted?.().then((value) => live && setPersisted(value)).catch(() => {});
    return () => {
      live = false;
    };
  }, [used]);
  const ask = async () => {
    if (!navigator.storage?.persist) {
      setRefused(true);
      return;
    }
    setAsking(true);
    try {
      // Firefox asks the owner first; Chrome decides by itself (#479). The answer is what the row shows.
      const granted = await navigator.storage.persist();
      setPersisted(granted || (await navigator.storage.persisted?.().catch(() => false)) === true);
      setRefused(!granted);
    } catch {
      setRefused(true);
    } finally {
      setAsking(false);
    }
  };
  return { quota, persisted, refused, asking, ask };
}

/** A card of one or two lines in a Group: the empty Kept list and the No connection notice. */
function Note({ title, text, icon }: { title: string; text: string; icon?: ReactNode }) {
  return (
    <li className="activity-device-note">
      {icon && (
        <span className="activity-device-note-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <span className="activity-device-note-text">
        <span className="type-body">{title}</span>
        <span className="type-label activity-device-note-line">{text}</span>
      </span>
    </li>
  );
}

function KeptRow({ row, book, online, onOpen, onRemove, onRetry }: { row: DeviceKeptRow; book: Book | undefined; online: boolean; onOpen: (book: Book) => void; onRemove: ActivityDeviceProps["onRemove"]; onRetry?: ActivityDeviceProps["onRetry"] }) {
  const [asking, setAsking] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const name = `Remove ${row.title} from this device`;
  return (
    <>
      <BookRow
        title={row.title}
        status={row.status}
        cover={row.cover}
        marks={row.notComplete ? ["audiobook"] : []}
        failed={row.failed}
        onClick={book ? () => onOpen(book) : undefined}
        action={
          // A failed save offers Retry (board KeepFull.dc.html) and keeps its Remove: Remove here is Keep off
          // (spec #548), and a failed book is the one most likely to be given up.
          <span className="activity-device-actions">
            {row.failed && onRetry && (
              <Button aria-label={`Retry saving ${row.title}`} disabled={!online} onClick={() => onRetry(row)}>
                Retry
              </Button>
            )}
            <Button kind="quiet" icon={<Trash2 size={20} />} label={name} aria-expanded={asking} onClick={() => setAsking((open) => !open)} />
          </span>
        }
      />
      {asking && (
        <li className="activity-device-confirm" role="group" aria-label={name}>
          <span className="type-body">{`Remove ${bytes(row.size)} from this device? Your place, bookmarks and library entry stay.`}</span>
          {failed && (
            <span className="type-label activity-device-failed" role="alert">
              {failed}
            </span>
          )}
          <span className="activity-device-confirm-buttons">
            <Button onClick={() => { setAsking(false); setFailed(null); }}>Cancel</Button>
            <Button
              className="activity-device-remove"
              disabled={removing}
              onClick={() => {
                setRemoving(true);
                setFailed(null);
                onRemove(row)
                  .then(() => setAsking(false))
                  .catch((error: unknown) => setFailed(error instanceof Error ? error.message : String(error)))
                  .finally(() => setRemoving(false));
              }}
            >
              Remove
            </Button>
          </span>
        </li>
      )}
    </>
  );
}

export function ActivityDevice({ books, downloads, downloadParts, running, records, ebooks, kept, online, onPause, onRetry, onOpen, onRemove }: ActivityDeviceProps) {
  const entries = deviceSaveEntries({
    books,
    downloads,
    downloadParts,
    running,
    records,
    ebooks: ebooks.map((e) => ({ id: e.id, workId: e.workId, size: e.size })),
    kept,
  });
  const shown = buildDevicePart({ entries, books, ebooks, online });
  const storage = useStorage(shown.used);
  const clearedAt = useKeepClearedAt();
  // A device whose browser cleared Sonder's files (#554, board KeepCleared.dc.html): a muted note under Storage until
  // every kept book is complete again, and Protected storage's button reads Turn on while it shows. No dot.
  const app = isNativeApp();
  const clearedNote = clearedAt === null ? undefined : deviceClearedNote(clearedAt, app);
  const bookOf = (id: string | null) => (id ? books.find((b) => b.id === id) : undefined);
  return (
    <div className="activity-device" data-testid="activity-device">
      {!online && (
        <div className="activity-device-wide">
          <Group label="Connection">
            <Note icon={<WifiOff size={20} />} title="No connection" text="Saving goes on when the connection is back." />
          </Group>
        </div>
      )}
      <div className="activity-device-column">
        <Group caption="Storage" note={shown.fullNote ?? clearedNote} noteFailed={!!shown.fullNote}>
          <Row
            label="Used by Sonder"
            info={<InfoMark name="Used by Sonder" text={tip(app ? "usedApp" : "used")} />}
            value={usedLine(shown.used, app ? null : storage.quota)}
            progress={app ? undefined : usedShare(shown.used, storage.quota)}
          />
          {!app && (
            <Row
              label="Protected storage"
              info={<InfoMark name="Protected storage" text={tip("protectedStorage")} />}
              value={protectedLine(storage)}
              control={
                storage.persisted ? undefined : (
                  <Button
                    kind={clearedNote ? "secondary" : "quiet"}
                    disabled={storage.asking}
                    onClick={() => void storage.ask()}
                    aria-label={clearedNote ? "Turn on protected storage" : "Ask the browser to protect storage"}
                  >
                    {clearedNote ? "Turn on" : "Ask"}
                  </Button>
                )
              }
            />
          )}
        </Group>
        {shown.fullNote && clearedNote && <p className="part-group-note">{clearedNote}</p>}
        {shown.saving.length > 0 && (
          <Group caption="Saving now" note="Keep Sonder open while saving.">
            {shown.saving.map((row) => {
              const book = bookOf(row.bookId);
              return (
                <BookRow
                  key={row.workId}
                  title={row.title}
                  status={row.status}
                  cover={row.cover}
                  marks={["audiobook"]}
                  progress={row.progress}
                  onClick={book ? () => onOpen(book) : undefined}
                  action={<Button aria-label={`Pause saving ${row.title}`} onClick={() => onPause(row)}>Pause</Button>}
                />
              );
            })}
          </Group>
        )}
      </div>
      <div className="activity-device-column">
        <Group caption="Kept on this device" info={<InfoMark name="Kept on this device" text={tip("kept")} />}>
          {shown.kept.length ? (
            shown.kept.map((row) => <KeptRow key={row.workId} row={row} book={bookOf(row.bookId)} online={online} onOpen={onOpen} onRemove={onRemove} onRetry={onRetry} />)
          ) : (
            <Note title="No books kept on this device" text="Turn on Keep on this device on a book’s page." />
          )}
        </Group>
      </div>
    </div>
  );
}
