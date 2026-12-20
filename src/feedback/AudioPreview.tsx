import { useEffect, useRef, useState } from "react";

/** Defer the audible preview until the current audiobook has actually paused. */
export function FeedbackAudioPreview({ blob, beforePlay, onStop, label, audiobookPlaying }: {
  blob: Blob; beforePlay: () => Promise<void>; onStop?: () => void; label: string; audiobookPlaying: boolean;
}) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const allowed = useRef(false);
  const ignorePause = useRef(false);
  const sequence = useRef(0);
  const audioRef = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const value = URL.createObjectURL(blob);
    setUrl(value);
    return () => { sequence.current++; URL.revokeObjectURL(value); };
  }, [blob]);
  useEffect(() => { if (audiobookPlaying) { sequence.current++; audioRef.current?.pause(); } }, [audiobookPlaying]);
  return url ? <><audio ref={audioRef} controls preload="metadata" src={url} onPlay={(event) => {
    if (allowed.current) { allowed.current = false; return; }
    const audio = event.currentTarget;
    ignorePause.current = true;
    audio.pause();
    const current = ++sequence.current;
    void beforePlay().then(async () => {
      if (sequence.current !== current || !audio.isConnected) { onStop?.(); return; }
      allowed.current = true;
      await audio.play();
    }).catch((err) => { allowed.current = false; onStop?.(); if (sequence.current === current) setError((err as Error).message || "Could not play the preview."); });
  }} onPause={() => { if (ignorePause.current) ignorePause.current = false; else onStop?.(); }} onEnded={onStop} aria-label={label} />
    {error && <p role="alert" className="feedback-error">{error}</p>}</> : null;
}
