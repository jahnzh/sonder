import { useCallback, useEffect, useRef, useState } from "react";
import { apiUrl } from "../api-config";
import { api } from "../lib";
import { usePlayer } from "../player";
import type { FeedbackSnapshot } from "./context";
import { feedbackTimeline, type TranscriptSegment } from "./timeline";
import { FeedbackAudioPreview } from "./AudioPreview";
import "./feedback.css";

type Category = "bug" | "ui" | "idea" | "other";
const categories: { value: Category; label: string }[] = [
  { value: "bug", label: "Bug / Broken" }, { value: "ui", label: "UI / Layout" },
  { value: "idea", label: "Feature idea" }, { value: "other", label: "Other" },
];
type Report = {
  id: number; username: string; source: "text" | "voice"; category: Category; status: "open" | "resolved";
  message: string; page: string; createdAt: number; updatedAt: number; hasAudio: boolean; hasScreenshot: boolean; audioPurgedAt: number | null;
  audioDurationMs: number; transcript: string; transcriptStatus: string; transcriptError: string; transcriptRetryable: boolean;
  snapshot?: FeedbackSnapshot; transcriptSegments?: TranscriptSegment[];
};
type Health = { configured: boolean; reachable: boolean | null; detail: string; counts: { status: string; count: number }[]; backlogLimit: number; audioRetentionDays: number };

function PrivateMedia({ id, kind }: { id: number; kind: "audio" | "screenshot" }) {
  const player = usePlayer();
  const [url, setUrl] = useState("");
  const [blob, setBlob] = useState<Blob | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const playbackRelease = useRef<(() => void) | null>(null);
  const live = useRef(true);
  const restore = () => { const release = playbackRelease.current; playbackRelease.current = null; release?.(); };
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  useEffect(() => () => { live.current = false; restore(); }, []);
  const pausePlayback = async () => {
    const release = await player.suspendForFeedback();
    if (!live.current) { release?.(); throw new Error("The preview was closed."); }
    if (release) { const previous = playbackRelease.current; playbackRelease.current = release; previous?.(); }
  };
  const load = async () => {
    setLoading(true); setError("");
    try {
      const response = await fetch(apiUrl(`/api/feedback/admin/${id}/media/${kind}`), { cache: "no-store" });
      if (!response.ok) throw new Error("The attachment could not be loaded.");
      const data = await response.blob();
      setBlob(data);
      if (kind === "screenshot") setUrl(URL.createObjectURL(data));
    } catch (err) { setError((err as Error).message || "The attachment could not be loaded."); }
    finally { setLoading(false); }
  };
  return <div className="feedback-media">
    {!blob && <button type="button" onClick={() => void load()} disabled={loading}>{loading ? "Loading…" : kind === "audio" ? "Load voice note" : "Show redacted screenshot"}</button>}
    {blob && kind === "audio" && <FeedbackAudioPreview blob={blob} label="Feedback voice note" beforePlay={pausePlayback} onStop={restore} audiobookPlaying={player.playing} />}
    {url && kind === "screenshot" && <img src={url} alt="Redacted screenshot of the page layout" />}
    {error && <p role="alert" className="feedback-error">{error}</p>}
  </div>;
}

function ReportCard({ report, changed }: { report: Report; changed: () => void }) {
  const [detail, setDetail] = useState<Report | null>(null);
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoading(true);
    void api<{ report: Report }>(`/feedback/admin/${report.id}`)
      .then((value) => { if (live) { setDetail(value.report); setError(""); } })
      .catch((err) => { if (live) setError((err as Error).message || "The report could not be loaded."); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [open, report.id, report.updatedAt]);
  const action = async (path: string, method: string, body?: unknown) => {
    setWorking(true); setError("");
    try { await api(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) }); setDetail(null); changed(); }
    catch (err) { setError((err as Error).message || "The report could not be updated."); }
    finally { setWorking(false); }
  };
  const snapshot = detail?.snapshot;
  const rows = snapshot ? feedbackTimeline(snapshot, detail?.transcriptSegments ?? []) : [];
  return <article className="feedback-report">
    <div className="feedback-report-heading"><strong>{categories.find((category) => category.value === report.category)?.label || report.category}</strong><span>{report.status} · {report.source}</span></div>
    <small>{report.username} · {new Date(report.createdAt).toLocaleString()} · {report.page}</small>
    {report.message && <p className="feedback-report-message">{report.message}</p>}
    {report.source === "voice" && <>
      <p>Transcript: {report.transcriptStatus || "pending"}{report.transcriptRetryable ? " · will retry" : ""}{report.transcriptError ? ` · ${report.transcriptError}` : ""}</p>
      {report.audioPurgedAt && <p>Audio expired on {new Date(report.audioPurgedAt).toLocaleDateString()}; the report is kept.</p>}
      {report.hasAudio && <PrivateMedia id={report.id} kind="audio" />}
      {report.hasScreenshot && <PrivateMedia id={report.id} kind="screenshot" />}
      {report.hasAudio && ["done", "failed"].includes(report.transcriptStatus) && <button type="button" disabled={working} onClick={() => void action(`/feedback/admin/${report.id}/transcribe`, "POST")}>Re-transcribe</button>}
      <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open}>{open ? "Hide" : "Show"} context and timeline</button>
      {open && loading && <p role="status">Loading context…</p>}
      {open && snapshot && <div className="feedback-timeline">
        <p>Page: {snapshot.page} · {snapshot.viewport.width} × {snapshot.viewport.height}</p>
        <ol>{rows.map((row, index) => <li key={`${row.at}-${index}`}><time>{((row.at - snapshot.pressed_at) / 1000).toFixed(1)}s</time><span>{row.kind === "speech" ? `Voice: ${row.text}` : row.text}</span></li>)}</ol>
      </div>}
    </>}
    {error && <p role="alert" className="feedback-error">{error}</p>}
    <div className="feedback-report-actions">
      <button type="button" disabled={working} onClick={() => void action(`/feedback/admin/${report.id}`, "PATCH", { status: report.status === "open" ? "resolved" : "open" })}>{report.status === "open" ? "Resolve" : "Reopen"}</button>
      <button type="button" disabled={working} onClick={() => { if (window.confirm("Permanently delete this feedback and its attachments?")) void action(`/feedback/admin/${report.id}`, "DELETE"); }}>Delete</button>
    </div>
  </article>;
}

