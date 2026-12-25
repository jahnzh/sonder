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
  NativePlaybackCheckpoint, NativePlaybackCheckpoints,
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
  /** The place left by a 30-second jump from headphones, the lock screen or Bluetooth. */
  jumpedFrom?: number;
  /** With the `jump` event: a jump past the file's start or end, for the app to make. */
  jumpSeconds?: number;
  seekRejected?: boolean;
  seekDeferred?: boolean;
  seekInvalidated?: boolean;
  sleepId?: string;
  /** True only after the Android service player itself accepted a feedback pause. */
  feedbackPauseConfirmed?: boolean;
  feedbackResumeConfirmed?: boolean;
  feedbackIntentGeneration?: number;
};

type FeedbackPlaybackIdentity = { loadId: string; intentGeneration: number; seekGeneration: number };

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
  pause(options?: { invalidateSeek?: boolean; checkpoint?: boolean; loadId?: string }): Promise<SonderAudioStatus>;
  pauseForFeedback?(options: FeedbackPlaybackIdentity): Promise<SonderAudioStatus>;
  resumeAfterFeedback?(options: FeedbackPlaybackIdentity): Promise<SonderAudioStatus>;
  seek(options: { position: number; seekId?: string; seekGeneration?: number; loadId?: string }): Promise<SonderAudioStatus>;
  setPlaybackRate(options: { rate: number }): Promise<SonderAudioStatus>;
  setSleep(options: Exclude<NativeSleepTimer, null> | { kind: "off" }): Promise<void>;
  getCheckpoint(): Promise<{ checkpoint?: NativePlaybackCheckpoint; left?: NativePlaybackCheckpoint[] }>;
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
  readonly requiresSeekConfirmation = true;
  private readonly plugin: SonderAudioPluginInterface;
  private readonly listeners = new Map<AudioBackendEvent, Set<() => void>>();
  private readonly externalSeekListeners = new Set<(jumpedFrom?: number) => void>();
  private readonly externalJumpListeners = new Set<(seconds: number) => void>();
  private readonly externalPlaybackListeners = new Set<() => void>();
  private readonly pluginHandles: Promise<PluginListenerHandle>[] = [];
  private destroyed = false;
  private listensForJumps = false;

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
  private loadRevision = 0;
  private transportRevision = 0;
  private feedbackIntentGeneration: number | null = null;
  private feedbackResumeToken: (FeedbackPlaybackIdentity & { loadRevision: number; transportRevision: number }) | null = null;
  private loadSnapshot: SonderAudioStatus | null | undefined;
  private loadResponse: Promise<SonderAudioStatus | null> | null = null;
  private recoveringSeek = false;
  private recoveryFloor: number | null = null;
  private requireGeneration = false;
  private uncertainPosition = false;
  private seekGeneration: number | null = null;
  private lastExternalGeneration: number | null = null;
  private lastMetadata: AudioBackendMetadata | null = null;
  private sleepId: string | null = null;

  constructor(plugin: SonderAudioPluginInterface = DEFAULT_PLUGIN) {
    this.plugin = plugin;
    this.attachPluginListeners();
  }

  private attachPluginListeners(): void {
    this.pluginHandles.push(this.plugin.addListener("feedbackTransport", (status) => {
      this.observeFeedbackIntent(status);
    }));
    this.pluginHandles.push(
      this.plugin.addListener("state", (status) => {
        this.applyStatus(status);
      }),
    );
    for (const event of PLUGIN_EVENTS) {
      this.pluginHandles.push(
        this.plugin.addListener(event, (status) => {
          // Sleep completion identifies the timer, not a media position. Its native event may
          // contain only sleepId, including while a seek is waiting for recovery.
          if (event === "sleepended") {
            if (status.sleepId !== undefined && status.sleepId !== this.sleepId) return;
            // Newer Android shells include the service's stopped position. A strictly newer
            // generation supersedes pending seeks, while a late sleep event cannot undo a
            // newer external seek or a UI seek issued after this stop was already observed.
            if (status.positionSource === "service" && status.loadId === this.loadId &&
                typeof status.currentTime === "number" && Number.isFinite(status.currentTime) && status.currentTime >= 0 &&
                typeof status.seekGeneration === "number" && Number.isFinite(status.seekGeneration) &&
                (this.seekGeneration === null || status.seekGeneration > this.seekGeneration)) {
              const stopped: SonderAudioStatus = { ...status, seeking: false, paused: true, seekOrigin: "external" };
              if (this.isCurrentStatus(stopped)) this.finishExternalSeek(stopped);
            }
            this.emit(event);
            return;
          }
          if (!this.isCurrentStatus(status)) return;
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

  private observeFeedbackIntent(status: SonderAudioStatus): void {
    const next = status.feedbackIntentGeneration;
    if (typeof next !== "number" || !Number.isSafeInteger(next) || next < 0) return;
    if (this.feedbackIntentGeneration !== null && next > this.feedbackIntentGeneration) {
      this.transportRevision++;
      this.feedbackResumeToken = null;
      if (!this.destroyed) for (const handler of [...this.externalPlaybackListeners]) handler();
    }
    if (this.feedbackIntentGeneration === null || next > this.feedbackIntentGeneration) this.feedbackIntentGeneration = next;
  }

  private clearSeekCheck(): void {
    if (this.seekCheck !== null) clearTimeout(this.seekCheck);
    if (this.seekTimeout !== null) clearTimeout(this.seekTimeout);
    this.seekCheck = null;
    this.seekTimeout = null;
  }

  // The same URL can be loaded more than once; Android tags each native media item separately.
  private isCurrentStatus(status: SonderAudioStatus | null | undefined): boolean {
    if (typeof status?.feedbackIntentGeneration === "number" && this.feedbackIntentGeneration !== null &&
        status.feedbackIntentGeneration < this.feedbackIntentGeneration) return false;
    if (this.requireGeneration && (typeof status?.seekGeneration !== "number" ||
        !Number.isFinite(status.seekGeneration) ||
        (this.recoveryFloor !== null && status.seekGeneration <= this.recoveryFloor))) return false;
    if (this.recoveringSeek && (status?.seekOrigin !== "external" ||
        (this.recoveryFloor !== null && (typeof status.seekGeneration !== "number" ||
         status.seekGeneration <= this.recoveryFloor)))) return false;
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
    this.uncertainPosition = false;
    this.applyStatus(status);
    this.emit("seeked");
  }

  private finishExternalSeek(status: SonderAudioStatus): void {
    if (typeof status.seekGeneration === "number" && this.seekGeneration !== null &&
        status.seekGeneration < this.seekGeneration) return;
    this.clearSeekCheck();
    this.activeSeek = null;
    this.queuedSeek = null;
    this.previousSeekLanding = null;
    this.pendingSeekTarget = null;
    this._seeking = false;
    this.uncertainPosition = false;
    if (typeof status.seekGeneration === "number") {
      this.seekGeneration = status.seekGeneration;
      this.lastExternalGeneration = status.seekGeneration;
    }
    this.applyStatus(status);
    if (!this.destroyed) for (const handler of [...this.externalSeekListeners]) handler(status.jumpedFrom);
    this.emit("seeked");
  }

  private timeoutSeek(baseline: number | null = null): void {
    const loadId = this.loadId;
    this.clearSeekCheck();
    this.activeSeek = null;
    this.queuedSeek = null;
    this.pendingSeekTarget = null;
    this.previousSeekLanding = null;
    this._seeking = false;
    this._paused = true;
    this._currentTime = Number.NaN;
    this.uncertainPosition = true;
    const known = [this.seekGeneration, baseline, this.loadSnapshot?.seekGeneration]
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    this.recoveryFloor = known.length ? Math.max(...known) : null;
    this.seekGeneration = null;
    const revision = ++this.loadRevision;
    this.loadSnapshot = undefined;
    this.recoveringSeek = true;
    this.requireGeneration = true;
    // The native pause invalidates earlier tagged commands before reporting its actual place.
    this.loadResponse = this.plugin.pause({ invalidateSeek: true, ...(loadId ? { loadId } : {}) })
      .then((status) => {
        if (this.loadRevision !== revision || this.loadId !== loadId) return null;
        this.recoveringSeek = false;
        const newerExternal = typeof status.seekGeneration === "number" && this.seekGeneration !== null &&
          status.seekGeneration < this.seekGeneration;
        if (status.seekInvalidated === true && typeof status.seekGeneration === "number" &&
            Number.isFinite(status.seekGeneration) &&
            (this.recoveryFloor === null || status.seekGeneration > this.recoveryFloor)) {
          if (!newerExternal) this.seekGeneration = status.seekGeneration;
          this.recoveryFloor = null;
          this.requireGeneration = false;
        }
        // A later external callback may arrive before this earlier barrier response. Never
        // downgrade the generation or hand the stale position to the player's persistence.
        this.loadSnapshot = newerExternal ? null : status;
        if (newerExternal) return null;
        if (!this.activeSeek && this.isCurrentStatus(status) && status.loadId === loadId &&
            status.positionSource === "service" && typeof status.currentTime === "number" &&
            Number.isFinite(status.currentTime) && status.currentTime > 0) {
          this.finishExternalSeek({ ...status, seeking: false, paused: true });
        }
        return status;
      }).catch(() => {
        if (this.loadRevision === revision) this.recoveringSeek = false;
        return null;
      });
    this.emit("error");
  }

  private startSeek(target: number): void {
    let generation = this.recoveringSeek ? null : this.seekGeneration;
    const request = { target, id: generation === null ? null : String(++nextSeekId) };
    const loadId = this.loadId;
    const revision = this.loadRevision;
    this.activeSeek = request;
    let timedOut = false;
    let waitingForService = false;
    let masked = false;
    let checks = 0;
    const live = () => this.activeSeek === request && this.loadRevision === revision && !timedOut;

    // A cold bridge can hang before it reports capabilities, so bound the first seek as well.
    if (loadId !== null) this.seekTimeout = setTimeout(() => {
      this.seekTimeout = null;
      if (!live()) return;
      timedOut = true;
      this.timeoutSeek(generation);
    }, MASKED_SEEK_TIMEOUT_MS);

    const check = () => {
      if (!live()) return;
      const delay = Math.min(500 * 2 ** Math.max(0, Math.min(checks++ - 1, 4)), 5000);
      this.seekCheck = setTimeout(() => {
        this.seekCheck = null;
        void this.plugin.getStatus().then((current) => {
          if (!live()) return;
          if (!this.isCurrentStatus(current)) { check(); return; }
          if (generation !== null && typeof current.seekGeneration === "number" &&
              current.seekGeneration > generation) {
            // Wait for the external seek's own callback; this status may be older than it.
            check();
            return;
          }
          if (generation !== null && typeof current.seekGeneration === "number" &&
              current.seekGeneration < generation) { check(); return; }
          if (waitingForService) {
            if (current.loadId !== loadId || current.positionSource !== "service" ||
                typeof current.seekGeneration !== "number") { check(); return; }
            generation = current.seekGeneration;
            waitingForService = false;
            send();
            return;
          }
          if (masked) {
            const end = typeof current.duration === "number" && current.duration > 0 ? current.duration : target;
            const reached = current.loadId === loadId && current.positionSource === "service" &&
              typeof current.currentTime === "number" && Number.isFinite(current.currentTime) &&
              current.seekGeneration === generation &&
              ((current.seekConfirmed === true && current.seeking === false) ||
               Math.abs(current.currentTime - Math.min(target, end)) <= 0.5);
            if (reached) { this.finishSeek({ ...current, seeking: false }, true); return; }
          } else if (current.seeking === false) {
            this.finishSeek(current, true);
            return;
          }
          check();
        }).catch(() => { if (live()) check(); });
      }, delay);
    };

    const send = () => {
      if (!live()) return;
      if (generation !== null && request.id === null) request.id = String(++nextSeekId);
      void this.plugin.seek({ position: target, ...(request.id === null ? {} : {
        seekId: request.id, seekGeneration: generation!, ...(loadId ? { loadId } : {}),
      }) }).then((status) => {
        if (!live()) return;
        if (status.seekDeferred) { waitingForService = true; check(); return; }
        if (this.isCurrentStatus(status) && (status.seekRejected ||
            (typeof status.seekGeneration === "number" && generation !== null && status.seekGeneration > generation))) {
          if (status.seekRejected && (!Number.isFinite(status.currentTime) || status.currentTime === 0)) {
            this.timeoutSeek(generation);
          } else this.finishExternalSeek(status);
          return;
        }
        this.applyStatus(status);
        if (!live()) return;
        masked = request.id === null && loadId !== null && status.positionSource === "service";
        if (masked && typeof status.seekGeneration === "number") generation = status.seekGeneration;
        check();
      }).catch((error) => {
        if (!live()) return;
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
    };

    if (generation !== null || loadId === null) send();
    else if (this.loadSnapshot !== undefined) {
      if (typeof this.loadSnapshot?.seekGeneration === "number" && !this.requireGeneration)
        generation = this.loadSnapshot.seekGeneration;
      if (this.requireGeneration || this.loadSnapshot === null) { waitingForService = true; check(); }
      else send();
    } else if (this.loadResponse) {
      void this.loadResponse.then((status) => {
        if (!live()) return;
        if (typeof status?.seekGeneration === "number" && !this.requireGeneration) generation = status.seekGeneration;
        if (this.requireGeneration || status === null) { waitingForService = true; check(); }
        else send();
      });
    } else {
      waitingForService = true;
      check();
    }
  }

  private applyStatus(status: SonderAudioStatus | null | undefined): void {
    if (!status || !this.isCurrentStatus(status)) return;
    this.observeFeedbackIntent(status);
    if (typeof status.seekGeneration === "number" && Number.isFinite(status.seekGeneration)) {
      if (this.seekGeneration !== null && status.seekGeneration < this.seekGeneration) return;
      if (this.seekGeneration !== null && status.seekGeneration > this.seekGeneration) {
        if (this.uncertainPosition && status.seekOrigin !== "external") {
          this.seekGeneration = status.seekGeneration;
          return;
        }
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
      } else if (!this.uncertainPosition || status.currentTime > 0) {
        this._currentTime = status.currentTime;
        this.uncertainPosition = false;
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

  get installedLoadId(): string | null {
    return this.loadId;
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

  /** Jumps past a file's edge come here only once a book is loaded: until then the service has to make them itself. */
  private listenForJumps(): void {
    if (this.listensForJumps) return;
    this.listensForJumps = true;
    this.pluginHandles.push(this.plugin.addListener("jump", (status) => {
      if (typeof status.jumpSeconds !== "number" || !Number.isFinite(status.jumpSeconds)) return;
      // The jump counts from where the player is now, not from the last tick the page saw. While another file loads
      // the status is the old file's and is left out, but the press still counts.
      this.applyStatus(status);
      if (!this.destroyed) for (const handler of [...this.externalJumpListeners]) handler(status.jumpSeconds);
    }));
  }

  load(source: AudioBackendSource): void {
    this.listenForJumps();
    this.clearSeekCheck();
    this.feedbackResumeToken = null;
    const loadId = `${loadSession}-${++nextLoadId}`;
    const revision = ++this.loadRevision;
    this.loadId = loadId;
    this.recoveringSeek = false;
    this.recoveryFloor = null;
    this.requireGeneration = false;
    this.uncertainPosition = false;
    this.loadSnapshot = undefined;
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
    this.loadResponse = this.plugin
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
      .then((status) => {
        if (this.loadId !== loadId || this.loadRevision !== revision) return null;
        this.loadSnapshot = status;
        this.applyStatus(status);
        return status;
      })
      .catch((error) => {
        if (this.loadId !== loadId || this.loadRevision !== revision) return null;
        this.loadSnapshot = null;
        console.warn("NativeAudioBackend.load failed", error);
        this.emit("error");
        return null;
      });
  }

  async play(): Promise<void> {
    this.feedbackResumeToken = null;
    const loadId = this.loadId;
    const revision = this.loadRevision;
    const transport = ++this.transportRevision;
    this._paused = false;
    this._ended = false;
    const status = await this.plugin.play();
    if (this.loadId === loadId && this.loadRevision === revision && this.transportRevision === transport) this.applyStatus(status);
  }

  pause(): void {
    this.feedbackResumeToken = null;
    const loadId = this.loadId;
    const revision = this.loadRevision;
    const transport = ++this.transportRevision;
    this._paused = true;
    void this.plugin
      .pause()
      .then((status) => { if (this.loadId === loadId && this.loadRevision === revision && this.transportRevision === transport) this.applyStatus(status); })
      .catch((error) => {
        console.warn("NativeAudioBackend.pause failed", error);
      });
  }

  async pauseForCheckpoint(): Promise<void> {
    this.feedbackResumeToken = null;
    const transport = ++this.transportRevision;
    const loadId = this.loadId;
    const revision = this.loadRevision;
    const wasPaused = this._paused;
    this._paused = true;
    try {
      const status = await this.plugin.pause({ checkpoint: true, ...(loadId ? { loadId } : {}) });
      if (this.destroyed || !loadId || this.loadId !== loadId || this.loadRevision !== revision || this.transportRevision !== transport ||
          status.loadId !== loadId || !this.isCurrentStatus(status) || status.paused !== true ||
          status.positionSource !== "service" || status.seeking === true || this.pendingSeekTarget !== null ||
          this.recoveringSeek || this.uncertainPosition ||
          (this.seekGeneration !== null && (typeof status.seekGeneration !== "number" || !Number.isFinite(status.seekGeneration) || status.seekGeneration < this.seekGeneration)) ||
          typeof status.currentTime !== "number" || !Number.isFinite(status.currentTime) || status.currentTime < 0) {
        throw new Error("Could not confirm the playback position. Wait and retry.");
      }
      this.applyStatus(status);
    } catch (error) {
      if (!this.destroyed && this.loadId === loadId && this.loadRevision === revision && this.transportRevision === transport) this._paused = wasPaused;
      throw error;
    }
  }

  /** The microphone must wait for Media3 to confirm the pause, not just the optimistic mirror. */
  async pauseForFeedback(): Promise<boolean> {
    const loadId = this.loadId;
    const revision = this.loadRevision;
    const previous = this.feedbackResumeToken;
    const oldTransport = this.transportRevision;
    const transport = ++this.transportRevision;
    const wasPaused = this._paused;
    const intentGeneration = this.feedbackIntentGeneration;
    const seekGeneration = this.seekGeneration;
    this.feedbackResumeToken = null;
    this._paused = true;
    try {
      if (!this.plugin.pauseForFeedback || !this.plugin.resumeAfterFeedback || !loadId || intentGeneration === null || seekGeneration === null)
        throw new Error("The Android app needs an update before recording feedback.");
      const status = await this.plugin.pauseForFeedback({ loadId, intentGeneration, seekGeneration });
      if (this.loadId !== loadId || this.loadRevision !== revision || this.transportRevision !== transport || !this.isCurrentStatus(status)) return false;
      this.applyStatus(status);
      const confirmed = status.paused === true && status.feedbackPauseConfirmed === true &&
        status.feedbackIntentGeneration === intentGeneration && status.seekGeneration === seekGeneration && this.transportRevision === transport;
      if (confirmed && !wasPaused) this.feedbackResumeToken = { loadId, intentGeneration, seekGeneration, loadRevision: revision, transportRevision: transport };
      else if (confirmed && previous && previous.loadId === loadId && previous.loadRevision === revision &&
          previous.transportRevision === oldTransport && previous.intentGeneration === intentGeneration && previous.seekGeneration === seekGeneration)
        this.feedbackResumeToken = { ...previous, transportRevision: transport };
      else if (this.transportRevision === transport) this._paused = wasPaused;
      return confirmed;
    } catch (error) {
      if (this.loadId === loadId && this.loadRevision === revision && this.transportRevision === transport) this._paused = wasPaused;
      throw error;
    }
  }

  /** Android checks transport, seek and item identity atomically on the service player. */
  async resumeAfterFeedback(): Promise<boolean> {
    const token = this.feedbackResumeToken;
    this.feedbackResumeToken = null;
    if (!token || !this.plugin.resumeAfterFeedback || this.loadId !== token.loadId || this.loadRevision !== token.loadRevision ||
        this.transportRevision !== token.transportRevision || this.feedbackIntentGeneration !== token.intentGeneration ||
        this.seekGeneration !== token.seekGeneration || !this._paused) return false;
    const transport = ++this.transportRevision;
    const status = await this.plugin.resumeAfterFeedback({ loadId: token.loadId, intentGeneration: token.intentGeneration, seekGeneration: token.seekGeneration });
    if (this.loadId !== token.loadId || this.loadRevision !== token.loadRevision || this.transportRevision !== transport || !this.isCurrentStatus(status)) return false;
    this.applyStatus(status);
    return status.feedbackResumeConfirmed === true && status.feedbackIntentGeneration === token.intentGeneration &&
      status.seekGeneration === token.seekGeneration && this.transportRevision === transport;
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
    const revision = this.loadRevision;
    const clamped = Math.max(0.5, Math.min(3.0, rate));
    this._playbackRate = clamped;
    void this.plugin
      .setPlaybackRate({ rate: clamped })
      .then((status) => { if (this.loadId === loadId && this.loadRevision === revision) this.applyStatus(status); })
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

  async getNativeCheckpoints(): Promise<NativePlaybackCheckpoints> {
    const { checkpoint, left } = await this.plugin.getCheckpoint();
    return { checkpoint: checkpoint ?? null, left: left ?? [] };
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

  onExternalSeek(handler: (jumpedFrom?: number) => void): () => void {
    this.externalSeekListeners.add(handler);
    return () => { this.externalSeekListeners.delete(handler); };
  }

  onExternalJump(handler: (seconds: number) => void): () => void {
    this.externalJumpListeners.add(handler);
    return () => { this.externalJumpListeners.delete(handler); };
  }

  onExternalPlaybackIntent(handler: () => void): () => void {
    this.externalPlaybackListeners.add(handler);
    return () => { this.externalPlaybackListeners.delete(handler); };
  }

  destroy(): void {
    this.destroyed = true;
    this.clearSeekCheck();
    this.activeSeek = null;
    this.queuedSeek = null;
    this.listeners.clear();
    this.externalSeekListeners.clear();
    this.externalPlaybackListeners.clear();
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
