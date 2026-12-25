// The book opened without the Android service's place (native-checkpoint.ts), kept on the device: the app can be closed
// before the answer comes, and the next page then finds the place.
import { userStorageKey } from "./lib";
import { mergeOpening, type LateOpening } from "./native-checkpoint";

const KEY = "sonder-late-opening";
export const lateOpening = {
  get(): LateOpening | null {
    try { return JSON.parse(localStorage.getItem(userStorageKey(KEY)) ?? "null"); } catch { return null; }
  },
  set(opening: LateOpening) {
    // Without storage the next page decides by the times alone.
    try { localStorage.setItem(userStorageKey(KEY), JSON.stringify(mergeOpening(lateOpening.get(), opening))); } catch { /* full or refused */ }
  },
  forget() {
    try { localStorage.removeItem(userStorageKey(KEY)); } catch { /* nothing kept */ }
  },
};
