import { randomBytes } from "node:crypto";
import { constants, closeSync, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Agent } from "undici";
import { dataDir, sqlite } from "./db.ts";
import { MAX_AUDIO_BYTES, openFeedbackMedia, removeFeedbackAudio, removeOrphanFeedbackMedia, type AudioMime } from "./feedback-media.ts";
import type { BackgroundProcess } from "./background-runner.ts";

export const TRANSCRIBE_MODEL = "Systran/faster-whisper-small";
export const TRANSCRIBE_URL = "http://127.0.0.1:8790/v1/audio/transcriptions";
export const TRANSCRIBE_MAX_ATTEMPTS = 12;
export const FEEDBACK_BACKLOG_LIMIT = 100;
const CLAIM_LEASE_MS = 10 * 60_000; // Longer than the 300-second request deadline.
const AUDIO_RETENTION_MS = 90 * 86_400_000;
const RECONCILE_MS = 15 * 60_000;
const MAX_TRANSCRIPT_CHARS = 4000;
let pinnedNotifyDirectory: { dev: number; ino: number } | null = null;

export type FeedbackRow = {
  id: number; user_id: number; username: string; source: "text" | "voice"; category: string; status: "open" | "resolved";
  message: string; user_note: string; page: string; snapshot: string; media_key: string | null; audio_mime: string | null;
  screenshot_mime: string | null; audio_duration_ms: number; has_screenshot: number; transcript: string;
  transcript_segments: string; transcript_status: string; transcript_error: string; transcript_attempts: number;
  next_attempt_at: number; transcript_claim: string | null; transcript_claimed_at: number | null; audio_purged_at: number | null;
  created_at: number; updated_at: number; ready_at: number | null; triage_status: string; triage_claim: string | null;
  triage_claimed_at: number | null; triage_dispatch: string | null;
};

export function feedbackById(id: number): FeedbackRow | undefined {
  return sqlite.prepare("SELECT * FROM feedback_reports WHERE id=?").get(id) as FeedbackRow | undefined;
}

/** Only an empty marker crosses the container boundary; the report itself remains in the private database. */
export function signalFeedback(): void {
  const dir = join(dataDir, "feedback-notify");
  if (!existsSync(dir)) {
    if (pinnedNotifyDirectory) throw new Error("The feedback notification folder disappeared.");
    mkdirSync(dir, { mode: 0o700 });
  }
  // Resolve the marker relative to an open directory, so replacing the pathname between
  // validation and creation cannot redirect the write through an attacker-controlled link.
  const folder = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const parent = fstatSync(folder);
    const named = lstatSync(dir);
    if (!parent.isDirectory() || !named.isDirectory() || named.isSymbolicLink() ||
        named.dev !== parent.dev || named.ino !== parent.ino || (parent.mode & 0o777) !== 0o700 ||
        realpathSync(dir) !== dir || (process.env.NODE_ENV === "production" && parent.uid !== 1000))
      throw new Error("The feedback notification folder is not private.");
    if (pinnedNotifyDirectory && (pinnedNotifyDirectory.dev !== parent.dev || pinnedNotifyDirectory.ino !== parent.ino))
      throw new Error("The feedback notification folder changed identity.");
    pinnedNotifyDirectory ??= { dev: parent.dev, ino: parent.ino };
    const path = `/proc/self/fd/${folder}/pending`;
    try {
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try {
        fchmodSync(fd, 0o600);
        const marker = fstatSync(fd);
        if (!marker.isFile() || marker.nlink !== 1 || marker.size !== 0 || (process.env.NODE_ENV === "production" && marker.uid !== 1000))
          throw new Error("The feedback notification marker is not an empty regular file.");
      } finally { closeSync(fd); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const marker = lstatSync(path);
      if (!marker.isFile() || marker.isSymbolicLink() || marker.nlink !== 1 || marker.size !== 0 ||
          (marker.mode & 0o777) !== 0o600 || (process.env.NODE_ENV === "production" && marker.uid !== 1000))
        throw new Error("The feedback notification marker is not an empty regular file.");
    }
    const after = lstatSync(dir);
    if (after.dev !== parent.dev || after.ino !== parent.ino || after.isSymbolicLink())
      throw new Error("The feedback notification folder changed identity.");
  } finally { closeSync(folder); }
}