function FeedbackInbox({ revision }: { revision: number }) {
  const [reports, setReports] = useState<Report[]>([]);
  const [health, setHealth] = useState<Health | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    void Promise.all([api<{ reports: Report[] }>("/feedback/admin"), api<Health>("/feedback/admin/health")])
      .then(([list, status]) => { setReports(list.reports); setHealth(status); setError(""); })
      .catch((err) => setError((err as Error).message || "The feedback inbox could not be loaded."));
  }, []);
  useEffect(load, [load, revision]);
  return <section className="feedback-inbox" aria-label="Feedback inbox">
    <div className="feedback-report-heading"><h3>Feedback inbox</h3><button type="button" onClick={load}>Refresh</button></div>
    {health && <p>Transcription: {health.configured ? health.reachable ? "available" : "unavailable" : "not configured"} · {health.counts.map((count) => `${count.count} ${count.status}`).join(", ") || "no voice notes"} · audio kept {health.audioRetentionDays} days</p>}
    {error && <p role="alert" className="feedback-error">{error}</p>}
    {!reports.length && !error && <p>No feedback yet.</p>}
    {reports.map((report) => <ReportCard key={report.id} report={report} changed={load} />)}
  </section>;
}

export function FeedbackPage({ admin, available }: { admin: boolean; available: boolean }) {
  const [category, setCategory] = useState<Category>("bug");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  const [sending, setSending] = useState(false);
  const [revision, setRevision] = useState(0);
  const requestKey = useRef<string | null>(null);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (message.trim().length < 3) { setError("Please write at least three characters."); return; }
    setSending(true); setError(""); setSent(false);
    try {
      requestKey.current ??= crypto.randomUUID();
      await api("/feedback", { method: "POST", headers: { "X-Sonder-Feedback-Id": requestKey.current }, body: JSON.stringify({ category, message: message.trim(), page: "settings-page" }) });
      requestKey.current = null;
      setMessage(""); setSent(true); setRevision((value) => value + 1);
    } catch (err) { setError((err as Error).message || "Could not send feedback. Please try again."); }
    finally { setSending(false); }
  };
  if (!available) return <p>Feedback is available when sign-in is enabled on the server.</p>;
  return <div className="feedback-page">
    <form onSubmit={submit} className="feedback-form">
      <h3>Send feedback</h3>
      <p>Tell the administrator about a problem or an idea.</p>
      <div className="feedback-categories" role="group" aria-label="Feedback category">{categories.map((item) => <button key={item.value} type="button" disabled={sending} aria-pressed={category === item.value} onClick={() => { if (item.value !== category) requestKey.current = null; setCategory(item.value); }}>{item.label}</button>)}</div>
      <label htmlFor="feedback-message">Your message</label>
      <textarea id="feedback-message" value={message} disabled={sending} onChange={(event) => { requestKey.current = null; setMessage(event.target.value); }} maxLength={4000} rows={5} placeholder="What went wrong, or what could be better?" />
      {error && <p role="alert" className="feedback-error">{error}</p>}
      {sent && <p role="status">Feedback saved for review. Thank you.</p>}
      <button type="submit" disabled={sending || message.trim().length < 3}>{sending ? "Sending…" : "Send feedback"}</button>
    </form>
    {admin && <FeedbackInbox revision={revision} />}
  </div>;
}
