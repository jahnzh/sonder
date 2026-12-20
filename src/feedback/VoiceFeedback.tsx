import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, LoaderCircle, Mic, Square, X } from "lucide-react";
import { api } from "../lib";
import { getServerOrigin } from "../api-config";
import { usePlayer } from "../player";
import type { Route } from "../routes";
import { captureRedactedScreenshot, feedbackPage, FeedbackTrail, type FeedbackSnapshot } from "./context";
import { FeedbackAudioPreview } from "./AudioPreview";
import "./feedback.css";

const MAX_RECORD_MS = 180_000;
const HOLD_MS = 450;
const MIN_RECORD_MS = 700;
const POS_KEY = "sonder-feedback-button-position";
type Phase = "idle" | "starting" | "recording" | "preparing" | "review" | "uploading" | "sent" | "error";
type Category = "bug" | "ui" | "idea" | "other";
type Position = { side: "left" | "right"; bottom: number };
type Draft = { id: string; audio: Blob; screenshot: Blob | null; snapshot: FeedbackSnapshot; duration: number };
// An expired session can unmount the recorder before an upload error is shown. Keep its draft in this page's memory,
// scoped to the same account and server, so signing back in can retry it without exposing it to another account.
const drafts = new Map<string, { draft: Draft; category: Category; includeScreenshot: boolean; savedAt: number }>();
const categories: { id: Category; label: string }[] = [
  { id: "bug", label: "Bug" }, { id: "ui", label: "Layout" }, { id: "idea", label: "Idea" }, { id: "other", label: "Other" },
];
const clampBottom = (value: number) => Math.max(8, Math.min(window.innerHeight - 58, Math.round(value)));
function loadPosition(): Position {
  try {
    const saved = JSON.parse(localStorage.getItem(POS_KEY) || "null") as Position | null;
    if (saved && (saved.side === "left" || saved.side === "right") && Number.isFinite(saved.bottom)) return { ...saved, bottom: clampBottom(saved.bottom) };
  } catch { /* A corrupt device preference only resets the button position. */ }
  return { side: "right", bottom: innerWidth < 1024 ? clampBottom(innerHeight * 0.36) : 16 };
}
function mimeType(): string {
  return ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus", "audio/ogg"]
    .find((mime) => MediaRecorder.isTypeSupported?.(mime)) || "";
}
function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
function micError(error: unknown): string {
  const name = (error as DOMException)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "Microphone access is blocked. Allow the microphone in your browser or Android app permissions, then try again.";
  if (name === "NotFoundError") return "No microphone was found on this device.";
  if (name === "NotReadableError") return "The microphone is busy in another app.";
  return "The microphone could not start. Please try again.";
}
function portalTarget(): Element {
  const fullscreen = document.fullscreenElement;
  const scope = fullscreen || document;
  const dialogs = scope.querySelectorAll("dialog[open]");
  return dialogs[dialogs.length - 1] || fullscreen || document.body;
}

function ScreenshotPreview({ blob }: { blob: Blob }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const value = URL.createObjectURL(blob);
    setUrl(value);
    return () => URL.revokeObjectURL(value);
  }, [blob]);
  return url ? <details><summary>View redacted screenshot</summary><img className="feedback-shot-preview" src={url} alt="Redacted page layout without text or images" /></details> : null;
}