/** The durable ready row is authoritative; a later sweep repairs a lost marker. */
export function signalFeedbackSafely(log?: (line: string) => void): void {
  try { signalFeedback(); } catch (error) { log?.(`Feedback notification could not be signalled (${error instanceof Error ? error.name : "unknown"}); reconciliation will retry.`); }
}

export function pendingFeedbackCount(): number {
  return (sqlite.prepare("SELECT COUNT(*) AS n FROM feedback_reports WHERE source='voice' AND transcript_status IN ('pending','processing')").get() as { n: number }).n;
}

function retryDelay(attempt: number): number {
  if (attempt === 1) return 5_000;
  if (attempt === 2) return 15_000;
  return Math.min(15 * 60_000, 60_000 * 2 ** Math.min(attempt - 3, 4));
}

/** One persistent claim at a time, including across server instances. */
export function claimTranscription(now = Date.now()): FeedbackRow | null {
  return sqlite.transaction(() => {
    sqlite.prepare("UPDATE feedback_reports SET transcript_status='pending',transcript_claim=NULL,transcript_claimed_at=NULL WHERE transcript_status='processing' AND transcript_claimed_at<?")
      .run(now - CLAIM_LEASE_MS);
    if (sqlite.prepare("SELECT 1 FROM feedback_reports WHERE transcript_status='processing' LIMIT 1").get()) return null;
    const row = sqlite.prepare("SELECT * FROM feedback_reports WHERE source='voice' AND transcript_status='pending' AND next_attempt_at<=? AND audio_purged_at IS NULL ORDER BY next_attempt_at,id LIMIT 1").get(now) as FeedbackRow | undefined;
    if (!row) return null;
    const claim = randomBytes(16).toString("hex");
    const changed = sqlite.prepare("UPDATE feedback_reports SET transcript_status='processing',transcript_claim=?,transcript_claimed_at=?,transcript_attempts=transcript_attempts+1,updated_at=? WHERE id=? AND transcript_status='pending'")
      .run(claim, now, now, row.id);
    if (!changed.changes) return null;
    return feedbackById(row.id) ?? null;
  }).immediate();
}

type Transcript = { text: string; segments: { start: number; end: number; text: string }[] };
export class TranscriptionFailure extends Error {
  constructor(message: string, public retryable: boolean) { super(message); }
}

/** The token is read only from the configured, private single-file mount, never from the browser or a URL. */
export function readPrivateToken(path: string | undefined): string {
  if (!path || !isAbsolute(path)) throw new TranscriptionFailure("Transcription is not configured.", true);
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o077) !== 0 || st.size > 4096)
      throw new Error("unsafe token file");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const token = readFileSync(fd, "utf8").trim();
      if (!token || /\s/.test(token)) throw new Error("empty or malformed token");
      return token;
    } finally { closeSync(fd); }
  } catch (error) {
    throw Object.assign(new TranscriptionFailure("The transcription credential is unavailable.", true), { cause: error });
  }
}

/** A lightweight, private service probe; it never submits a clip or starts transcription. */
export async function probeTranscriber(fetcher: typeof fetch = fetch): Promise<{ reachable: boolean | null; detail: string }> {
  if (!process.env.SONDER_TRANSCRIBE_TOKEN_FILE) return { reachable: null, detail: "Not configured." };
  let token: string;
  try { token = readPrivateToken(process.env.SONDER_TRANSCRIBE_TOKEN_FILE); }
  catch (error) { return { reachable: false, detail: error instanceof TranscriptionFailure ? error.message : "Credential unavailable." }; }
  const dispatcher = new Agent({ connect: { timeout: 5000 }, headersTimeout: 5000, bodyTimeout: 5000 });
  try {
    for (const path of ["/health", "/v1/models"]) {
      const response = await fetcher(`http://127.0.0.1:8790${path}`, {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000), dispatcher,
      } as RequestInit & { dispatcher: Agent });
      if (response.ok) return { reachable: true, detail: "Available." };
      if (response.status !== 404) return { reachable: false, detail: `Service returned ${response.status}.` };
    }
    return { reachable: false, detail: "Service health is unavailable." };
  } catch (error) {
    return { reachable: false, detail: error instanceof Error ? "Service is unavailable." : "Service health is unavailable." };
  } finally { await dispatcher.destroy(); }
}

