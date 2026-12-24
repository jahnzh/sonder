/**
 * Whether this page is about to go: a reload, or a link away. The browser then cancels its open requests, and Firefox
 * tells the page so while it still runs. Such a failure says nothing of the connection, and a page that answers it by
 * replacing its address with the Library's has the reload open the Library (#1102).
 */
let leavingAt = -Infinity;
/** How long a failed request is taken for a cancelled one. A page that stayed after all asks again after as long. */
export const LEAVING_MS = 3_000;
globalThis.window?.addEventListener?.("beforeunload", () => { leavingAt = performance.now(); });
export const pageLeaving = () => performance.now() - leavingAt < LEAVING_MS;
