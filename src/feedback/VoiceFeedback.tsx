import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, LoaderCircle, Mic, Square, X } from "lucide-react";
import { api, userId as currentUserId } from "../lib";
import { getServerOrigin } from "../api-config";
import { usePlayer } from "../player";
import type { Route } from "../routes";
import { captureRedactedScreenshot, feedbackPage, FeedbackTrail, type FeedbackSnapshot } from "./context";
import { FeedbackAudioPreview } from "./AudioPreview";
import { draftLifetime, purgeExpiredDrafts, voiceRecovery, type Category, type Draft, type VoiceNote } from "./voice-drafts";
import { uploadVoiceNote } from "./voice-upload";
import "./feedback.css";

const MAX_RECORD_MS = 180_000;
const HOLD_MS = 450;
const MIN_RECORD_MS = 700;
const POS_KEY = "sonder-feedback-button-position";
type Phase = "idle" | "starting" | "recording" | "preparing" | "review" | "uploading" | "sent" | "error";
type Position = { side: "left" | "right"; bottom: number };
type SentReport = { scope: string; id: number; text: string; savedAt: number };
// An expired session can unmount the recorder before an upload error is shown. Keep its draft in this page's memory,
// scoped to the same account and server, so signing back in can retry it without exposing it to another account.
const drafts = new Map<string, VoiceNote>();
// Signing out unmounts the recorder. Keep its expiry running without holding
// on to any of the component's state or the recording in a timer closure.
const detachedExpiry = new Map<string, number>();
function expireWhileSignedOut(scope: string, savedAt: number) {
  detachedExpiry.set(scope, window.setTimeout(() => {
    detachedExpiry.delete(scope);
    const note = drafts.get(scope);
    if (note?.savedAt !== savedAt) return;
    drafts.delete(scope);
    if (note.submitted) voiceRecovery(scope).remove(note.draft.id);
  }, savedAt + draftLifetime - Date.now()));
}

