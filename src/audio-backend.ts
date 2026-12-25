// Platform playback seam for src/player.tsx (ADR 0028).
// Default `WebAudioBackend` wraps HTML5 `new Audio()` + Web Media Session API with zero behavior change on web.
// Capacitor Phase 2 registers a native backend (Android Media3/ExoPlayer, iOS AVPlayer) via `registerAudioBackendFactory`.
import { applySpeed } from "./playback-speed";

export type AudioBackendEvent =
  | "timeupdate"
  | "ratechange"
  | "loadedmetadata"
  /** The length was read anew: a browser can first report one that is too short (src/short-length.ts). */
  | "durationchange"
  | "playing"
  | "pause"
  | "ended"
  | "error"
  | "waiting"
  | "stalled"
  | "seeked"
  | "progress"
  | "canplay"
  | "sleepended";

/** Native timers live with the player so they keep running while the web view is suspended. */
export type NativeSleepTimer =
  | { kind: "clock"; deadline: number; fade?: boolean; fadeSeconds?: number; sleepId?: string }
  | { kind: "chapter"; trackId: string; position: number | null; boundaries?: number[]; duration?: number;
      tailSeconds?: number; continues?: boolean; fade?: boolean; fadeSeconds?: number; sleepId?: string }
  | null;

export type AudioBackendSource = {
  url: string;
  trackId?: string;
  position?: number;
  checkpoint?: { recordingId: string; trackId: string; userId: number; serverOrigin: string; updatedAt: number };
  headers?: Record<string, string>;
  mimeType?: string;
};

export type NativePlaybackCheckpoint = {
  recordingId: string; trackId: string; userId: number; serverOrigin: string;
  position: number; duration: number; updatedAt: number;
};

/** What the Android service kept: its latest place, and places an earlier page opened a book without taking. */
export type NativePlaybackCheckpoints = { checkpoint: NativePlaybackCheckpoint | null; left: NativePlaybackCheckpoint[] };

export type AudioBackendMetadata = {
  title: string;
  artist: string;
  album?: string;
  artwork?: string;
};

export type AudioBackendPositionState = {
  duration?: number;
  playbackRate?: number;
  position?: number;
};

export type AudioBackendActionHandlers = {
  play?: () => void;
  pause?: () => void;
  seekbackward?: () => void;
  seekforward?: () => void;
  previoustrack?: () => void;
  nexttrack?: () => void;
  seekto?: (seekTime: number) => void;
};

export interface AudioBackend {
  readonly supportsNativeQueue?: boolean;
  /** Its optimistic seek position is for display until the seek has landed. */
  readonly requiresSeekConfirmation?: boolean;
  setNativeSleep?(timer: NativeSleepTimer): void;
  getNativeCheckpoints?(): Promise<NativePlaybackCheckpoints>;
  clearNativeCheckpoint?(checkpoint: NativePlaybackCheckpoint): Promise<void>;
  noteNativeProgress?(updatedAt: number): void;
  refreshNativeStatus?(): Promise<void>;
  load(source: AudioBackendSource): void;
  play(): Promise<void>;
  pause(): void;
  /** Pauses native playback and resolves with its confirmed position for a durable update checkpoint. */
  pauseForCheckpoint?(): Promise<void>;
  /** Pause and confirm it before opening the microphone; older/custom backends may omit this. */
  pauseForFeedback?(): Promise<boolean>;
  /** Resume only if no external transport or seek occurred after the feedback pause. */
  resumeAfterFeedback?(): Promise<boolean>;
  seek(seconds: number): void;
  setPlaybackRate(rate: number): void;
  setPreload(preload: "none" | "metadata" | "auto"): void;
  readonly src: string;
  /** Identity of the native item handed to load(), independent of pending source lookups. */
  readonly installedLoadId?: string | null;
  readonly currentTime: number;
  readonly duration: number;
  readonly paused: boolean;
  readonly ended: boolean;
  readonly seeking: boolean;
  readonly readyState: number;
  readonly playbackRate: number;
  isBuffered(seconds: number): boolean;
  setMetadata(metadata: AudioBackendMetadata): void;
  setChapterTitle(album: string): void;
  setPlaybackState(state: "playing" | "paused" | "none"): void;
  setPositionState(state: AudioBackendPositionState): void;
  setActionHandlers(handlers: AudioBackendActionHandlers): void;
  /** A seek from a native controller, reported before the ordinary `seeked` event; `jumpedFrom` is the place a jump left. */
  onExternalSeek?(handler: (jumpedFrom?: number) => void): () => void;
  /** A jump from a native controller that leaves the file, for the player to make. */
  onExternalJump?(handler: (seconds: number) => void): () => void;
  onExternalPlaybackIntent?(handler: () => void): () => void;
  on(event: AudioBackendEvent, handler: () => void): () => void;
  destroy(): void;
}