/** Fixed private tunnel and model: no local or third-party fallback. */
export async function transcribeFeedback(row: FeedbackRow, fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<Transcript> {
  if (!row.media_key || !row.audio_mime) throw new TranscriptionFailure("The audio is no longer available.", false);
  const token = readPrivateToken(process.env.SONDER_TRANSCRIBE_TOKEN_FILE);
  const fd = openFeedbackMedia(row.media_key, "audio", row.audio_mime);
  if (fd === null) throw new TranscriptionFailure("The audio is no longer available.", false);
  let bytes: Buffer;
  try {
    if (fstatSync(fd).size > MAX_AUDIO_BYTES) throw new TranscriptionFailure("The stored voice note is too large.", false);
    bytes = readFileSync(fd);
  } finally { closeSync(fd); }
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(bytes)], { type: row.audio_mime as AudioMime }), "voice");
  form.set("model", TRANSCRIBE_MODEL);
  form.set("response_format", "verbose_json");
  form.set("stream", "false");
  const dispatcher = new Agent({ connect: { timeout: 5000 }, headersTimeout: 300_000, bodyTimeout: 300_000 });
  let response: Response;
  try {
    response = await fetcher(TRANSCRIBE_URL, {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000), dispatcher,
    } as RequestInit & { dispatcher: Agent });
    if (!response.ok)
      throw new TranscriptionFailure(`Transcription service returned ${response.status}.`, response.status === 429 || response.status >= 500);
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > 1024 * 1024) throw new TranscriptionFailure("The transcription response is too large.", false);
    const reader = response.body?.getReader();
    if (!reader) throw new TranscriptionFailure("Transcription service returned an invalid response.", false);
    const parts: Uint8Array[] = [];
    let received = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      received += part.value.byteLength;
      if (received > 1024 * 1024) {
        await reader.cancel();
        throw new TranscriptionFailure("The transcription response is too large.", false);
      }
      parts.push(part.value);
    }
    let json: { text?: unknown; segments?: unknown };
    try { json = JSON.parse(Buffer.concat(parts).toString("utf8")) as typeof json; }
    catch (error) { throw Object.assign(new TranscriptionFailure("Transcription service returned an invalid response.", false), { cause: error }); }
    if (!json || typeof json !== "object" || typeof json.text !== "string") throw new TranscriptionFailure("Transcription service returned an invalid response.", false);
    const segments = Array.isArray(json.segments) ? json.segments.slice(0, 500).flatMap((entry: unknown) => {
      if (!entry || typeof entry !== "object") return [];
      const seg = entry as Record<string, unknown>;
      if (typeof seg.start !== "number" || typeof seg.end !== "number" || !Number.isFinite(seg.start) || !Number.isFinite(seg.end) ||
          seg.start < 0 || seg.end < seg.start || seg.end > 180 || typeof seg.text !== "string") return [];
      return [{ start: seg.start, end: seg.end, text: seg.text.slice(0, 1000) }];
    }) : [];
    return { text: json.text.trim().slice(0, MAX_TRANSCRIPT_CHARS), segments };
  } catch (error) {
    if (error instanceof TranscriptionFailure) throw error;
    throw new TranscriptionFailure("The transcription service is unavailable.", true);
  } finally { await dispatcher.destroy(); }
}

