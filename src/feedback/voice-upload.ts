import type { VoiceNote } from "./voice-drafts";

type Post = (path: string, init: RequestInit) => Promise<{ report: { id: number } }>;

// Race the entire API call (including response.json()). Aborting fetch alone
// cannot settle a stalled transport that ignores the signal.
export async function uploadVoiceNote(note: VoiceNote, controller: AbortController, post: Post): Promise<number> {
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(new Error("Sending timed out. Retry when your connection is ready.")), 60_000);
  let onAbort: () => void;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    signal.throwIfAborted();
    const { draft, category, includeScreenshot } = note;
    const form = new FormData();
    form.append("audio", draft.audio, "voice");
    if (includeScreenshot && draft.screenshot) form.append("screenshot", draft.screenshot, "screenshot.jpg");
    form.append("snapshot", JSON.stringify(draft.snapshot));
    form.append("category", category);
    form.append("page", draft.snapshot.page);
    form.append("duration_ms", String(draft.duration));
    const result = await Promise.race([stopped, post("/feedback/voice", {
      method: "POST", headers: { "X-Sonder-Feedback-Id": draft.id }, body: form, signal,
    })]);
    if (!Number.isSafeInteger(result?.report?.id) || result.report.id <= 0) throw new Error("Could not confirm delivery. Please retry.");
    return result.report.id;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort!);
  }
}