export function VoiceFeedback({ route, userId }: { route: Route["name"]; userId: number }) {
  const player = usePlayer();
  const draftKey = `${getServerOrigin() || location.origin}:${userId}`;
  const [enabled, setEnabled] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [position, setPosition] = useState<Position>(loadPosition);
  const [container, setContainer] = useState<Element>(portalTarget);
  const [elapsed, setElapsed] = useState(0);
  const [category, setCategory] = useState<Category>("other");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [includeScreenshot, setIncludeScreenshot] = useState(true);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [transcript, setTranscript] = useState("");
  const phaseRef = useRef<Phase>("idle");
  const trail = useRef(new FeedbackTrail(feedbackPage(route)));
  const snapshot = useRef<FeedbackSnapshot | null>(null);
  const screenshot = useRef<Promise<Blob | null> | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const chunks = useRef<Blob[]>([]);
  const startedAt = useRef(0);
  const generation = useRef(0);
  const stopAfterStart = useRef(false);
  const mode = useRef<"toggle" | "hold">("toggle");
  const timer = useRef<number | undefined>(undefined);
  const tick = useRef<number | undefined>(undefined);
  const polling = useRef<number | undefined>(undefined);
  const playbackRelease = useRef<(() => void) | null>(null);
  const gesture = useRef<{ x: number; y: number; time: number; started: boolean; stop: boolean; dragging: boolean } | null>(null);
  const go = useCallback((value: Phase) => { phaseRef.current = value; setPhase(value); }, []);

  useEffect(() => {
    const saved = drafts.get(draftKey);
    if (!saved) return;
    if (Date.now() - saved.savedAt > 3_600_000) { drafts.delete(draftKey); return; }
    setDraft(saved.draft); setCategory(saved.category); setIncludeScreenshot(saved.includeScreenshot); go("review");
  }, [draftKey, go]);

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void api<{ enabled: boolean }>("/feedback/voice/config").then((value) => {
        if (!active) return;
        if (!value.enabled) reset();
        setEnabled(value.enabled);
      })
        .catch(() => { /* Keep the last confirmed permission while the connection is unavailable. */ });
    };
    refresh();
    window.addEventListener("online", refresh);
    return () => { active = false; window.removeEventListener("online", refresh); };
  }, []);
  useEffect(() => enabled ? trail.current.install() : undefined, [enabled]);
  useEffect(() => { if (enabled) trail.current.navigate(feedbackPage(route)); }, [route, enabled]);
  useEffect(() => {
    const update = () => setContainer(portalTarget());
    const observer = new MutationObserver(update);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open"] });
    document.addEventListener("fullscreenchange", update);
    return () => { observer.disconnect(); document.removeEventListener("fullscreenchange", update); };
  }, []);
  useEffect(() => {
    const resize = () => setPosition((old) => ({ ...old, bottom: clampBottom(old.bottom) }));
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const release = () => {
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
  };
  const clearTimers = () => {
    window.clearTimeout(timer.current);
    window.clearInterval(tick.current);
    window.clearInterval(polling.current);
  };
  const restorePlayback = () => {
    const releasePlayback = playbackRelease.current;
    playbackRelease.current = null;
    releasePlayback?.();
  };
  const pausePlayback = async () => {
    const serial = generation.current;
    const releasePlayback = await player.suspendForFeedback();
    if (generation.current !== serial) {
      releasePlayback?.();
      throw new Error("The feedback interaction ended.");
    }
    if (releasePlayback) {
      const previous = playbackRelease.current;
      playbackRelease.current = releasePlayback;
      previous?.();
    }
  };
  const reset = (keepPlayback = false) => {
    generation.current++;
    clearTimers();
    const active = recorder.current;
    recorder.current = null;
    if (active && active.state !== "inactive") active.stop();
    release();
    if (!keepPlayback) restorePlayback();
    drafts.delete(draftKey);
    chunks.current = [];
    stopAfterStart.current = false;
    setDraft(null); setError(""); setElapsed(0); setTranscript(""); setExpanded(false); setIncludeScreenshot(true);
    go("idle");
  };
  useEffect(() => () => {
    generation.current++;
    clearTimers();
    const active = recorder.current;
    if (active && active.state !== "inactive") active.stop();
    release();
  }, []);

  const stop = () => {
    if (phaseRef.current === "starting") { stopAfterStart.current = true; return; }
    const active = recorder.current;
    if (active && active.state !== "inactive") active.stop();
  };
  useEffect(() => {
    const hidden = () => { if (document.hidden && (phaseRef.current === "starting" || phaseRef.current === "recording")) stop(); };
    document.addEventListener("visibilitychange", hidden);
    return () => document.removeEventListener("visibilitychange", hidden);
  }, []);

  const begin = () => {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError("Voice notes need HTTPS and a browser with microphone recording support."); go("error"); return;
    }
    const serial = ++generation.current;
    snapshot.current = trail.current.snapshot();
    screenshot.current = null;
    stopAfterStart.current = false;
    mode.current = "toggle";
    setError(""); setTranscript(""); setElapsed(0); setExpanded(false); go("starting");
    void (async () => {
      try {
        await pausePlayback();
      } catch (err) {
        if (generation.current === serial) { setError((err as Error).message || "The audiobook could not pause."); go("error"); }
        return;
      }
      if (generation.current !== serial) return;
      let captured: MediaStream;
      try { captured = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } }); }
      catch (err) { if (generation.current === serial) { restorePlayback(); setError(micError(err)); go("error"); } return; }
      if (generation.current !== serial) { captured.getTracks().forEach((track) => track.stop()); return; }
      if (!player.canRecordFeedback()) {
        captured.getTracks().forEach((track) => track.stop());
        restorePlayback(); setError("Playback changed while the microphone was opening. Try voice feedback again."); go("error"); return;
      }
      stream.current = captured;
      let active: MediaRecorder;
      try {
        const mime = mimeType();
        active = new MediaRecorder(captured, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 32_000 });
      } catch (err) { release(); restorePlayback(); setError(micError(err)); go("error"); return; }
      chunks.current = [];
      recorder.current = active;
      active.ondataavailable = (event) => { if (event.data.size) chunks.current.push(event.data); };
      active.onerror = () => {
        if (active.state !== "inactive") active.stop();
        else if (generation.current === serial) {
          release(); restorePlayback(); setError("The microphone stopped unexpectedly. Please try again."); go("error");
        }
      };
      active.onstop = () => {
        window.clearTimeout(timer.current); window.clearInterval(tick.current);
        release();
        if (generation.current !== serial) return;
        const stoppedAt = Date.now();
        const length = stoppedAt - startedAt.current;
        const audio = new Blob(chunks.current, { type: active.mimeType || "audio/webm" });
        chunks.current = []; recorder.current = null;
        if (length < MIN_RECORD_MS || audio.size < 512) {
          restorePlayback(); setError("That was too short. Tap to start and stop, or hold while you talk."); go("error"); return;
        }
        if (length > MAX_RECORD_MS) { restorePlayback(); setError("That voice note exceeded three minutes. Please record a shorter one."); go("error"); return; }
        if (audio.size > 12 * 1024 * 1024) { restorePlayback(); setError("That voice note is too large. Please record a shorter one."); go("error"); return; }
        go("preparing");
        void (async () => {
          const shot = await Promise.race([screenshot.current ?? Promise.resolve(null), new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 6000))]);
          if (generation.current !== serial) return;
          const base = snapshot.current!;
          const complete: FeedbackSnapshot = { ...base, trail: trail.current.current(base.pressed_at - 90_000),
            recording: { started_at: startedAt.current, stopped_at: stoppedAt, duration_ms: length, mode: mode.current } };
          const prepared = { id: crypto.randomUUID(), audio, screenshot: shot && shot.size <= 4 * 1024 * 1024 ? shot : null, snapshot: complete, duration: length };
          drafts.set(draftKey, { draft: prepared, category, includeScreenshot: true, savedAt: Date.now() });
          setDraft(prepared);
          go("review");
        })();
      };
      try { active.start(1000); } catch (err) { release(); restorePlayback(); setError(micError(err)); go("error"); return; }
      startedAt.current = Date.now();
      go("recording");
      // Recording is already running before the redacted layout capture can do any expensive DOM work.
      screenshot.current = captureRedactedScreenshot().catch(() => null);
      tick.current = window.setInterval(() => setElapsed(Date.now() - startedAt.current), 250);
      // Leave room for event-loop scheduling; never label a longer recording as three minutes.
      timer.current = window.setTimeout(stop, MAX_RECORD_MS - 1000);
      if (stopAfterStart.current) stop();
    })();
  };

  const onPointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    const current = phaseRef.current;
    const started = current === "idle" || current === "sent" || current === "error";
    gesture.current = { x: event.clientX, y: event.clientY, time: performance.now(), started, stop: current === "recording", dragging: false };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* Pointer capture can be unavailable. */ }
    if (started) { if (current !== "idle") reset(); begin(); }
  };
  const onPointerMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const press = gesture.current;
    if (!press) return;
    if (!press.dragging && Math.hypot(event.clientX - press.x, event.clientY - press.y) < 12) return;
    if (!press.dragging) { press.dragging = true; if (press.started) reset(); }
    setPosition({ side: event.clientX < innerWidth / 2 ? "left" : "right", bottom: clampBottom(innerHeight - event.clientY - 22) });
  };
  const onPointerUp = () => {
    const press = gesture.current; gesture.current = null;
    if (!press) return;
    if (press.dragging) {
      setPosition((value) => { try { localStorage.setItem(POS_KEY, JSON.stringify(value)); } catch { /* Device storage is optional. */ } return value; });
      return;
    }
    if (press.stop) { stop(); return; }
    if (press.started && performance.now() - press.time >= HOLD_MS) { mode.current = "hold"; stop(); }
  };
  const poll = (id: number) => {
    const until = Date.now() + 120_000;
    window.clearInterval(polling.current);
    polling.current = window.setInterval(() => {
      if (Date.now() >= until) { window.clearInterval(polling.current); return; }
      void api<{ transcriptStatus: string; transcript: string; transcriptError: string; retryable: boolean }>(`/feedback/mine/${id}`).then((status) => {
        if (status.transcriptStatus === "done") { setTranscript(status.transcript || "No speech detected."); window.clearInterval(polling.current); }
        else if (status.transcriptStatus === "failed") { setTranscript("Audio saved. An administrator can retry transcription."); window.clearInterval(polling.current); }
        else if (status.transcriptError) setTranscript("Audio saved. Transcription will retry.");
      }).catch(() => { /* Keep polling after a temporary connection failure. */ });
    }, 3000);
  };
  const send = async () => {
    if (!draft || phaseRef.current !== "review") return;
    go("uploading"); setError("");
    const form = new FormData();
    drafts.set(draftKey, { draft, category, includeScreenshot, savedAt: Date.now() });
    form.append("audio", draft.audio, "voice");
    if (includeScreenshot && draft.screenshot) form.append("screenshot", draft.screenshot, "screenshot.jpg");
    form.append("snapshot", JSON.stringify(draft.snapshot));
    form.append("category", category);
    form.append("page", draft.snapshot.page);
    form.append("duration_ms", String(draft.duration));
    try {
      const result = await api<{ report: { id: number } }>("/feedback/voice", { method: "POST", headers: { "X-Sonder-Feedback-Id": draft.id }, body: form });
      drafts.delete(draftKey); setDraft(null); restorePlayback(); setTranscript("Audio saved. Transcribing…"); setExpanded(true); go("sent"); poll(result.report.id);
    } catch (err) {
      setError((err as Error).message || "Could not send the voice note. Please try again.");
      go("review");
    }
  };

  if (!enabled) return null;
  const busy = phase === "starting" || phase === "recording";
  const waiting = phase === "preparing" || phase === "uploading";
  const panel = phase === "review" || phase === "error" || (expanded && (busy || phase === "sent"));
  return createPortal(
    <div data-feedback-ignore className={`feedback-floating feedback-${position.side}`} style={{ [position.side]: "max(12px, env(safe-area-inset-" + position.side + "))", bottom: `min(calc(${position.bottom}px + env(safe-area-inset-bottom)), calc(100dvh - 58px))` }}>
      {panel && <div className={`feedback-popover ${position.bottom > innerHeight / 2 ? "feedback-popover-below" : ""}`}>
        {busy && <><strong>Recording {duration(elapsed)}</strong><p>Tap stop or release to review. The note can include a redacted screenshot and recent controls. Recording stops at 3 minutes.</p></>}
        {phase === "review" && draft && <>
          <strong>Review voice note · {duration(draft.duration)}</strong>
          <FeedbackAudioPreview blob={draft.audio} label="Review voice note" beforePlay={pausePlayback} audiobookPlaying={player.playing} />
          <p>Your audiobook is paused while you record and review. It resumes afterward if you leave its controls untouched. Nothing is sent until you choose Send.</p>
          <div className="feedback-categories" role="group" aria-label="Feedback category">{categories.map((c) => <button key={c.id} type="button" aria-pressed={category === c.id} onClick={() => setCategory(c.id)}>{c.label}</button>)}</div>
          {draft.screenshot && <label className="feedback-include"><input type="checkbox" checked={includeScreenshot} onChange={(event) => setIncludeScreenshot(event.target.checked)} /> Include a redacted screenshot (no text or images)</label>}
          {draft.screenshot && includeScreenshot && <ScreenshotPreview blob={draft.screenshot} />}
          <p>Recent control taps and the page type are included. Text, book content and input values are excluded.</p>
          {error && <p role="alert" className="feedback-error">{error}</p>}
          <div className="feedback-actions"><button type="button" onClick={() => reset()}>Discard</button><button type="button" onClick={() => { reset(true); begin(); }}>Re-record</button><button type="button" className="feedback-primary" onClick={() => void send()}>{error ? "Retry" : "Send"}</button></div>
        </>}
        {phase === "error" && <><p role="alert" className="feedback-error">{error}</p><button type="button" onClick={() => reset()}>Dismiss</button></>}
        {phase === "sent" && <p role="status">{transcript || "Audio saved."}</p>}
      </div>}
      {(busy || phase === "sent") && <><button type="button" className="feedback-mini" onClick={() => reset()} aria-label={busy ? "Discard voice note" : "Close voice feedback"}><X size={16} /></button><button type="button" className="feedback-status" onClick={() => setExpanded((value) => !value)} aria-expanded={panel}>{busy ? duration(elapsed) : "Saved"} <ChevronDown size={15} /></button></>}
      {waiting && <span className="feedback-status" role="status">{phase === "preparing" ? "Preparing…" : "Sending…"}</span>}
      <button type="button" className={`feedback-mic ${busy ? "recording" : ""}`} disabled={waiting || phase === "review"}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
        onContextMenu={(event) => event.preventDefault()}
        onClick={(event) => { if (event.detail === 0) { if (phaseRef.current === "recording") stop(); else if (["idle", "sent", "error"].includes(phaseRef.current)) { if (phaseRef.current !== "idle") reset(); begin(); } } }}
        aria-label={busy ? "Stop and review voice feedback" : "Record voice feedback: tap or hold to talk"} title="Voice feedback: tap to record, hold to talk, drag to move">
        {phase === "recording" ? <Square size={17} fill="currentColor" /> : waiting || phase === "starting" ? <LoaderCircle size={20} /> : phase === "sent" ? <Check size={20} /> : <Mic size={20} />}
      </button>
    </div>, container,
  );
}
