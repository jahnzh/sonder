import Dexie from "dexie";
import type { FeedbackSnapshot } from "./context";

export type Category = "bug" | "ui" | "idea" | "other";
export type Draft = { id: string; audio: Blob; screenshot: Blob | null; snapshot: FeedbackSnapshot; duration: number };
export type VoiceNote = {
  draft: Draft;
  category: Category;
  includeScreenshot: boolean;
  submitted: boolean;
  savedAt: number;
};

export const draftLifetime = 3_600_000;
const prefix = "sonder-feedback-draft:";
type Session = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Rows = {
  get(key: string): Promise<VoiceNote | undefined>;
  put(note: VoiceNote, key: string): Promise<unknown>;
  delete(key: string): Promise<unknown>;
};

// A newly opened tab can inherit a copy of its opener's sessionStorage.
// Only a reload should adopt those pointers. Never delete the opener's rows.
export function startVoiceSession(navigation: NavigationTimingType, session: Session) {
  if (navigation === "reload") return;
  for (const key of Object.keys(session)) {
    if (key.startsWith(prefix)) session.removeItem(key);
  }
}

if (typeof window !== "undefined") {
  try {
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (navigation) startVoiceSession(navigation.type, sessionStorage);
  } catch { /* Session storage is optional. */ }
}

// Keep the media out of preferences and sessionStorage. A tab holds only the
// random request ID. Even a copied ID cannot look up a different account's row.
const db = new Dexie("sonder-feedback");
db.version(1).stores({ drafts: ",savedAt" });
const rows = db.table<VoiceNote, string>("drafts");

export function purgeExpiredDrafts() {
  void rows.where("savedAt").belowOrEqual(Date.now() - draftLifetime).delete().catch(() => {});
}

// A blocked database open must not block either the microphone or Send.
async function bounded<T>(operation: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), 2500);
    })]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function voiceRecovery(scope: string, store: Rows = rows, session: () => Session = () => sessionStorage) {
  const pointer = prefix + scope;
  const key = (id: string) => scope + ":" + id;
  function remove(id: string) {
    try {
      if (session().getItem(pointer) === id) session().removeItem(pointer);
    } catch { /* Session storage may have been disabled. */ }
    void store.delete(key(id)).catch(() => {});
  }
  async function save(note: VoiceNote): Promise<boolean> {
    const id = note.draft.id;
    const write = async () => {
      const previous = session().getItem(pointer);
      if (previous && previous !== id) return false;
      session().setItem(pointer, id);
      // Never persist an excluded screenshot.
      const draft = note.includeScreenshot ? note.draft : { ...note.draft, screenshot: null };
      await store.put({ ...note, draft }, key(id));
      // Discard may have run while the database was still opening.
      if (session().getItem(pointer) !== id) {
        await store.delete(key(id));
        return false;
      }
      return true;
    };
    return (await bounded(write())) === true;
  }
  async function load() {
    let id: string | null;
    try { id = session().getItem(pointer); }
    catch { return; } // Storage is disabled. New notes can still use memory.
    if (!id) return;

    // A read timeout or rejection does not establish that the draft is gone.
    // Keep its pointer and require a retry or explicit discard before recording.
    const read = async () => ({ note: await store.get(key(id)) });
    const result = await bounded(read());
    if (!result) return { pendingId: id };
    try { if (session().getItem(pointer) !== id) return; }
    catch { return { pendingId: id }; }
    const { note } = result;
    if (note?.submitted && note.draft.id === id && note.draft.audio instanceof Blob &&
        note.savedAt <= Date.now() && Date.now() - note.savedAt < draftLifetime) return note;
    remove(id);
  }
  return { load, save, remove };
}
