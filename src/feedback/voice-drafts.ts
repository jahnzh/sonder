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
    const read = async () => {
      const id = session().getItem(pointer);
      if (!id) return;
      const note = await store.get(key(id));
      if (session().getItem(pointer) !== id) return;
      if (note?.submitted && note.draft.id === id && note.draft.audio instanceof Blob &&
          note.savedAt <= Date.now() && Date.now() - note.savedAt < draftLifetime) return note;
      remove(id);
    };
    return bounded(read());
  }
  return { load, save, remove };
}
