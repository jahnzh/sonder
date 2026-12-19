// Native Capacitor AudioBackend backed by Android Media3 ExoPlayer + MediaSessionService (ADR 0028).
// Dynamically imported by `src/native-shell.ts` only when running on Android.
import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import type {
  AudioBackend,
  AudioBackendActionHandlers,
  AudioBackendEvent,
  AudioBackendMetadata,
  AudioBackendPositionState,
  AudioBackendSource,
  NativeSleepTimer,
  NativePlaybackCheckpoint,
} from "./audio-backend";

export type SonderAudioStatus = {
  currentTime?: number;
  duration?: number;
  paused?: boolean;
  ended?: boolean;
  seeking?: boolean;
  readyState?: number;
  playbackRate?: number;
  bufferedEnd?: number;
  src?: string;
};

export interface SonderAudioPluginInterface {
  load(options: {
    url: string;
    trackId?: string;
    checkpoint?: AudioBackendSource["checkpoint"];
    headers?: Record<string, string>;
    mimeType?: string;
    title?: string;
    artist?: string;
    album?: string;
    artworkUrl?: string;
    position?: number;
  }): Promise<SonderAudioStatus>;
  play(): Promise<SonderAudioStatus>;
  pause(): Promise<SonderAudioStatus>;
  seek(options: { position: number }): Promise<SonderAudioStatus>;
  setPlaybackRate(options: { rate: number }): Promise<SonderAudioStatus>;
  setSleep(options: Exclude<NativeSleepTimer, null> | { kind: "off" }): Promise<void>;
  getCheckpoint(): Promise<{ checkpoint?: NativePlaybackCheckpoint }>;
  clearCheckpoint(options: NativePlaybackCheckpoint): Promise<void>;
  noteProgress(options: { updatedAt: number }): Promise<void>;
  setMetadata(options: {
    title?: string;
    artist?: string;
    album?: string;
    artworkUrl?: string;
  }): Promise<void>;
  getStatus(): Promise<SonderAudioStatus>;
  addListener(
    eventName: string,
    listenerFunc: (status: SonderAudioStatus) => void,
  ): Promise<PluginListenerHandle>;
}

const DEFAULT_PLUGIN = registerPlugin<SonderAudioPluginInterface>("SonderAudio");

const PLUGIN_EVENTS: AudioBackendEvent[] = [
  "timeupdate",
  "ratechange",
  "loadedmetadata",
  "playing",
  "pause",
  "ended",
  "error",
  "waiting",
  "stalled",
  "seeked",
  "progress",
  "canplay",
  "sleepended",
];

export class NativeAudioBackend implements AudioBackend {
  private readonly plugin: SonderAudioPluginInterface;
  private readonly listeners = new Map<AudioBackendEvent, Set<() => void>>();
  private readonly pluginHandles: Promise<PluginListenerHandle>[] = [];
  private destroyed = false;

  private _src = "";
  private _currentTime = 0;
  private _duration = Number.NaN;
  private _paused = true;
  private _ended = false;
  private _seeking = false;
  private _readyState = 0;
  private _playbackRate = 1;
  private _bufferedEnd = 0;
  private pendingSeekTarget: number | null = null;
  private lastMetadata: AudioBackendMetadata | null = null;

  constructor(plugin: SonderAudioPluginInterface = DEFAULT_PLUGIN) {
    this.plugin = plugin;
    this.attachPluginListeners();
  }

  private attachPluginListeners(): void {
    this.pluginHandles.push(
      this.plugin.addListener("state", (status) => {
        this.applyStatus(status);
      }),
    );
    for (const event of PLUGIN_EVENTS) {
      this.pluginHandles.push(
        this.plugin.addListener(event, (status) => {
          if (event === "seeked") {
            this.pendingSeekTarget = null;
            this._seeking = false;
          }
          this.applyStatus(status);
          this.emit(event);
        }),
      );
    }
  }

  private applyStatus(status: SonderAudioStatus | null | undefined): void {
    if (!status) return;
    if (typeof status.src === "string" && status.src) this._src = status.src;
    if (typeof status.currentTime === "number" && Number.isFinite(status.currentTime)) {
      if (this.pendingSeekTarget !== null) {
        if (Math.abs(status.currentTime - this.pendingSeekTarget) <= 0.5) {
          this._currentTime = status.currentTime;
          this.pendingSeekTarget = null;
          this._seeking = false;
        }
      } else {
        this._currentTime = status.currentTime;
      }
    }
    if (typeof status.duration === "number" && Number.isFinite(status.duration) && status.duration > 0) {
      this._duration = status.duration;
    }
    if (typeof status.paused === "boolean") this._paused = status.paused;
    if (typeof status.ended === "boolean") this._ended = status.ended;
    if (typeof status.seeking === "boolean" && this.pendingSeekTarget === null) {
      this._seeking = status.seeking;
    }
    if (typeof status.readyState === "number") this._readyState = status.readyState;
    if (typeof status.playbackRate === "number" && status.playbackRate > 0) {
      this._playbackRate = status.playbackRate;
    }
    if (typeof status.bufferedEnd === "number" && Number.isFinite(status.bufferedEnd)) {
      this._bufferedEnd = status.bufferedEnd;
    }
  }

  private emit(event: AudioBackendEvent): void {
    if (this.destroyed) return;
    const set = this.listeners.get(event);
    if (!set) return;
    for (const handler of [...set]) handler();
  }

  get src(): string {
    return this._src;
  }

  get currentTime(): number {
    return this._currentTime;
  }

  get duration(): number {
    return this._duration;
  }

  get paused(): boolean {
    return this._paused;
  }

  get ended(): boolean {
    return this._ended;
  }