const sentReports = new Map<string, SentReport>();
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
  const dialogs = [...scope.querySelectorAll<HTMLElement>('dialog[open],[role="dialog"],[role="alertdialog"]')];
  if (fullscreen instanceof HTMLElement && fullscreen.matches('dialog[open],[role="dialog"],[role="alertdialog"]')) dialogs.unshift(fullscreen);
  const active = dialogs.filter((node) => {
    if (node.dataset.state === "closed" || node.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    for (let item: HTMLElement | null = node; item; item = item.parentElement) {
      const style = getComputedStyle(item);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    return true;
  });
  return active[active.length - 1] || fullscreen || document.body;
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
  const draftKey = feedbackScope(userId);
  return <ScopedRecorder key={draftKey} draftKey={draftKey} route={route} />;
}

function feedbackScope(id: number) {
  return `${getServerOrigin() || location.origin}:${id}`;
}

function ScopedRecorder({ route, draftKey }: { route: Route["name"]; draftKey: string }) {
  const player = usePlayer();
  const [recovery] = useState(() => voiceRecovery(draftKey));
  const [recovering, setRecovering] = useState(true);
  const [pendingId, setPendingId] = useState("");
  const [recoveryAttempt, setRecoveryAttempt] = useState(0);
  const [backup, setBackup] = useState<"saving" | "saved" | "unavailable">("unavailable");
  const upload = useRef<AbortController | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [position, setPosition] = useState<Position>(loadPosition);
  const [portalHost] = useState(() => {
    const host = document.createElement("div");
    host.className = "feedback-portal-host";
    host.setAttribute("popover", "manual");
    return host;
  });
  const [elapsed, setElapsed] = useState(0);
  const [category, setCategory] = useState<Category>("other");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [includeScreenshot, setIncludeScreenshot] = useState(true);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [lastReport, setLastReport] = useState<SentReport | null>(null);
  const scopeRef = useRef(draftKey);
  scopeRef.current = draftKey;
  const phaseRef = useRef<Phase>("idle");
  const trail = useRef(new FeedbackTrail(feedbackPage(route)));
  const snapshot = useRef<FeedbackSnapshot | null>(null);
  const screenshot = useRef<Promise<Blob | null> | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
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
    window.clearTimeout(detachedExpiry.get(draftKey));
    detachedExpiry.delete(draftKey);
    const sent = sentReports.get(draftKey);
    setLastReport(sent && Date.now() - sent.savedAt <= 86_400_000 ? sent : null);
    let active = true;
    purgeExpiredDrafts();
    void (async () => {
      const memory = drafts.get(draftKey);
      const saved = memory ?? await recovery.load();
      if (!active) return;
      setRecovering(false);
      if (saved && "pendingId" in saved) {
        setPendingId(saved.pendingId);
        return;
      }
      setPendingId("");
      if (!saved) return;
      if (Date.now() - saved.savedAt >= draftLifetime) {
        drafts.delete(draftKey);
        recovery.remove(saved.draft.id);
        return;
      }
      drafts.set(draftKey, saved);
      setDraft(saved.draft); setCategory(saved.category); setIncludeScreenshot(saved.includeScreenshot);
      setSubmitted(saved.submitted);
      if (!memory) setBackup("saved");
      go("review");
    })();
    return () => { active = false; };
  }, [draftKey, go, recovery, recoveryAttempt]);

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
  useLayoutEffect(() => {
    if (!enabled) return;
    const update = () => {
      const target = portalTarget();
      if (portalHost.parentElement !== target) {
        const focused = portalHost.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
        target.appendChild(portalHost);
        // A modal may have hidden or made the old body-level host inert before it moved.
        portalHost.removeAttribute("aria-hidden");
        portalHost.removeAttribute("inert");
        if (focused?.isConnected) focused.focus({ preventScroll: true });
      }
      if (typeof portalHost.showPopover === "function") {
        try { if (!portalHost.matches(":popover-open")) portalHost.showPopover(); }
        catch { /* A browser without a usable top layer keeps the in-dialog control. */ }
      }
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["open", "data-state", "hidden", "inert", "aria-hidden", "class", "style"] });
    const fullscreenChanged = () => {
      // Fullscreen enters the top layer after an already-open popover. Reopen the host so the recorder stays above it.
      const focused = portalHost.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
      try { if (portalHost.matches(":popover-open")) portalHost.hidePopover(); } catch { /* The ordinary in-dialog control remains available. */ }
      update();
      if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
    };
    document.addEventListener("fullscreenchange", fullscreenChanged);
    return () => { observer.disconnect(); document.removeEventListener("fullscreenchange", fullscreenChanged); portalHost.remove(); };
  }, [enabled, portalHost]);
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
    upload.current?.abort();
    upload.current = null;
    clearTimers();
    const active = recorder.current;
    recorder.current = null;
    if (active && active.state !== "inactive") active.stop();
    release();
    if (!keepPlayback) restorePlayback();
    const saved = drafts.get(draftKey);
    if (saved?.submitted) recovery.remove(saved.draft.id);
    drafts.delete(draftKey);
    stopAfterStart.current = false;
    setDraft(null); setError(""); setElapsed(0); setTranscript(""); setExpanded(false); setIncludeScreenshot(true); setSubmitted(false);
    go("idle");
  };
  useEffect(() => {
    scopeRef.current = draftKey;
    return () => {
      generation.current++;
      scopeRef.current = "";
      const saved = drafts.get(draftKey);
      if (saved) expireWhileSignedOut(draftKey, saved.savedAt);
      upload.current?.abort();
      upload.current = null;
      clearTimers();
      const active = recorder.current;
      if (active && active.state !== "inactive") active.stop();
      release();
    };
  }, [draftKey]);

  useEffect(() => {
    const note = drafts.get(draftKey);
    if (!draft || !note) return;
    const expire = () => {
      if (Date.now() - note.savedAt < draftLifetime || drafts.get(draftKey) !== note) return;
      reset();
      setError("The local voice note expired after one hour."); go("error");
    };
    const expiry = window.setTimeout(expire, note.savedAt + draftLifetime - Date.now());
    document.addEventListener("visibilitychange", expire);
    return () => {
      window.clearTimeout(expiry);
      document.removeEventListener("visibilitychange", expire);
    };
  }, [draft, draftKey, submitted, category, includeScreenshot]);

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
    try { snapshot.current = trail.current.snapshot(); }
    catch { restorePlayback(); setError("Could not prepare the recording. Please try again."); go("error"); return; }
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
      const chunks: Blob[] = [];
      recorder.current = active;
      active.ondataavailable = (event) => { if (generation.current === serial && recorder.current === active && event.data.size) chunks.push(event.data); };
      active.onerror = () => {
        if (generation.current !== serial || recorder.current !== active) return;
        if (active.state !== "inactive") active.stop();
        else if (generation.current === serial) {
          release(); restorePlayback(); setError("The microphone stopped unexpectedly. Please try again."); go("error");
        }
      };
      active.onstop = () => {
        if (generation.current !== serial || recorder.current !== active) return;
        window.clearTimeout(timer.current); window.clearInterval(tick.current);
        release();
        const stoppedAt = Date.now();
        const length = stoppedAt - startedAt.current;
        const audio = new Blob(chunks, { type: active.mimeType || "audio/webm" });
        recorder.current = null;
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
          drafts.set(draftKey, { draft: prepared, category, includeScreenshot: true, submitted: false, savedAt: Date.now() });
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
    if (pendingId || event.button !== 0) return;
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
  const refreshStatus = async (id: number): Promise<boolean> => {
    const scope = draftKey;
    try {
      const status = await api<{ transcriptStatus: string; transcript: string; transcriptError: string; retryable: boolean }>(`/feedback/mine/${id}`);
      if (scopeRef.current !== scope || sentReports.get(scope)?.id !== id) return true;
      const text = status.transcriptStatus === "done" ? status.transcript || "No speech detected."
        : status.transcriptStatus === "failed" ? "Audio saved. An administrator can retry transcription."
        : status.transcriptError ? "Audio saved. Transcription will retry." : "Audio saved. Transcribing…";
      const report = { scope, id, text, savedAt: Date.now() };
      sentReports.set(scope, report);
      setLastReport(report);
      if (phaseRef.current === "sent") setTranscript(text);
      return status.transcriptStatus === "done" || status.transcriptStatus === "failed";
    } catch {
      if (scopeRef.current === scope && phaseRef.current === "sent") setTranscript("Could not refresh the status. Try again.");
      return false;
    }
  };
  const poll = (id: number) => {
    const until = Date.now() + 120_000;
    window.clearInterval(polling.current);
    let inFlight = false;
    const timerId = window.setInterval(() => {
      if (Date.now() >= until) { window.clearInterval(timerId); return; }
      if (inFlight) return;
      inFlight = true;
      void refreshStatus(id).then((done) => { if (done) window.clearInterval(timerId); }).finally(() => { inFlight = false; });
    }, 3000);
    polling.current = timerId;
  };
  const stopWaiting = () => {
    upload.current?.abort();
    upload.current = null;
    setError("Stopped waiting. You can retry this note.");
    go("review");
  };
  const send = async () => {
    const saved = drafts.get(draftKey);
    if (!saved || phaseRef.current !== "review") return;
    const note = saved.submitted ? saved : { ...saved, submitted: true, savedAt: Date.now() };
    drafts.set(draftKey, note);
    const attempt = new AbortController();
    upload.current = attempt;
    go("uploading"); setError(""); setSubmitted(true); setBackup("saving");
    try {
      const backedUp = await recovery.save(note);
      if (upload.current !== attempt) return;
      setBackup(backedUp ? "saved" : "unavailable");
      if (feedbackScope(currentUserId()) !== draftKey) throw new Error("Sign back in to retry this note.");
      const id = await uploadVoiceNote(note, attempt, api);
      if (upload.current !== attempt) return;
      const report = { scope: draftKey, id, text: "Audio saved. Transcribing…", savedAt: Date.now() };
      sentReports.set(draftKey, report);
      while (sentReports.size > 20) sentReports.delete(sentReports.keys().next().value!);
      setLastReport(report);
      recovery.remove(note.draft.id);
      drafts.delete(draftKey); setDraft(null); restorePlayback(); setTranscript(report.text); setExpanded(true); go("sent"); poll(id);
    } catch (err) {
      if (upload.current !== attempt) return;
      setError(err instanceof Error ? err.message : "Could not send the voice note. Please try again.");
      go("review");
    } finally {
      if (upload.current === attempt) upload.current = null;
    }
  };

  if (!enabled || recovering) return null;
  const busy = phase === "starting" || phase === "recording";
  const waiting = phase === "preparing" || phase === "uploading";
  const panel = !!pendingId || phase === "uploading" || phase === "review" || phase === "error" || (expanded && (busy || phase === "sent"));
  return createPortal(
    <div data-feedback-ignore className={`feedback-floating feedback-${position.side}`} style={{ [position.side]: "max(12px, env(safe-area-inset-" + position.side + "))", bottom: `min(calc(${position.bottom}px + env(safe-area-inset-bottom)), calc(100dvh - 58px))` }}>
      {panel && <div className={`feedback-popover ${position.bottom > innerHeight / 2 ? "feedback-popover-below" : ""}`}>
        {busy && <><strong>Recording {duration(elapsed)}</strong><p>Tap stop or release to review. The note can include a redacted screenshot and recent controls. Recording stops at 3 minutes.</p></>}
        {pendingId && <>
          <p role="alert">Could not open your saved voice note. Try recovery again or discard it to record a new note.</p>
          <div className="feedback-actions">
            <button type="button" onClick={() => { recovery.remove(pendingId); setPendingId(""); }}>Discard local draft</button>
            <button type="button" className="feedback-primary" onClick={() => {
              setRecovering(true); setRecoveryAttempt((value) => value + 1);
            }}>Retry recovery</button>
          </div>
        </>}
        {phase === "uploading" && <>
          <p role="status">{backup === "saving" ? "Saving draft…" : "Sending…"}</p>
          {backup === "unavailable" && <p>Reload recovery is unavailable. Keep this tab open.</p>}
          <button type="button" onClick={stopWaiting}>Stop waiting</button>
        </>}
        {phase === "review" && draft && <>
          <strong>Review voice note · {duration(draft.duration)}</strong>
          <FeedbackAudioPreview blob={draft.audio} label="Review voice note" beforePlay={pausePlayback} audiobookPlaying={player.playing} />
          {!submitted && <p>Your audiobook is paused while you record and review. It resumes afterward if you leave its controls untouched. Nothing is sent until you choose Send.</p>}
          <div className="feedback-categories" role="group" aria-label="Feedback category">{categories.map((c) => <button key={c.id} type="button" disabled={submitted} aria-pressed={category === c.id} onClick={() => { setCategory(c.id); const saved = drafts.get(draftKey); if (saved && !saved.submitted) drafts.set(draftKey, { ...saved, category: c.id }); }}>{c.label}</button>)}</div>
          {draft.screenshot && <label className="feedback-include"><input type="checkbox" disabled={submitted} checked={includeScreenshot} onChange={(event) => { const include = event.target.checked; setIncludeScreenshot(include); const saved = drafts.get(draftKey); if (saved && !saved.submitted) drafts.set(draftKey, { ...saved, includeScreenshot: include }); }} /> Include a redacted screenshot (no text or images)</label>}
          {!draft.screenshot && <p>No screenshot is attached.</p>}
          {draft.screenshot && includeScreenshot && <ScreenshotPreview blob={draft.screenshot} />}
          <p>Recent control taps and the page type are included. Text, book content and input values are excluded.</p>
          {submitted && <p>This note may already have been sent. Retry uses the same category and attachments. Discard removes the local draft; it does not delete a note already saved.</p>}
          {submitted && <p>{backup === "saved" ? "Saved in this tab for up to one hour from the first send attempt." : "Reload recovery is unconfirmed. Keep this tab open."}</p>}
          {error && <p role="alert" className="feedback-error">{error}</p>}
          <div className="feedback-actions"><button type="button" onClick={() => reset()}>Discard</button><button type="button" onClick={() => { reset(true); begin(); }}>Re-record</button><button type="button" className="feedback-primary" onClick={() => void send()}>{submitted ? "Retry" : "Send"}</button></div>
        </>}
        {phase === "error" && <><p role="alert" className="feedback-error">{error}</p><button type="button" onClick={() => reset()}>Dismiss</button></>}
        {phase === "sent" && <><p role="status">{transcript || "Audio saved."}</p>{lastReport?.scope === draftKey && <button type="button" onClick={() => void refreshStatus(lastReport.id)}>Refresh status</button>}</>}
      </div>}
      {(busy || phase === "sent") && <><button type="button" className="feedback-mini" onClick={() => reset()} aria-label={busy ? "Discard voice note" : "Close voice feedback"}><X size={16} /></button><button type="button" className="feedback-status" onClick={() => setExpanded((value) => !value)} aria-expanded={panel}>{busy ? duration(elapsed) : "Saved"} <ChevronDown size={15} /></button></>}
      {!pendingId && phase === "idle" && lastReport?.scope === draftKey && <button type="button" className="feedback-status" onClick={() => { setTranscript(lastReport.text); setExpanded(true); go("sent"); void refreshStatus(lastReport.id); }}>Last voice note</button>}
      {phase === "preparing" && <span className="feedback-status" role="status">Preparing…</span>}
      <button type="button" className={`feedback-mic ${busy ? "recording" : ""}`} disabled={!!pendingId || waiting || phase === "review"}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
        onContextMenu={(event) => event.preventDefault()}
        onClick={(event) => { if (event.detail === 0) { if (phaseRef.current === "recording") stop(); else if (["idle", "sent", "error"].includes(phaseRef.current)) { if (phaseRef.current !== "idle") reset(); begin(); } } }}
        aria-label={busy ? "Stop and review voice feedback" : "Record voice feedback: tap or hold to talk"} title="Voice feedback: tap to record, hold to talk, drag to move">
        {phase === "recording" ? <Square size={17} fill="currentColor" /> : waiting || phase === "starting" ? <LoaderCircle size={20} /> : phase === "sent" ? <Check size={20} /> : <Mic size={20} />}
      </button>
    </div>, portalHost,
  );
}
