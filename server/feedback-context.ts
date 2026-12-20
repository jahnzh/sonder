import { z } from "zod";
import { MAX_SNAPSHOT_BYTES } from "./feedback-media.ts";

// These are route kinds, never a URL, a book identifier, a title, or a search query.
export const feedbackPage = z.enum([
  "library", "discover", "discover-get", "activity", "worker", "settings", "settings-page", "book", "book-page",
  "sync-details", "get", "get-magnet", "series", "series-add", "series-book", "listen", "read", "unknown",
]);
const timestamp = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const dimension = z.number().int().min(0).max(16384);
const event = z.object({
  t: timestamp,
  type: z.enum(["tap", "navigation", "resize", "visibility"]),
  page: feedbackPage,
  // A fixed vocabulary only: do not accept DOM text, field names, labels or error messages.
  target: z.enum(["button", "link", "tab", "switch", "other"]).optional(),
  x: dimension.optional(),
  y: dimension.optional(),
  visible: z.boolean().optional(),
});
const snapshot = z.object({
  schema: z.literal(1),
  pressed_at: timestamp,
  page: feedbackPage,
  viewport: z.object({ width: dimension, height: dimension }),
  device: z.object({ native: z.boolean(), standalone: z.boolean(), online: z.boolean() }),
  trail: z.array(event).max(150),
  recording: z.object({
    started_at: timestamp,
    stopped_at: timestamp,
    duration_ms: z.number().int().min(0).max(180_000),
    mode: z.enum(["toggle", "hold"]),
  }),
});

/** Drop all unknown properties even from a modified client before anything is stored. */
export function sanitizeFeedbackSnapshot(raw: string): string {
  if (Buffer.byteLength(raw, "utf8") > MAX_SNAPSHOT_BYTES)
    throw Object.assign(new Error("Feedback context is too large."), { statusCode: 413 });
  let value: unknown;
  try { value = JSON.parse(raw); } catch (error) { throw Object.assign(new Error("Feedback context is invalid."), { statusCode: 400, cause: error }); }
  const parsed = snapshot.safeParse(value);
  if (!parsed.success) throw Object.assign(new Error("Feedback context is invalid."), { statusCode: 400 });
  return JSON.stringify(parsed.data);
}