  get seeking(): boolean {
    return this._seeking;
  }

  get readyState(): number {
    return this._readyState;
  }

  get playbackRate(): number {
    return this._playbackRate;
  }

  load(source: AudioBackendSource): void {
    this._src = source.url;
    this._currentTime = 0;
    this._duration = Number.NaN;
    this._paused = true;
    this._ended = false;
    this._seeking = false;
    this.pendingSeekTarget = null;
    this._readyState = 0;
    this._bufferedEnd = 0;
    void this.plugin
      .load({
        url: source.url,
        ...(source.trackId ? { trackId: source.trackId } : {}),
        ...(source.position !== undefined ? { position: source.position } : {}),
        ...(source.checkpoint ? { checkpoint: source.checkpoint } : {}),
        ...(source.headers ? { headers: source.headers } : {}),
        ...(source.mimeType ? { mimeType: source.mimeType } : {}),
        ...(this.lastMetadata?.title ? { title: this.lastMetadata.title } : {}),
        ...(this.lastMetadata?.artist ? { artist: this.lastMetadata.artist } : {}),
        ...(this.lastMetadata?.album ? { album: this.lastMetadata.album } : {}),
        ...(this.lastMetadata?.artwork ? { artworkUrl: this.lastMetadata.artwork } : {}),
      })
      .then((status) => this.applyStatus(status))
      .catch((error) => {
        console.warn("NativeAudioBackend.load failed", error);
        this.emit("error");
      });
  }

  async play(): Promise<void> {
    this._paused = false;
    this._ended = false;
    const status = await this.plugin.play();
    this.applyStatus(status);
  }

  pause(): void {
    this._paused = true;
    void this.plugin
      .pause()
      .then((status) => this.applyStatus(status))
      .catch((error) => {
        console.warn("NativeAudioBackend.pause failed", error);
      });
  }

  seek(seconds: number): void {
    const clamped = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    this._currentTime = clamped;
    this._seeking = true;
    this.pendingSeekTarget = clamped;
    void this.plugin
      .seek({ position: clamped })
      .then((status) => {
        this.applyStatus(status);
      })
      .catch((error) => {
        this.pendingSeekTarget = null;
        this._seeking = false;
        console.warn("NativeAudioBackend.seek failed", error);
      });
  }

  setPlaybackRate(rate: number): void {
    const clamped = Math.max(0.5, Math.min(3.0, rate));
    this._playbackRate = clamped;
    void this.plugin
      .setPlaybackRate({ rate: clamped })
      .then((status) => this.applyStatus(status))
      .catch((error) => {
        console.warn("NativeAudioBackend.setPlaybackRate failed", error);
      });
  }

  setNativeSleep(timer: NativeSleepTimer): void {
    void this.plugin.setSleep(timer ?? { kind: "off" }).catch((error) => {
      console.warn("NativeAudioBackend.setSleep failed", error);
    });
  }

  async getNativeCheckpoint(): Promise<NativePlaybackCheckpoint | null> {
    return (await this.plugin.getCheckpoint()).checkpoint ?? null;
  }

  async clearNativeCheckpoint(checkpoint: NativePlaybackCheckpoint): Promise<void> {
    await this.plugin.clearCheckpoint(checkpoint);
  }

  noteNativeProgress(updatedAt: number): void {
    void this.plugin.noteProgress({ updatedAt }).catch((error) => console.warn("NativeAudioBackend.noteProgress failed", error));
  }

  async refreshNativeStatus(): Promise<void> {
    const wasPaused = this._paused;
    const status = await this.plugin.getStatus();
    this.applyStatus(status);
    if (!wasPaused && this._paused) this.emit("pause");
  }

  setPreload(_preload: "none" | "metadata" | "auto"): void {
    // ExoPlayer prepares explicitly on load().
  }

  isBuffered(seconds: number): boolean {
    return seconds >= 0 && seconds <= this._bufferedEnd;
  }

  setMetadata(metadata: AudioBackendMetadata): void {
    this.lastMetadata = metadata;
    void this.plugin
      .setMetadata({
        title: metadata.title,
        artist: metadata.artist,
        album: metadata.album,
        artworkUrl: metadata.artwork,
      })
      .catch((error) => {
        console.warn("NativeAudioBackend.setMetadata failed", error);
      });
  }

  setChapterTitle(album: string): void {
    if (this.lastMetadata?.album === album) return;
    this.lastMetadata = {
      title: this.lastMetadata?.title ?? "",
      artist: this.lastMetadata?.artist ?? "",
      album,
      artwork: this.lastMetadata?.artwork,
    };
    void this.plugin.setMetadata({ album }).catch((error) => {
      console.warn("NativeAudioBackend.setChapterTitle failed", error);
    });
  }

  setPlaybackState(_state: "playing" | "paused" | "none"): void {
    // Managed natively by Media3 MediaSession.
  }

  setPositionState(_state: AudioBackendPositionState): void {
    // Managed natively by Media3 MediaSession.
  }

  setActionHandlers(_handlers: AudioBackendActionHandlers): void {
    // Lock-screen and Bluetooth actions are handled natively by Media3 MediaSessionService.
  }

  on(event: AudioBackendEvent, handler: () => void): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  destroy(): void {
    this.destroyed = true;
    this.listeners.clear();
    void this.plugin.pause().catch((error) => {
      console.warn("NativeAudioBackend.destroy pause failed", error);
    });
    for (const handlePromise of this.pluginHandles.splice(0)) {
      void handlePromise
        .then((handle) => handle.remove())
        .catch((error) => {
          console.warn("NativeAudioBackend.destroy removeListener failed", error);
        });
    }
  }
}
