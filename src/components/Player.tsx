import { useEffect, useRef } from "react";
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  ListMusic,
  Maximize2,
  ChevronDown,
  Loader2,
  Check,
  Download,
  Layers,
} from "lucide-react";
import { usePlayer } from "../player";
import { PlaybackSource } from "./PlaybackSource";
import { PlaybackTimeline } from "./PlaybackTimeline";
import { currentChapter } from "../chapters";
import { warmPlaybackReading } from "../reading";
import { useOpenNowPlaying } from "../pages/now-playing";
import { chosenEbook } from "../ebook-choice";
import { useDeviceEbookChoice } from "../ebook-device-copy";
import type { Book, LibraryWork } from "../types";
import { useBookCover } from "../cover-choice";
import { useStoredWorkCover } from "../library-works-store";
import { Cover } from "../parts/Cover";
// The mini player (S13 draws its look). It opens Now playing (#593) on its face rule: `#listen/<workId>` or
// `#read/<workId>`, an entry of its own that Back closes.
export function PlayerDock({
  works,
  fallback,
  isDownloaded,
  hasPartialDownload,
  downloadJobs,
  onDownload,
  onPauseDownload,
  onBookDetails,
  onManageSources,
}: {
  works: ReadonlyMap<string, LibraryWork>;
  fallback: Book | undefined;
  isDownloaded: (book: Book) => boolean;
  hasPartialDownload: (book: Book) => boolean;
  downloadJobs: Record<
    string,
    { progress: number; chapter: number; total: number }
  >;
  onDownload: (book: Book) => void;
  onPauseDownload: (book: Book) => void;
  onBookDetails: (book: Book) => void;
  onManageSources: (book: Book) => void;
}) {
  const p = usePlayer();
  const b = p.book || fallback;
  const openNowPlaying = useOpenNowPlaying(b?.workId);
  // The one cover choice (#763): the edition's own, else the work's, else the generated cover.
  const cover = useBookCover(b, useStoredWorkCover(b?.workId));
  const deviceChoice = useDeviceEbookChoice(b?.workId ?? "");
  const work = b && works.get(b.workId);
  const edition = work ? chosenEbook(work, deviceChoice)?.id ?? null : undefined;
  const position = useRef(p.position);
  position.current = p.position;
  const playingTrack = p.playing ? p.track?.id : undefined;
  useEffect(() => {
    if (!b?.workId || edition === null) return;
    return warmPlaybackReading({
      workId: b.workId, recordingId: b.recordingId, selected: edition,
      choice: deviceChoice, trackId: playingTrack, position: () => position.current,
    });
  }, [b?.workId, b?.recordingId, edition, deviceChoice, playingTrack]);
  if (!b) return null;
  const downloadJob = downloadJobs[b.recordingId];
  const saved = isDownloaded(b);
  const partial = hasPartialDownload(b);
  const toggle = () => (p.book ? p.toggle() : void p.play(b));
  return (
    <>
      <div className="player-dock">
        <div className="dock-info">
          <button
            className="dock-cover-button"
            aria-label={`Open title page for ${b.title}`}
            onClick={() => onBookDetails(b)}
          >
            <Cover className="dock-cover" src={cover} title={b.title} author={b.author} workId={b.workId} compact />
          </button>
          <button
            className="dock-book"
            onClick={openNowPlaying}
          >
            <span>
              <strong>{b.title}</strong>
              <small>
                {p.track
                  ? (
                      currentChapter(p.book || b, p.track.id, p.position)
                        ?.title || p.track.title
                    ).replace(/^\d+[. -]*/, "")
                  : b.author}
              </small>
              {p.book && <PlaybackSource compact />}
            </span>
            <ChevronDown className="mobile-player-chevron" size={18} />
          </button>
        </div>
        <div className="dock-center">
          <div className="transport">
            <button
              className="seek-button"
              onClick={() => p.skip(-30)}
              aria-label="Rewind 30 seconds"
              disabled={!p.book}
            >
              <RotateCcw size={23} />
              <span>30</span>
            </button>
            <button
              className="play-button"
              aria-label={p.playing ? "Pause" : "Play"}
              onClick={toggle}
            >
              {p.loading ? (
                <Loader2 size={22} className="spin" />
              ) : p.playing ? (
                <Pause size={20} fill="currentColor" />
              ) : (
                <Play size={20} fill="currentColor" />
              )}
            </button>
            <button
              className="seek-button"
              onClick={() => p.skip(30)}
              aria-label="Forward 30 seconds"
              disabled={!p.book}
            >
              <RotateCw size={23} />
              <span>30</span>
            </button>
          </div>
          <PlaybackTimeline book={b} compact />
        </div>
        <div className="dock-actions">
          <button
            className="icon-button"
            aria-label="Audiobook"
            title="Audiobook"
            onClick={() => onManageSources(p.book || b)}
          >
            <Layers size={19} />
          </button>
          <button
            className="icon-button"
            aria-label={
              saved
                ? "Saved on this device"
                : downloadJob
                  ? "Pause device download"
                  : partial
                    ? "Resume download on this device"
                    : "Save on this device"
            }
            disabled={saved || !b.tracks.length}
            onClick={() => (downloadJob ? onPauseDownload(b) : onDownload(b))}
          >
            {saved ? (
              <Check size={19} />
            ) : downloadJob ? (
              <Pause size={19} />
            ) : (
              <Download size={19} />
            )}
          </button>
          <button
            className="icon-button"
            aria-label="Chapters and now playing"
            onClick={openNowPlaying}
          >
            <ListMusic size={20} />
          </button>
          <button
            className="icon-button expand-player"
            aria-label="Expand player"
            onClick={openNowPlaying}
          >
            <Maximize2 size={17} />
          </button>
        </div>
      </div>
      {p.error && (
        <div className="player-error" role="alert">
          {p.error}
        </div>
      )}
    </>
  );
}
export { PlaybackSource } from "./PlaybackSource";