export async function runTranscription(now = Date.now(), run: (row: FeedbackRow) => Promise<Transcript> = transcribeFeedback, log?: (line: string) => void, stopped?: () => boolean): Promise<void> {
  const row = claimTranscription(now);
  if (!row || !row.transcript_claim) return;
  try {
    const result = await run(row);
    if (stopped?.()) return;
    const message = [row.user_note.trim(), `[Voice] ${result.text || "(no speech detected)"}`].filter(Boolean).join("\n\n").slice(0, MAX_TRANSCRIPT_CHARS);
    const updated = sqlite.prepare(`UPDATE feedback_reports SET transcript=?,transcript_segments=?,message=?,transcript_status='done',transcript_error='',
      transcript_claim=NULL,transcript_claimed_at=NULL,ready_at=COALESCE(ready_at,?),updated_at=? WHERE id=? AND transcript_claim=?`)
      .run(result.text, JSON.stringify(result.segments), message, Date.now(), Date.now(), row.id, row.transcript_claim);
    if (updated.changes && !row.ready_at) signalFeedbackSafely(log);
  } catch (error) {
    if (stopped?.()) return;
    const failure = error instanceof TranscriptionFailure ? error : new TranscriptionFailure("The transcription service is unavailable.", true);
    const retry = failure.retryable && row.transcript_attempts < TRANSCRIBE_MAX_ATTEMPTS;
    const at = Date.now();
    const updated = sqlite.prepare(`UPDATE feedback_reports SET transcript_status=?,transcript_error=?,next_attempt_at=?,
      transcript_claim=NULL,transcript_claimed_at=NULL,ready_at=CASE WHEN ? THEN ready_at ELSE COALESCE(ready_at,?) END,updated_at=? WHERE id=? AND transcript_claim=?`)
      .run(retry ? "pending" : "failed", failure.message, retry ? at + retryDelay(row.transcript_attempts) : 0,
        retry ? 1 : 0, at, at, row.id, row.transcript_claim);
    if (updated.changes && !retry && !row.ready_at) signalFeedbackSafely(log);
  }
}

export function reconcileFeedback(now = Date.now(), log?: (line: string) => void): void {
  // Only an untouched claim can expire. A launch in progress or bound to a dispatch stays fenced until reconciled.
  sqlite.prepare("UPDATE feedback_reports SET triage_status='pending',triage_claim=NULL,triage_claimed_at=NULL WHERE triage_status='claimed' AND triage_claimed_at<?")
    .run(now - 30 * 60_000);
  // Resolve old audio even if the service has been unavailable for 90 days; text and diagnostics remain available.
  const expired = sqlite.prepare("SELECT * FROM feedback_reports WHERE media_key IS NOT NULL AND audio_mime IS NOT NULL AND audio_purged_at IS NULL AND created_at<? AND transcript_status!='processing'")
    .all(now - AUDIO_RETENTION_MS) as FeedbackRow[];
  for (const row of expired) {
    try {
      sqlite.transaction(() => {
        const current = feedbackById(row.id);
        if (!current || !current.media_key || !current.audio_mime || current.audio_purged_at !== null || current.transcript_status === "processing") return;
        removeFeedbackAudio(current.media_key, current.audio_mime);
        sqlite.prepare("UPDATE feedback_reports SET audio_purged_at=?,transcript_status=CASE WHEN transcript_status='pending' THEN 'failed' ELSE transcript_status END,transcript_error=CASE WHEN transcript_status='pending' THEN 'Audio expired before transcription.' ELSE transcript_error END,ready_at=COALESCE(ready_at,?),updated_at=? WHERE id=?")
          .run(now, now, now, row.id);
      }).immediate();
    } catch (error) { log?.(`Feedback audio retention failed (${error instanceof Error ? error.name : "unknown"}); it will retry.`); }
  }
  try {
    const keys = new Set((sqlite.prepare("SELECT media_key FROM feedback_reports WHERE media_key IS NOT NULL").all() as { media_key: string }[]).map((r) => r.media_key));
    removeOrphanFeedbackMedia(keys, now - 60 * 60_000);
  } catch (error) { log?.(`Feedback media cleanup failed (${error instanceof Error ? error.name : "unknown"}); it will retry.`); }
  if (sqlite.prepare("SELECT 1 FROM feedback_reports WHERE status='open' AND ready_at IS NOT NULL AND triage_status='pending' LIMIT 1").get()) signalFeedbackSafely(log);
}

export function feedbackLoop(log?: (line: string) => void): BackgroundProcess {
  let lastSweep = 0;
  let stopped = false;
  let controller: AbortController | null = null;
  return {
    id: "feedback", intervalMs: 5_000, runAtStart: true,
    async tick() {
      const now = Date.now();
      if (now - lastSweep >= RECONCILE_MS) { lastSweep = now; reconcileFeedback(now, log); }
      controller = new AbortController();
      const signal = controller.signal;
      try { await runTranscription(now, (row) => transcribeFeedback(row, fetch, signal), log, () => stopped); }
      finally { controller = null; }
    },
    stop() { stopped = true; controller?.abort(); },
  };
}