export class WebAudioBackend implements AudioBackend {
  readonly element: HTMLAudioElement;
  private unsubscribers: (() => void)[] = [];

  constructor(element: HTMLAudioElement = new Audio()) {
    this.element = element;
  }

  get src(): string {
    return this.element.src;
  }

  get currentTime(): number {
    return this.element.currentTime;
  }

  get duration(): number {
    return this.element.duration;
  }

  get paused(): boolean {
    return this.element.paused;
  }

  get ended(): boolean {
    return this.element.ended;
  }

  get seeking(): boolean {
    return this.element.seeking;
  }

  get readyState(): number {
    return this.element.readyState;
  }

  get playbackRate(): number {
    return this.element.playbackRate;
  }

  load(source: AudioBackendSource): void {
    this.element.src = source.url;
    this.element.load();
  }

  play(): Promise<void> {
    return this.element.play();
  }

  pause(): void {
    this.element.pause();
  }

  async pauseForFeedback(): Promise<boolean> {
    this.element.pause();
    return this.element.paused;
  }

  seek(seconds: number): void {
    this.element.currentTime = seconds;
  }

  setPlaybackRate(rate: number): void {
    applySpeed(this.element, rate);
  }

  setPreload(preload: "none" | "metadata" | "auto"): void {
    this.element.preload = preload;
  }

  isBuffered(seconds: number): boolean {
    for (let i = 0; i < this.element.buffered.length; i++) {
      if (this.element.buffered.start(i) <= seconds && seconds <= this.element.buffered.end(i)) {
        return true;
      }
    }
    return false;
  }

  setMetadata(metadata: AudioBackendMetadata): void {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: metadata.title,
      artist: metadata.artist,
      album: metadata.album ?? "",
      artwork: metadata.artwork
        ? [
            {
              src: new URL(metadata.artwork, location.origin).href,
              sizes: "500x680",
              type: "image/svg+xml",
            },
          ]
        : [],
    });
  }

  setChapterTitle(album: string): void {
    if (!("mediaSession" in navigator) || !navigator.mediaSession.metadata) return;
    if (navigator.mediaSession.metadata.album !== album) {
      navigator.mediaSession.metadata.album = album;
    }
  }

  setPlaybackState(state: "playing" | "paused" | "none"): void {
    if ("mediaSession" in navigator) {
      navigator.mediaSession.playbackState = state;
    }
  }

  setPositionState(state: AudioBackendPositionState): void {
    if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState) return;
    try {
      navigator.mediaSession.setPositionState(state);
    } catch {
      // Ignore browsers that reject transient position states.
    }
  }

  setActionHandlers(handlers: AudioBackendActionHandlers): void {
    if (!("mediaSession" in navigator)) return;
    const entries: [MediaSessionAction, MediaSessionActionHandler | null][] = [
      ["play", handlers.play ?? null],
      ["pause", handlers.pause ?? null],
      ["seekbackward", handlers.seekbackward ?? null],
      ["seekforward", handlers.seekforward ?? null],
      ["previoustrack", handlers.previoustrack ?? null],
      ["nexttrack", handlers.nexttrack ?? null],
      [
        "seekto",
        handlers.seekto
          ? (details: MediaSessionActionDetails) => {
              if (details.seekTime !== undefined) handlers.seekto!(details.seekTime);
            }
          : null,
      ],
    ];
    for (const [action, handler] of entries) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        // Ignore unsupported Media Session actions.
      }
    }
  }

  on(event: AudioBackendEvent, handler: () => void): () => void {
    this.element.addEventListener(event, handler);
    const off = () => this.element.removeEventListener(event, handler);
    this.unsubscribers.push(off);
    return off;
  }

  destroy(): void {
    this.element.pause();
    for (const off of this.unsubscribers.splice(0)) off();
  }
}

export type AudioBackendFactory = () => AudioBackend;

let backendFactory: AudioBackendFactory | null = null;

export function registerAudioBackendFactory(factory: AudioBackendFactory | null): void {
  backendFactory = factory;
}

export function createAudioBackend(): AudioBackend {
  return backendFactory ? backendFactory() : new WebAudioBackend();
}
