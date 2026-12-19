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
  /** Optional Android bridge fields; older native shells do not provide them. */
  loadId?: string;
  positionSource?: "service" | "controller";
  seekConfirmed?: boolean;
  seekGeneration?: number;
  seekId?: string;
  seekOrigin?: "external";
  seekRejected?: boolean;
  sleepId?: string;
};

export interface SonderAudioPluginInterface {
  load(options: {
    url: string;
    trackId?: string;
    checkpoint?: AudioBackendSource["checkpoint"];
    loadId?: string;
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
  seek(options: { position: number; seekId?: string; seekGeneration?: number }): Promise<SonderAudioStatus>;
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
let nextSeekId = 0;
let nextSleepId = 0;
const MASKED_SEEK_TIMEOUT_MS = 20_000;
const loadSession = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let nextLoadId = 0;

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
  private readonly externalSeekListeners = new Set<() => void>();
  private readonly pluginHandles: Promise<PluginListenerHandle>[] = [];
  private destroyed = false;

  private _src = "";
  private loadId: string | null = null;
  private _currentTime = 0;
  private _duration = Number.NaN;
  private _paused = true;
  private _ended = false;
  private _seeking = false;
  private _readyState = 0;
  private _playbackRate = 1;
  private _bufferedEnd = 0;
  private pendingSeekTarget: number | null = null;
  private activeSeek: { target: number; id: string | null } | null = null;
  private queuedSeek: number | null = null;
  private previousSeekLanding: number | null = null;
  private seekCheck: ReturnType<typeof setTimeout> | null = null;
  private seekTimeout: ReturnType<typeof setTimeout> | null = null;
  private supportsPositionSource = false;
  private seekGeneration: number | null = null;
  private lastExternalGeneration: number | null = null;
  private lastMetadata: AudioBackendMetadata | null = null;
  private sleepId: string | null = null;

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
          if (!this.isCurrentStatus(status)) return;
          if (event === "sleepended" && status.sleepId !== undefined && status.sleepId !== this.sleepId) return;
          if (event === "seeked") {
            this.finishSeek(status);
            return;
          }
          this.applyStatus(status);
          this.emit(event);
        }),
      );
    }
  }

  private clearSeekCheck(): void {
    if (this.seekCheck !== null) clearTimeout(this.seekCheck);
    if (this.seekTimeout !== null) clearTimeout(this.seekTimeout);
    this.seekCheck = null;
    this.seekTimeout = null;
  }

  // The same URL can be loaded more than once; Android tags each native media item separately.
  private isCurrentStatus(status: SonderAudioStatus | null | undefined): boolean {
    if (this.loadId !== null && status?.loadId !== undefined && status.loadId !== this.loadId) return false;
    return !status?.src || !this._src || status.src === this._src;
  }

  private finishSeek(status: SonderAudioStatus, confirmed = false): void {
    if (!this.isCurrentStatus(status)) return;
    const active = this.activeSeek;
    if (typeof status.seekGeneration === "number" && this.seekGeneration !== null &&
        status.seekGeneration < this.seekGeneration) return;
    if (status.seekOrigin === "external" && status.seekGeneration !== undefined &&
        status.seekGeneration === this.lastExternalGeneration) return;
    if (status.seekOrigin === "external" || status.seekRejected ||
        (typeof status.seekGeneration === "number" && this.seekGeneration !== null &&
         status.seekGeneration > this.seekGeneration)) {
      this.finishExternalSeek(status);
      return;
    }
    // Tagged completions belong to exactly one native command, even if an old callback arrives late.
    if (status.seekId !== undefined && (!active || status.seekId !== active.id)) return;
    const position = typeof status.currentTime === "number" && Number.isFinite(status.currentTime)
      ? status.currentTime : null;
    // Media3 can emit a second completion for a no-op seek. It belongs to the previous
    // command, not to the queued seek that was just sent in response to the first one.
    if (!confirmed && status.seekId === undefined && active && this.previousSeekLanding !== null && position !== null &&
        Math.abs(position - this.previousSeekLanding) <= 0.5 && Math.abs(position - active.target) > 0.5) return;

    this.clearSeekCheck();
    if (active && this.queuedSeek !== null) {
      const next = this.queuedSeek;
      this.queuedSeek = null;
      this.activeSeek = null;
      this.applyStatus(status);
      if (position === null || Math.abs(position - next) > 0.5) {
        this.previousSeekLanding = position ?? active.target;
        this.startSeek(next);
        return;
      }
    }
    this.activeSeek = null;
    this.previousSeekLanding = null;
    this.pendingSeekTarget = null;
    this._seeking = false;
    this.applyStatus(status);
    this.emit("seeked");
  }

  private finishExternalSeek(status: SonderAudioStatus): void {
    this.clearSeekCheck();
    this.activeSeek = null;
    this.queuedSeek = null;
    this.previousSeekLanding = null;
    this.pendingSeekTarget = null;
    this._seeking = false;
    if (typeof status.seekGeneration === "number") {
      this.seekGeneration = status.seekGeneration;
      this.lastExternalGeneration = status.seekGeneration;
    }
    this.applyStatus(status);
    if (!this.destroyed) for (const handler of [...this.externalSeekListeners]) handler();
    this.emit("seeked");
  }

  private startSeek(target: number): void {
    const generation = this.seekGeneration;
    const request = { target, id: generation === null ? null : String(++nextSeekId) };
    const startedAt = Date.now();
    this.activeSeek = request;
    let timedOut = false;
    let timeoutArmed = false;
    const armTimeout = () => {
      if (timeoutArmed) return;
      timeoutArmed = true;
      this.seekTimeout = setTimeout(() => {
        this.seekTimeout = null;
        if (this.activeSeek !== request) return;
        timedOut = true;
        if (this.seekCheck !== null) clearTimeout(this.seekCheck);
        this.seekCheck = null;
        // Keep the optimistic place held; treating an unknown place as a landing could save it.
        this.emit("error");
      }, Math.max(0, startedAt + MASKED_SEEK_TIMEOUT_MS - Date.now()));
    };
    if (request.id === null && this.loadId !== null && this.supportsPositionSource) armTimeout();
    void this.plugin.seek({ position: target, ...(request.id === null ? {} : {
      seekId: request.id, seekGeneration: generation!,
    }) }).then((status) => {
      if (this.activeSeek !== request || timedOut) return;
      if (this.isCurrentStatus(status) && (status.seekRejected || (typeof status.seekGeneration === "number" && generation !== null &&
          status.seekGeneration > generation))) {
        this.finishExternalSeek(status);
        return;
      }
      this.applyStatus(status);
      if (this.activeSeek !== request || timedOut) return;
      // A new Android bridge can report an old service item while MediaController masks a
      // seek on the new item. Only its matching service position can confirm that seek.
      const masked = request.id === null && this.loadId !== null && status.positionSource === "service";
      const baseline = status.seekGeneration;
      if (masked) armTimeout();
      const reachedTarget = (current: SonderAudioStatus) => {
        if (!this.isCurrentStatus(current) || current.loadId !== this.loadId ||
            current.positionSource !== "service" || !Number.isFinite(current.currentTime) ||
            typeof baseline !== "number" || !Number.isFinite(baseline) ||
            current.seekGeneration !== baseline) return false;
        if (current.seekConfirmed === true && current.seeking === false) return true;
        const end = typeof current.duration === "number" && current.duration > 0 ? current.duration : target;
        return Math.abs(current.currentTime! - Math.min(target, end)) <= 0.5;
      };
      // A clamped final seek can land exactly where the previous seek did, so its completion
      // looks like a duplicate on older shells. Keep checking if the first status is still seeking.
      let checks = 0;
      const check = () => {
        if (timedOut) return;
        const delay = Math.min(500 * 2 ** Math.max(0, Math.min(checks++ - 1, 4)), 5000);
        this.seekCheck = setTimeout(() => {
          this.seekCheck = null;
          void this.plugin.getStatus().then((current) => {
            if (this.activeSeek !== request || timedOut) return;
            if (masked && reachedTarget(current)) this.finishSeek({ ...current, seeking: false }, true);
            else if (!masked && this.isCurrentStatus(current) && current.seeking === false) this.finishSeek(current, true);
            else check();
          }).catch(() => { if (this.activeSeek === request) check(); });
        }, delay);
      };
      check();
    }).catch((error) => {
      if (this.activeSeek !== request || timedOut) return;
      console.warn("NativeAudioBackend.seek failed", error);
      this.clearSeekCheck();
      this.activeSeek = null;
      if (this.queuedSeek !== null) {
        const next = this.queuedSeek;
        this.queuedSeek = null;
        this.previousSeekLanding = null;
        this.startSeek(next);
      } else {
        this.pendingSeekTarget = null;
        this.previousSeekLanding = null;
        this._seeking = false;
      }
    });
  }

  private applyStatus(status: SonderAudioStatus | null | undefined): void {
    if (status?.positionSource === "service" || status?.positionSource === "controller") this.supportsPositionSource = true;
    if (!status || !this.isCurrentStatus(status)) return;
    if (typeof status.seekGeneration === "number" && Number.isFinite(status.seekGeneration)) {
      if (this.seekGeneration !== null && status.seekGeneration < this.seekGeneration) return;
      if (this.seekGeneration !== null && status.seekGeneration > this.seekGeneration) {
        this.finishExternalSeek(status);
        return;
      }
      this.seekGeneration = status.seekGeneration;
    }
    if (typeof status.src === "string" && status.src) this._src = status.src;
    if (typeof status.currentTime === "number" && Number.isFinite(status.currentTime)) {
      if (this.pendingSeekTarget !== null) {
        if (Math.abs(status.currentTime - this.pendingSeekTarget) <= 0.5) {
          this._currentTime = status.currentTime;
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
    this.clearSeekCheck();
    const loadId = `${loadSession}-${++nextLoadId}`;
    this.loadId = loadId;
    this._src = source.url;
    this._currentTime = 0;
    this._duration = Number.NaN;
    this._paused = true;
    this._ended = false;
    this._seeking = false;
    this.pendingSeekTarget = null;
    this.activeSeek = null;
    this.queuedSeek = null;
    this.previousSeekLanding = null;
    // An external seek on the previous track may have advanced native's generation before this load arrived.
    // The first status for the new source establishes its baseline instead of becoming a seek on this track.
    this.seekGeneration = null;
    this.lastExternalGeneration = null;
    this._readyState = 0;
    this._bufferedEnd = 0;
    void this.plugin
      .load({
        url: source.url,
        ...(source.trackId ? { trackId: source.trackId } : {}),
        ...(source.position !== undefined ? { position: source.position } : {}),
        ...(source.checkpoint ? { checkpoint: source.checkpoint } : {}),
        loadId,
        ...(source.headers ? { headers: source.headers } : {}),
        ...(source.mimeType ? { mimeType: source.mimeType } : {}),
        ...(this.lastMetadata?.title ? { title: this.lastMetadata.title } : {}),
        ...(this.lastMetadata?.artist ? { artist: this.lastMetadata.artist } : {}),
        ...(this.lastMetadata?.album ? { album: this.lastMetadata.album } : {}),
        ...(this.lastMetadata?.artwork ? { artworkUrl: this.lastMetadata.artwork } : {}),
      })
      .then((status) => { if (this.loadId === loadId) this.applyStatus(status); })
      .catch((error) => {
        if (this.loadId !== loadId) return;
        console.warn("NativeAudioBackend.load failed", error);
        this.emit("error");
      });
  }

  async play(): Promise<void> {
    const loadId = this.loadId;
    this._paused = false;
    this._ended = false;
    const status = await this.plugin.play();
    if (this.loadId === loadId) this.applyStatus(status);
  }

  pause(): void {
    const loadId = this.loadId;
    this._paused = true;
    void this.plugin
      .pause()
      .then((status) => { if (this.loadId === loadId) this.applyStatus(status); })
      .catch((error) => {
        console.warn("NativeAudioBackend.pause failed", error);
      });
  }

  seek(seconds: number): void {
    const clamped = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    this._currentTime = clamped;
    this._seeking = true;
    this.pendingSeekTarget = clamped;
    if (this.activeSeek) this.queuedSeek = clamped;
    else this.startSeek(clamped);
  }

  setPlaybackRate(rate: number): void {
    const loadId = this.loadId;
    const clamped = Math.max(0.5, Math.min(3.0, rate));
    this._playbackRate = clamped;
    void this.plugin
      .setPlaybackRate({ rate: clamped })
      .then((status) => { if (this.loadId === loadId) this.applyStatus(status); })
      .catch((error) => {
        console.warn("NativeAudioBackend.setPlaybackRate failed", error);
      });
  }

  setNativeSleep(timer: NativeSleepTimer): void {
    this.sleepId = timer ? String(++nextSleepId) : null;
    void this.plugin.setSleep(timer ? { ...timer, sleepId: this.sleepId! } : { kind: "off" }).catch((error) => {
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

  onExternalSeek(handler: () => void): () => void {
    this.externalSeekListeners.add(handler);
    return () => { this.externalSeekListeners.delete(handler); };
  }

  destroy(): void {
    this.destroyed = true;
    this.clearSeekCheck();
    this.activeSeek = null;
    this.queuedSeek = null;
    this.listeners.clear();
    this.externalSeekListeners.clear();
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
