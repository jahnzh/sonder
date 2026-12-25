import { continuesAtBoundary, type SleepTimer } from "./playback-warming";
import { checkpointFailedPlayback, checkpointPlaybackForUpdate, installedPlayback, preserveSavedPlaybackPosition, recoverFailedStream } from "./update-checkpoint";
import {
  createContext,
  useContext,
  useState,
  useRef,
  useEffect,
  useCallback,
  useLayoutEffect,
  useMemo,
  type ReactNode,
} from "react";
import { liveQuery } from "dexie";
import { chapterSleepPlan, chapterStop, type SleepChoice, type SleepRemaining } from "./sleep-timer";
import { fadeTarget, fadeWindow, SleepFade } from "./sleep-fade";
import { createProgressClock } from "./progress-clock";
import { accountDatabase, api, deviceCopyPlayUrl, forgetPositionHistory, keepServerProgress, localDB, peekPositionHistory, releaseDeviceCopyUrl, positionHistorySettled, prunePositionHistory, saveProgress, serverProgressOf, syncProgress, updatePositionHistory, userId, userStorageKey } from "./lib";
import { connection } from "./connection";
import { catchUpDecision, CATCH_UP_TIMEOUT_MS, OTHER_PLACE_TIMEOUT_MS } from "./paused-catch-up";
import { HISTORY_LIFETIME, planUndo, recentPositions, restored, type JumpKind, type PositionEntry } from "./position-history";
import {
  listeningChapters,
  currentChapter,
  sessionChapterTitle,
  withFreshChapters,
  relativeSeekTarget,
  absoluteSeekTarget,
} from "./chapters";
import { heldPosition, landingSought, landingStep, pendingSought, LANDING_RECHECK_MS, type Landing } from "./seek-landing";
import { coversWanted, reach, shortSought, wantedPlace, SAME_PLACE, type Short } from "./short-length";
import type { Book, Track, Progress, PlaybackSourceChoice } from "./types";
import {
  deviceFault,
  fallbackNotice,
  isTransportFailure,
  playbackInput,
  warmNextSources,
  setPreferredSource,
} from "./playback-sources";
import {
  afterUnreachable,
  looksForDevice,
  rememberedNotice,
  reportedSource,
  shownFor,
  stallFallsBackToDevice,
  startingStep,
  type StreamStep,
} from "./delivery-plan";
import {
  failureMemory,
  playFailureAction,
  recoverOnce,
  recoveryOutcome,
  stallHandler,
  stallWatchdog,
} from "./device-fallback";
import { bookCover, coverBooks } from "./cover-choice";
import { apiUrl, getAuthToken, getServerOrigin } from "./api-config";
import { createAudioBackend, WebAudioBackend, type AudioBackend, type NativePlaybackCheckpoint, type NativePlaybackCheckpoints } from "./audio-backend";
import { CHECKPOINT_TIMEOUT_MS, lateDecision, recoverNativeCheckpoint } from "./native-checkpoint";
import { lateOpening } from "./late-opening";
import { within } from "./within";
import { storedWorkCover } from "./library-works-store";
import { keyEventContext, playbackKeyAction } from "./keyboard";
import { useAppearance } from "./components/Appearance";
import {
  clampSpeed,
  mediaPositionState,
  resolveSpeed,
  speedMemory,
} from "./playback-speed";
import { mayRestoreFeedbackPlayback, type FeedbackPlaybackState } from "./feedback/playback";
type RecordedPosition = (recordingId: string, entry: PositionEntry) => void;
type PlayerState = {
  source: "device" | "server" | "torbox" | "remote" | null;
  book: Book | null;
  track: Track | null;
  playing: boolean;
  loading: boolean;
  position: number;
  length: number;
  speed: number;
  /** Speed for recordings that have none of their own on this device. */
  defaultSpeed: number;
  /** The device-wide speed from before per-recording speeds; applies until a default is saved. */
  deviceSpeed: number | null;
  speedOf: (recordingId: string | undefined) => Promise<number>;
  /** The recording's own speed on this device, or null when it uses the default. */
  ownSpeedOf: (recordingId: string) => Promise<number | null>;
  /** The recording the player's speed belongs to: the book in the player, else the one it would resume. */
  speedRecordingId: string | undefined;
  /** Changes whenever a saved speed changes. */
  speedRevision: number;
  /** Seconds remaining for a timed choice. */
  sleep: SleepRemaining;
  sleepFade: boolean;
  error: string | null;
  /** The recording last asked to play: `error` is about it, also when it could not be loaded. */
  askedRecordingId: string | null;
  /**
   * `kind: null` moves without recording the position left. `onRecord` sees each
   * history entry the move writes, so a caller can take it back. `saveAfterLoad`
   * saves the landing as soon as the load has applied it, instead of on the next
   * progress tick.
   */
  play: (book: Book, track?: Track, start?: number, options?: { kind?: JumpKind | null; previous?: Progress | null; onRecord?: RecordedPosition; saveAfterLoad?: boolean }) => Promise<void>;
  prepare: (book:Book)=>Promise<void>;
  toggle: () => void;
  /** Plays the book in the player; one that plays or is on its way is left alone, never paused. */
  resume: () => void;
  pause: () => void;
  /** Pause and durably save playback before the Android installer may restart the app. */
  checkpointForUpdate: () => Promise<void>;
  /** Temporarily pause for feedback; release resumes only if the same unchanged playback is still paused. */
  suspendForFeedback: () => Promise<(() => void) | null>;
  /** The listener has not restarted or changed a feedback-held player while microphone permission was pending. */
  canRecordFeedback: () => boolean;
  setPlaybackSource: (choice: PlaybackSourceChoice) => Promise<void>;
  seek: (n: number) => void;
  /** Seeks in the book in the player; answers where it goes, or null when it does not move. */
  seekTrack: (trackId: string, position: number) => SeekTarget | null;
  seekBook: (position: number) => SeekTarget | null;
  skip: (n: number) => void;
  canUndoJump: boolean;
  /** Recent positions for the book in the player, oldest first. */
  positionHistory: PositionEntry[];
  undoJump: () => void;
  /** Restore one history entry the same way as undoJump, then drop it. */
  restoreJump: (entry: PositionEntry) => void;
  /** Without a recording id, sets the speed of the book in the player. */
  setSpeed: (n: number, recordingId?: string) => void;
  /** Removes a recording's own speed so it plays at the default again. */
  resetSpeed: (recordingId: string) => Promise<void>;
  setSleep: (minutes: SleepChoice) => void;
  setSleepFade: (enabled: boolean) => void;
  next: () => void;
  previous: () => void;
};
/**
 * Where a seek goes. The player reports that track and position once it is there (at once on the
 * same track; another track loads first). `done` settles when the seek ended, there or not
 * (it failed, or a newer play replaced it).
 */
export type SeekTarget = { recordingId: string; trackId: string; position: number; done: Promise<void> };
// Library rows, Book and Series need the transport controls, but never the
// position ticks. Forward commands to the latest committed player.
type Transport = Pick<PlayerState, "book" | "playing" | "loading" | "play" | "toggle" | "resume">;
const TransportContext = createContext<Transport>(null!);
export function useTransport() {
  return useContext(TransportContext);
}
const Context = createContext<PlayerState>(null!);
/** What a start learns from the service's place: the recording, and the server's place for it already read. */
type TakenCheckpoint = { recordingId: string; server: Progress | null | undefined };

export function PlayerProvider({
  children,
  onProgress,
  fallback,
  notify,
  books,
}: {
  children: ReactNode;
  onProgress: (p: Progress) => void;
  fallback?: Book;
  /** The library as last read: a recording's edited chapters (#719 part c) reach the book playing. */
  books?: Book[];
  notify?: (text: string) => void;
}) {
  const [backend] = useState<AudioBackend>(() => createAudioBackend());
  const audio = useRef<AudioBackend>(backend);
  const [book, setBook] = useState<Book | null>(null);
  const [track, setTrack] = useState<Track | null>(null);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [position, setPosition] = useState(0);
  const [length, setLength] = useState(0);
  const [speed, setSpeedState] = useState(1);
  const [sleep, setSleepState] = useState<SleepRemaining>(null);
  const [sleepFade, setSleepFadeState] = useState(() => {
    try { return localStorage.getItem(userStorageKey("sonder-sleep-fade")) === "on"; } catch { return false; }
  });
  const sleepFadeRef = useRef(sleepFade);
  sleepFadeRef.current = sleepFade;
  const [webFade] = useState(() => backend instanceof WebAudioBackend ? new SleepFade(backend.element) : null);
  const [error, setError] = useState<string | null>(null);
  const [askedRecordingId, setAskedRecordingId] = useState<string | null>(null);
  /** The same, known at once: a load waits for the server before the player takes its book. */
  const asked = useRef<string | null>(null);
  const [source, setSource] = useState<PlayerState["source"]>(null);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;
  const state = useRef({ book, track, position, length });
  state.current = { book, track, position, length };
  // Chapters edited while a book is loaded: the chapter list, Media Session and the reader's chapter lines read them.
  useEffect(() => {
    if (!book || !books) return;
    const fresh = withFreshChapters(book, books.find((other) => other.recordingId === book.recordingId));
    if (fresh !== book) setBook(fresh);
  }, [books, book]);
  // Media Session names the chapter playing as the album, and follows it as the place crosses into another.
  const sessionChapter = book && track ? sessionChapterTitle(book, track, position) : null;
  useEffect(() => {
    if (!sessionChapter) return;
    audio.current.setChapterTitle(sessionChapter);
  }, [sessionChapter]);
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const lastSave = useRef(0);
  const [progressClock] = useState(createProgressClock);
  const checkpointReady = useRef<Promise<void>>(Promise.resolve());
  const pendingSeek = useRef<number | null>(null);
  const failedLoad = useRef<ReturnType<typeof installedPlayback>>(null);
  // Native seeks expose their target immediately, but it is not yet a durable playback position.
  const saveWhenSeekLands = useRef(false);
  // The seek a load made from `loadedmetadata`, held as the place until it is seen to land (src/seek-landing.ts).
  const landing = useRef<Landing | null>(null);
  // A place past the length the browser reports: kept as the place while the element stands short of it (src/short-length.ts).
  const short = useRef<Short | null>(null);
  // A place the player opened without the server's answer, or with one it cannot open. Until the player leaves it, it is not saved: a save is stamped
  // now, and would replace a place another device saved later.
  const unconfirmed = useRef<{ recordingId: string; trackId: string; position: number; savedAt: number } | null>(null);
  const generation = useRef(0);
  const pendingItem = useCallback(() => {
    const { book, track } = state.current;
    return pendingSeek.current !== null && book && track
      ? installedPlayback(audio.current, book.recordingId, track.id) : null;
  }, []);
  const feedbackLease = useRef<{ id: symbol; invalid: boolean; pending: boolean } | null>(null);
  const invalidateFeedbackLease = useCallback(() => { if (feedbackLease.current) feedbackLease.current.invalid = true; }, []);
  /** The element's place, or a load's seek target while that seek has not been seen to land or is past the browser's length. */
  const elementPlace = useCallback(
    () => wantedPlace(short.current, generation.current) ?? heldPosition(landing.current, generation.current, audio.current.currentTime),
    [],
  );
  /** A seek the user or the player makes now: a load's held seek takes it as its target. */
  const aim = useCallback((target: number) => {
    short.current = null;
    if (landing.current?.generation === generation.current) landing.current = { ...landing.current, target };
  }, []);
  /** Seeks to a place the user or the player asks for now; one past the browser's length is held as the place. */
  const moveTo = useCallback((wanted: number) => {
    const { target, cut } = reach(wanted, audio.current.duration);
    audio.current.seek(target);
    aim(target);
    if (cut) short.current = { generation: generation.current, wanted, target };
  }, [aim]);
  const persistAfterLoad = useRef(false);
  const sourceSwitch = useRef<{ recordingId: string; entry: PositionEntry } | null>(null);
  const undoing = useRef(false);
  const pendingSkips = useRef<Promise<void> | null>(null);
  const [history, setHistory] = useState<{ recordingId: string; entries: PositionEntry[] } | null>(null);
  const knownDurations = useRef(new Map<string, number>());
  // The device copy playing: a Blob URL, or the service worker's `?source=device` address (#783); null for a stream.
  const objectUrl = useRef<string | null>(null);
  /** The player still stands at the place it opened without the server's answer, and no seek is to come. */
  const standsUnconfirmed = useCallback(() => {
    const { book, track } = state.current;
    const opened = unconfirmed.current;
    return !!opened && !!book && !!track && pendingSeek.current === null &&
      opened.recordingId === book.recordingId && opened.trackId === track.id && Math.abs(elementPlace() - opened.position) < 0.5;
  }, [elementPlace]);
  /** A load that began without the service's answer: settled once the book is in the player, or the load has ended. */
  const lateLoad = useRef<{ request: number; ready: Promise<void>; release: () => void } | null>(null);
  /** Goes to a late place in the book the player holds; the function of the last render. */
  const goToLateRef = useRef<(place: Progress, newestAt: number) => Promise<boolean>>(async () => false);
  /** The places already worked through: a clear that has not arrived yet makes the service tell one again. */
  const checkpointsDone = useRef(new Set<string>());
  /** The question to the service on its way, shared while it is younger than a start's wait. */
  const asking = useRef<{ until: number; work: Promise<TakenCheckpoint | undefined> } | null>(null);
  const settling = useRef<Promise<unknown>>(Promise.resolve());
  const settleCheckpointRef = useRef<(checkpoint: NativePlaybackCheckpoint, left: boolean, askedAt: number,
    account: ReturnType<typeof accountDatabase>, origin: string) => Promise<TakenCheckpoint | undefined>>(async () => undefined);
  /**
   * Works through one place the service kept. It is cleared there only once it is this device's save or in Position
   * history, or a newer save has passed it over. `late`: the page opened a book without it.
   */
  const settleCheckpoint = useCallback(async (checkpoint: NativePlaybackCheckpoint, left: boolean, askedAt: number,
                                              { owner, db }: ReturnType<typeof accountDatabase>, origin: string): Promise<TakenCheckpoint | undefined> => {
    const el = audio.current;
    // Nothing waits for the clear: without an answer the place is told again, and passed over then.
    const clear = (): undefined => { void Promise.resolve(el.clearNativeCheckpoint?.(checkpoint)).catch(() => {}); };
    const candidate = recoverNativeCheckpoint(checkpoint, undefined, owner, origin);
    if (!candidate) return;
    const key = JSON.stringify([owner, origin, candidate.recordingId, candidate.trackId, candidate.updatedAt]);
    if (checkpointsDone.current.has(key)) return clear();
    const server = await serverProgressOf(candidate.recordingId, 1500);
    while (lateLoad.current) await lateLoad.current.ready;
    const same = () => owner === userId() && origin === getServerOrigin();
    if (!same()) return;
    const done = () => { checkpointsDone.current.add(key); return clear(); };
    const holds = state.current.book?.recordingId === candidate.recordingId;
    const opened = lateOpening.get();
    const late = left || (opened?.recordingId === candidate.recordingId && opened.openedAt >= askedAt);
    // The page stands at a place it holds and has not saved (one past the file's reported length, or one opened without
    // the server's answer). The service only knows where its player stands, so its place is not taken for that one.
    const held = wantedPlace(short.current, generation.current) !== null ? short.current!.target : standsUnconfirmed() ? elementPlace() : null;
    if (held !== null && holds && state.current.track?.id === candidate.trackId && Math.abs(candidate.position - held) <= SAME_PLACE) return done();
    if (late) {
      const local = await db.progress.get(candidate.recordingId);
      if (!same()) return;
      const newest = server && (!local || server.updatedAt > local.updatedAt) ? server : local;
      const newestAt = newest?.updatedAt ?? 0;
      const { book, track } = state.current;
      const inPlayer = book?.recordingId === candidate.recordingId && !!track;
      const now = inPlayer ? { trackId: track.id, position: pendingSeek.current ?? elementPlace() } : newest ?? null;
      let action = lateDecision({ place: candidate, opened, now, newestAt, server });
      if (action === "take") {
        if (inPlayer) {
          if (!await goToLateRef.current(candidate, newestAt)) action = "history";
        } else {
          // Only newer than the saves it was judged by: what the service kept after it, or another device's place the
          // server did not tell of, stays the newer one.
          const taken = { ...candidate, updatedAt: Math.max(candidate.updatedAt, newestAt + 1) };
          await db.progress.put({ ...taken, pending: true });
          if (same()) onProgressRef.current(taken);
          void syncProgress().catch(() => {});
        }
      }
      if (action === "history")
        await updatePositionHistory(candidate.recordingId, { trackId: candidate.trackId, position: candidate.position, timestamp: Date.now(), kind: "device" });
      return done();
    }
    // Out of view nothing moves the player there, and its next save would replace the place: it is read again in view.
    if (holds && document.visibilityState !== "visible") return;
    const restored = await db.transaction("rw", db.progress, async () => {
      const local = await db.progress.get(candidate.recordingId);
      const newest = server && (!local || server.updatedAt > local.updatedAt) ? server : local;
      const progress = recoverNativeCheckpoint(checkpoint, newest, owner, origin);
      if (progress) await db.progress.put({ ...progress, pending: true });
      return progress;
    });
    if (restored && same()) {
      onProgressRef.current(restored);
      void syncProgress().catch(() => {});
    }
    // A start's wait ran out during that write, so it may have read the save before it.
    if (lateLoad.current) return settleCheckpointRef.current(checkpoint, true, askedAt, { owner, db }, origin);
    done();
    return { recordingId: candidate.recordingId, server };
  }, [standsUnconfirmed, elementPlace]);
  settleCheckpointRef.current = settleCheckpoint;
  /**
   * Takes the place the Android service kept, when it is newer than this device's and the server's. Answers with what
   * the server said about that recording, so that a load need not ask again. It fails when the answer takes longer than
   * a start may wait; the answer is worked through all the same when it comes.
   */
  const restoreNativeCheckpoint = useCallback(async (): Promise<TakenCheckpoint | undefined> => {
    const el = audio.current;
    if (!el.getNativeCheckpoints) return;
    const askedAt = Date.now();
    if (!asking.current || asking.current.until <= askedAt) {
      const account = accountDatabase(), origin = getServerOrigin();
      const settle = async ({ checkpoint, left }: NativePlaybackCheckpoints) => {
        // The newest first: once it is taken the listener is there, and an older one goes to the history.
        for (const place of [...left].reverse()) await settleCheckpoint(place, true, askedAt, account, origin);
        const taken = checkpoint ? await settleCheckpoint(checkpoint, false, askedAt, account, origin) : undefined;
        if (account.owner === userId()) lateOpening.forget();
        return taken;
      };
      // One answer at a time: two of them can tell the same place.
      const work = el.getNativeCheckpoints().then((answer) => {
        const turn = settling.current.then(() => settle(answer));
        settling.current = turn.catch(() => {});
        return turn;
      });
      const mine = { until: askedAt + CHECKPOINT_TIMEOUT_MS, work };
      asking.current = mine;
      const over = () => { if (asking.current === mine) asking.current = null; };
      work.then(over, (error) => { over(); console.warn("Could not restore native playback progress", error); });
    }
    return within(CHECKPOINT_TIMEOUT_MS, asking.current.work);
  }, [settleCheckpoint]);
  useEffect(() => {
    checkpointReady.current = restoreNativeCheckpoint().then(() => {}, () => {});
  }, [restoreNativeCheckpoint]);
  // Wall-clock deadline in milliseconds, or follow the chapter being played.
  const timer = useRef<SleepTimer>(null);
  const sleepFadeWindow = useRef(30);
  const syncNativeSleep = useCallback((position?: number) => {
    const current = timer.current;
    if (!current) return;
    const fade = sleepFadeRef.current;
    const fadeSeconds = sleepFadeWindow.current;
    if (current.kind === "clock") return audio.current.setNativeSleep?.({ ...current, fade, fadeSeconds });
    const { book, track } = state.current;
    const plan = book && track ? chapterSleepPlan(book.tracks, track.id, position ?? pendingSeek.current ?? elementPlace()) : null;
    if (plan) {
      const { remaining: _remaining, targetTrackId, targetPosition, ...chapter } = plan;
      audio.current.setNativeSleep?.({ kind: "chapter", ...chapter,
        ...(audio.current.supportsNativeQueue ? { trackId: targetTrackId, position: targetPosition } : {}), fade, fadeSeconds });
    }
  }, [elementPlace]);
  const clearSleep = useCallback(() => {
    timer.current = null;
    setSleepState(null);
    audio.current.setNativeSleep?.(null);
  }, []);
  // Recalculate on a seek, a chapter edit or a new file, never on a clock tick or a rate change.
  const armChapter = useCallback((position: number) => {
    if (timer.current?.kind !== "chapter") return;
    const { book, track } = state.current;
    const current = book?.tracks.find((item) => item.id === track?.id);
    timer.current.stopAt = current ? chapterStop(current, position) : null;
    syncNativeSleep(position);
  }, [syncNativeSleep]);
  useEffect(() => {
    armChapter(pendingSeek.current ?? elementPlace());
  }, [book, track, armChapter, elementPlace]);
  const playRequests = useRef(0);
  // Signing out takes the player away: a load that still waits does not go on to play.
  useEffect(() => () => { ++playRequests.current; }, []);
  /**
   * How often the listener paused. Each pause also counts in `playRequests`, so that whatever waits for a request
   * sees it; a load can tell from the two whether a pause was all that came while it waited.
   */
  const pauses = useRef(0);
  // The explicit server or original load now in the element. A switch to the
  // device copy is kept in `recovery`, so a load switches at most once; a failed
  // attempt is forgotten, so a later failure in the same load tries again.
  const streamLoad = useRef<{
    generation: number;
    // The plan's explicit stream, which recovery follows to the device copy.
    step: StreamStep;
    book: Book;
    track: Track;
    // A complete download exists, so a stalled stream has somewhere to switch.
    deviceCopy: boolean;
    recovery?: Promise<boolean>;
  } | null>(null);
  const noticedFor = useRef<string | null>(null);
  // A confirmed outage, so the next chapter goes straight to the device copy.
  const [failures] = useState(() => failureMemory());
  const stall = useRef<ReturnType<typeof stallWatchdog> | null>(null);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const sourceReportedFor = useRef(-1);
  // An unsaved Settings preview must not change what is playing.
  const preferredSpeed = useAppearance().saved.playback.speed;
  const preferredSpeedRef = useRef(preferredSpeed);
  preferredSpeedRef.current = preferredSpeed;
  const [speeds] = useState(() =>
    speedMemory({
      get: (key) => localDB.preferences.get(key),
      put: (row) => localDB.preferences.put(row),
      delete: (key) => localDB.preferences.delete(key),
    }),
  );
  const [deviceSpeed, setDeviceSpeed] = useState<number | null>(null);
  const [speedRevision, setSpeedRevision] = useState(0);
  useEffect(() => {
    void speeds.deviceLoaded.then(() => setDeviceSpeed(speeds.device()));
  }, [speeds]);
  const applyRate = useCallback((n: number) => {
    audio.current.setPlaybackRate(n);
    setSpeedState(n);
  }, []);
  const speedFor = useCallback(
    (recordingId: string | undefined) =>
      speeds.speedOf(recordingId, preferredSpeedRef.current),
    [speeds],
  );
  /**
   * A place another device saved later than the one opened without the server's answer goes to Position history before
   * this device's own save replaces it on the server. Nothing waits for it but that save, so it may take longer than a
   * resume does. It is asked for once: without an answer the save goes on, and a later place it replaces has no entry.
   */
  const keepOtherPlace = useCallback(async (book: Book, savedAt: number, place: { trackId: string; position: number }) => {
    const owner = userId();
    const server = await serverProgressOf(book.recordingId, OTHER_PLACE_TIMEOUT_MS);
    if (!server || owner !== userId()) return;
    const decision = catchUpDecision({ playing: false, recordingId: book.recordingId, trackIds: book.tracks.map((item) => item.id), place, savedAt, server });
    if (decision.action === "move" || decision.reason === "unknown-track")
      await updatePositionHistory(book.recordingId, { trackId: server.trackId, position: server.position, timestamp: Date.now(), kind: "device" }).catch(() => {});
  }, []);
  const persist = useCallback(() => {
    const { book, track } = state.current;
    const el = audio.current;
    // A failed or still-loading source reports 0 before the saved seek is
    // applied. Never replace the saved checkpoint with that temporary value.
    if (!book || !track || pendingSeek.current !== null || !Number.isFinite(el.currentTime)) return;
    if (el.requiresSeekConfirmation && (el.seeking || landing.current?.generation === generation.current)) {
      saveWhenSeekLands.current = true;
      return;
    }
    saveWhenSeekLands.current = false;
    if (standsUnconfirmed()) return;
    const opened = unconfirmed.current;
    unconfirmed.current = null;
    const p = {
      recordingId: book.recordingId,
      trackId: track.id,
      position: elementPlace(),
      // With a place past it, the browser's length is wrong: the server would take it for the file's.
      duration: wantedPlace(short.current, generation.current) === null && Number.isFinite(el.duration) ? el.duration : track.duration,
      updatedAt: progressClock(book.recordingId, Date.now(), book.progress?.updatedAt),
    };
    lastSave.current = Date.now();
    onProgressRef.current(p);
    el.noteNativeProgress?.(p.updatedAt);
    return saveProgress(p, opened?.recordingId === book.recordingId ? keepOtherPlace(book, opened.savedAt, p) : undefined);
  }, [progressClock, elementPlace, standsUnconfirmed, keepOtherPlace]);
  const rememberPosition = useCallback((recordingId: string, entry: PositionEntry, onRecord?: RecordedPosition) => {
    void updatePositionHistory(recordingId, entry).catch(() => {
      notifyRef.current?.("Could not save the previous playback position.");
    });
    // After the write is queued, so a caller taking the entry back queues behind it.
    onRecord?.(recordingId, entry);
  }, []);
  const currentPosition = useCallback(() => {
    const { book, track } = state.current;
    const position = pendingSeek.current ?? elementPlace();
    return book && track && Number.isFinite(position)
      ? { book, track, position }
      : null;
  }, [elementPlace]);
  const rememberCurrent = useCallback((kind: JumpKind, targetTrackId?: string, targetPosition?: number, onRecord?: RecordedPosition) => {
    const current = currentPosition();
    if (!current || (current.track.id === targetTrackId && current.position === targetPosition)) return;
    rememberPosition(current.book.recordingId, {
      trackId: current.track.id,
      position: current.position,
      timestamp: Date.now(),
      kind,
    }, onRecord);
  }, [currentPosition, rememberPosition]);
  useEffect(() => {
    const recordingId = book?.recordingId;
    setHistory(null);
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const table = localDB.positionHistory;
    const subscription = liveQuery(() => table.toArray()).subscribe({
      next: (rows) => {
        if (timer) clearTimeout(timer);
        const now = Date.now();
        const allEntries = rows.flatMap((row) => recentPositions(row.entries, now));
        for (const row of rows)
          if (recentPositions(row.entries, now).length !== row.entries.length)
            void prunePositionHistory(row.recordingId).catch(() => {});
        // Show the button for what is stored once the queued writes have landed.
        if (recordingId)
          void positionHistorySettled(recordingId)
            .then(() => table.get(recordingId))
            .then((row) => {
              if (live) setHistory({ recordingId, entries: recentPositions(row?.entries || [], Date.now()) });
            })
            .catch(() => {});
        if (allEntries.length) {
          const expires = Math.min(...allEntries.map((entry) => entry.timestamp + HISTORY_LIFETIME));
          timer = setTimeout(() => {
            for (const row of rows) void prunePositionHistory(row.recordingId).catch(() => {});
          }, Math.max(0, expires - Date.now()));
        }
      },
      error: () => { if (recordingId) setHistory({ recordingId, entries: [] }); },
    });
    return () => { live = false; subscription.unsubscribe(); if (timer) clearTimeout(timer); };
  }, [book?.recordingId]);
  // A server or original choice that fails with no route to the server plays the
  // device copy for this load only; the saved choice stays as it is.
  // `stillNeeded` is checked once the probe is back: a stall that cleared
  // meanwhile proves nothing about the connection and needs no switch.
  const recoverOnDevice = useCallback((stillNeeded?: () => boolean): Promise<boolean> => {
    const load = streamLoad.current;
    if (!load) return Promise.resolve(false);
    return recoverOnce(load, async () => {
      const el = audio.current;
      const startedAt = playRequests.current;
      const current = () =>
        streamLoad.current === load && generation.current === load.generation;
      const unreachable = await isTransportFailure(el.src);
      if (!unreachable || !current() || (stillNeeded && !stillNeeded()))
        return false;
      failures.remember();
      const [download, fault] = await Promise.all([
        localDB.downloads.get(load.track.id),
        deviceFault(load.book.recordingId),
      ]);
      const target = afterUnreachable(load.step, { download, deviceFault: fault });
      if (!target) return false;
      // Null for a copy whose stored bytes are incomplete; the service worker's ranges when it holds the copy (#783).
      const local = await deviceCopyPlayUrl(load.track);
      if (!local) return false;
      if (!current()) {
        releaseDeviceCopyUrl(local);
        return false;
      }
      // The probe can take seconds: honour a pause or seek made meanwhile.
      const { resume, position } = recoveryOutcome(startedAt, {
        playRequest: playRequests.current,
        paused: el.paused,
        pendingSeek: pendingSeek.current,
        currentTime: elementPlace(),
      });
      releaseDeviceCopyUrl(objectUrl.current);
      objectUrl.current = local;
      streamLoad.current = null;
      stall.current?.cancel();
      pendingSeek.current = position;
      failedLoad.current = null;
      setSource(shownFor(target));
      setError(null);
      setLoading(true);
      setPlaying(false);
      if (noticedFor.current !== load.book.recordingId) {
        noticedFor.current = load.book.recordingId;
        notifyRef.current?.(fallbackNotice(load.step.request));
      }
      el.load({ url: local, trackId: load.track.id, position, checkpoint: {
        recordingId: load.book.recordingId, trackId: load.track.id, userId: userId(),
        serverOrigin: getServerOrigin(), updatedAt: load.book.progress?.updatedAt ?? 0,
      } });
      if (resume)
        try {
          await el.play();
        } catch (e) {
          if (
            generation.current === load.generation &&
            !(e instanceof DOMException && e.name === "AbortError")
          ) {
            failedLoad.current = pendingItem();
            setLoading(false);
            setError("This chapter couldn’t start. Please try again.");
          }
        }
      return true;
    });
  }, [failures, pendingItem]);
  const recoverAfterError = useCallback(() => recoverFailedStream(pendingItem, recoverOnDevice, (item) => {
    failedLoad.current = item;
  }), [pendingItem, recoverOnDevice]);
  // Jumps that load another track record the position left a moment after they
  // start; an undo waits for them so it sees that entry.
  const pendingJumps = useRef(new Set<Promise<void>>());
  const releaseLate = useCallback((request: number) => {
    if (lateLoad.current?.request !== request) return;
    lateLoad.current.release();
    lateLoad.current = null;
  }, []);
  const load = useCallback(
    async (
      b: Book,
      t?: Track,
      start = 0,
      autoplay = true,
      forceReload = false,
      jump: JumpKind | null = null,
      previousProgress?: Progress | null,
      saveAfterLoad = false,
      onRecord?: RecordedPosition,
      moved?: () => void,
      saveLeaving = true,
    ) => {
      const request = ++playRequests.current;
      const pausedBefore = pauses.current;
      // A pause that came while this load waited, and nothing else: no newer load, and every request counted since
      // this one is a pause. It does not take back a move within the file already loaded (below): it only keeps
      // this load from starting to play (#419).
      const onlyPaused = () => pauses.current !== pausedBefore && playRequests.current - request === pauses.current - pausedBefore;
      const superseded = () => request !== playRequests.current && !onlyPaused();
      const el = audio.current;
      asked.current = b.recordingId;
      setAskedRecordingId(b.recordingId);
      // A page that holds no book did not hear what the service played since it opened (the app was swiped away
      // meanwhile): its place of now is taken, whatever was read at the start.
      let late = false;
      const kept = state.current.book ? void await checkpointReady.current
        : await restoreNativeCheckpoint().catch(() => { late = true; return undefined; });
      if (superseded()) return;
      // An answer that comes from here on waits until the book is in the player, to be judged by where it opened.
      if (late) {
        let release!: () => void;
        lateLoad.current?.release();
        lateLoad.current = { request, ready: new Promise<void>((resolve) => { release = resolve; }), release };
      }
      if (!b.tracks.length) {
        setError("No audio is available for this book yet.");
        return;
      }
      // A book opened at its saved place: the server's place is read first, as before a resume (#773). `b` can be the
      // book as this device stored it (#1080) or as the server gave it hours ago, and another device read on since.
      const opens = !t && state.current.book?.id !== b.id;
      const [saved, rate, server] = await Promise.all([
        localDB.progress.get(b.recordingId),
        speedFor(b.recordingId),
        !opens || !connection.get().reached ? undefined
          : kept?.recordingId === b.recordingId ? kept.server : serverProgressOf(b.recordingId, CATCH_UP_TIMEOUT_MS),
      ]);
      if (superseded()) return;
      const known =
        saved && saved.updatedAt > (b.progress?.updatedAt || 0)
          ? saved
          : b.progress;
      const later = !!server && server.updatedAt > (known?.updatedAt || 0);
      // The book stored on this device can lack the file the later place is in: then it opens as without an answer.
      const newer = later && b.tracks.some((track) => track.id === server.trackId);
      const progress = newer ? server : known;
      // Its saves are stamped after the place it was opened at.
      if (newer) b = { ...b, progress: server };
      const current =
        state.current.book?.id === b.id ? state.current.track : null;
      const selected =
        t ||
        current ||
        b.tracks.find((track) => track.id === progress?.trackId) ||
        b.tracks[0];
      let plan: Awaited<ReturnType<typeof playbackInput>>;
      try {
        plan = await playbackInput(b, selected, failures.recent(), () =>
          failures.clear(),
          !forceReload && current?.id === selected.id && el.readyState >= 1,
        );
      } catch (error) {
        if (superseded()) return;
        setError((error as Error).message);
        return;
      }
      if (superseded()) return;
      const recordMove = (targetPosition: number) => {
        try {
          if (!jump) return;
          const current = currentPosition();
          if (current?.book.recordingId === b.recordingId) {
            rememberCurrent(jump, selected.id, targetPosition, onRecord);
            return;
          }
          if (current) rememberCurrent("recording", undefined, undefined, onRecord);
          const previous = previousProgress === undefined ? progress : previousProgress;
          if (t && previous && (previous.trackId !== selected.id || previous.position !== targetPosition)) {
            rememberPosition(b.recordingId, {
              trackId: previous.trackId,
              position: previous.position,
              timestamp: Date.now(),
              kind: jump,
            }, onRecord);
          }
        } finally {
          moved?.();
        }
      };
      if (
        !forceReload &&
        current?.id === selected.id &&
        el.readyState >= 1 &&
        !plan.faulty(sourceRef.current)
      ) {
        applyRate(rate);
        // Played from a place still past the browser's length: the element stands at the end of what there is, and
        // `started` records the place it leaves.
        if (t && !(start === wantedPlace(short.current, generation.current) && reach(start, el.duration).cut)) {
          const target = Math.max(0, start);
          recordMove(target);
          moveTo(target);
          setPosition(target);
          persist();
        }
        setError(null);
        try {
          // The move is made; a pause pressed while it waited holds.
          if (autoplay && !onlyPaused()) await el.play();
          else el.pause();
        } catch {
          if (request === playRequests.current)
            setError("Tap play to start listening.");
        }
        return;
      }
      // Another file or source has to be loaded: a pause pressed meanwhile stops that, as it always did.
      if (request !== playRequests.current) return;
      const targetPosition = jump === "source" && current?.id === selected.id
        ? pendingSeek.current ?? elementPlace()
        : t
        ? start
        : current?.id === selected.id
          ? pendingSeek.current ?? elementPlace()
          : progress?.trackId === selected.id
            ? progress.position
            : start;
      // A move to a place another device saved later (#773) does not save the place it leaves: that save would be
      // stamped newer and set the server's place back.
      if (saveLeaving) persist();
      const currentGeneration = ++generation.current;
      // The file being left stays in the element until the new one is set below: its held place is still the place.
      if (short.current && !short.current.left) short.current = { ...short.current, generation: currentGeneration };
      stall.current?.cancel();
      el.pause();
      setLoading(true);
      setError(null);
      const local = looksForDevice(plan) ? await deviceCopyPlayUrl(selected) : null;
      const step = startingStep(plan, !!local);
      if (!step) {
        if (request !== playRequests.current || currentGeneration !== generation.current) return;
        setLoading(false);
        setError(
          "This device copy is incomplete. Remove it and download it again, or choose another source.",
        );
        return;
      }
      if (request !== playRequests.current || currentGeneration !== generation.current) {
        releaseDeviceCopyUrl(local);
        return;
      }
      recordMove(targetPosition);
      const sourcePosition = jump === "source" ? currentPosition() : null;
      sourceSwitch.current = sourcePosition ? {
        recordingId: sourcePosition.book.recordingId,
        entry: { trackId: sourcePosition.track.id, position: sourcePosition.position, timestamp: Date.now(), kind: "source" },
      } : null;
      releaseDeviceCopyUrl(objectUrl.current);
      objectUrl.current = local;
      streamLoad.current =
        step.source === "stream" && step.recover
          ? {
              generation: currentGeneration,
              step,
              book: b,
              track: selected,
              deviceCopy: stallFallsBackToDevice(plan, step),
            }
          : null;
      const streamed = !!streamLoad.current;
      const notice = rememberedNotice(plan, step);
      if (autoplay && notice && noticedFor.current !== b.recordingId) {
        noticedFor.current = b.recordingId;
        notifyRef.current?.(fallbackNotice(notice));
      }
      setSource(shownFor(step));
      if (step.source === "stream")
        void api<{ source: "server" | "torbox" | "remote" }>(
          `/media/${encodeURIComponent(selected.id)}/location?source=${step.request}`,
        )
          .then((location) => {
            failures.clear();
            const shown = reportedSource({
              from: "location",
              source: location.source,
              currentLoad: currentGeneration === generation.current,
              playingDeviceCopy: !!objectUrl.current,
              workerReported: sourceReportedFor.current === currentGeneration,
            });
            if (shown !== null) setSource(shown);
          })
          .catch(() => {});
      pendingSeek.current = targetPosition;
      // What was held is of the file left. A length of the new file may be read before `loadedmetadata`.
      short.current = null;
      landing.current = null;
      unconfirmed.current = opens && (server === undefined || (later && !newer))
        ? { recordingId: b.recordingId, trackId: selected.id, position: targetPosition, savedAt: known?.updatedAt || 0 }
        // Another file or source of the book, before its first save: that save still has the server's place to read.
        : unconfirmed.current?.recordingId === b.recordingId ? unconfirmed.current : null;
      failedLoad.current = null;
      persistAfterLoad.current = saveAfterLoad;
      setBook(b);
      setTrack(selected);
      setPosition(pendingSeek.current);
      setLength(selected.duration);
      state.current = {
        book: b,
        track: selected,
        position: pendingSeek.current,
        length: selected.duration,
      };
      if (late) lateOpening.set({ recordingId: b.recordingId, trackId: selected.id, position: targetPosition,
        savedAt: progress?.updatedAt ?? 0, chosen: !!t, openedAt: Date.now() });
      applyRate(rate);
      const token = getAuthToken();
      const checkpoint = { recordingId: b.recordingId, trackId: selected.id, userId: userId(),
        serverOrigin: getServerOrigin(), updatedAt: progress?.updatedAt ?? 0 };
      el.load(
        step.source === "stream"
          ? {
              url: apiUrl(`/api/media/${encodeURIComponent(selected.id)}${step.request === "auto" ? "" : `?source=${step.request}`}`),
              trackId: selected.id,
              position: targetPosition,
              checkpoint,
              ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
            }
          : { url: local!, trackId: selected.id, position: targetPosition, checkpoint },
      );
      releaseLate(request);
      // The one cover choice (#763); a book with none shows no artwork rather than another book's.
      const artwork = bookCover(b, coverBooks(), storedWorkCover(b.workId));
      el.setMetadata({
        title: b.title,
        artist: b.author,
        album: sessionChapterTitle(b, selected, pendingSeek.current),
        artwork: artwork ? apiUrl(artwork) : undefined,
      });
      try {
        if (autoplay) await el.play();
        else setPlaying(false);
      } catch (e) {
        if (currentGeneration === generation.current) {
          const action = playFailureAction(e, {
            streamed,
            streaming: streamLoad.current?.generation === currentGeneration,
          });
          if (action === "ignore") return;
          if (action === "recover") {
            if (await recoverAfterError()) return;
          } else failedLoad.current = pendingItem();
          if (currentGeneration !== generation.current) return;
          setLoading(false);
          setError(
            navigator.onLine
              ? "This chapter couldn’t start. Please try again."
              : "Download this chapter before listening offline.",
          );
        }
      }
    },
    [persist, restoreNativeCheckpoint, speedFor, applyRate, recoverAfterError, failures, currentPosition, rememberCurrent, rememberPosition, elementPlace, moveTo, pendingItem, releaseLate],
  );
  const play = useCallback(
    async (
      b: Book,
      t?: Track,
      start = 0,
      autoplay = true,
      forceReload = false,
      jump: JumpKind | null = null,
      previousProgress?: Progress | null,
      saveAfterLoad = false,
      onRecord?: RecordedPosition,
      saveLeaving = true,
    ) => {
      const run = async (moved?: () => void) => {
        const loading = load(b, t, start, autoplay, forceReload, jump, previousProgress, saveAfterLoad, onRecord, moved, saveLeaving);
        // `load` counts itself before it waits for anything.
        const request = playRequests.current;
        try { await loading; } finally { releaseLate(request); }
      };
      if (!jump) return run();
      let moved!: () => void;
      const gate = new Promise<void>((resolve) => { moved = resolve; });
      pendingJumps.current.add(gate);
      void gate.then(() => pendingJumps.current.delete(gate));
      try {
        await run(moved);
      } finally {
        moved();
      }
    },
    [load, releaseLate],
  );
  const playRef = useRef(play);
  playRef.current = play;
  const next = useCallback(({ automatic = false, autoplay = true } = {}) => {
    invalidateFeedbackLease();
    const { book, track } = state.current;
    if (!book || !track) return;
    const all = listeningChapters(book),
      current = currentChapter(book, track.id, elementPlace());
    const idx = all.findIndex(
      (c) => c.track.id === current?.track.id && c.start === current?.start,
    );
    const target = all[idx + 1];
    if (target) void playRef.current(book, target.track, target.start, autoplay, false, automatic ? null : "chapter");
  }, [elementPlace, invalidateFeedbackLease]);
  const previous = useCallback(() => {
    invalidateFeedbackLease();
    const { book, track } = state.current;
    if (!book || !track) return;
    const all = listeningChapters(book),
      current = currentChapter(book, track.id, elementPlace());
    if (current && elementPlace() - current.start > 3) {
      rememberCurrent("chapter", track.id, current.start);
      audio.current.seek(current.start);
      aim(current.start);
      setPosition(current.start);
      persist();
      return;
    }
    const idx = all.findIndex(
      (c) => c.track.id === current?.track.id && c.start === current?.start,
    );
    const target = all[Math.max(0, idx - 1)];
    if (target) void playRef.current(book, target.track, target.start, true, false, "chapter");
  }, [persist, rememberCurrent, elementPlace, aim, invalidateFeedbackLease]);
  const seekTo = useCallback(
    (n: number, kind: JumpKind | null, save = true) => {
      invalidateFeedbackLease();
      const el = audio.current;
      if (!el.src) return false;
      const max = Number.isFinite(el.duration)
        ? el.duration
        : state.current.length;
      // A load still on its way takes the place as it is asked for: the server's length may be missing or wrong.
      const waits = pendingSeek.current !== null;
      if (!max && !waits && !(n > el.duration)) return false;
      const target = Math.max(0, Number.isFinite(el.duration) || waits ? n : Math.min(max, n));
      if (kind) rememberCurrent(kind, state.current.track?.id, target);
      moveTo(target);
      // A load still waiting for its saved position takes the newest target.
      if (pendingSeek.current !== null) pendingSeek.current = target;
      setPosition(elementPlace());
      if (save) persist();
      return true;
    },
    [persist, rememberCurrent, elementPlace, moveTo, invalidateFeedbackLease],
  );
  const seek = useCallback((n: number) => seekTo(n, "seek"), [seekTo]);
  // The service's place came after the book was opened, and the listener is still where it opened.
  goToLateRef.current = async (place, newestAt) => {
    const { book, track } = state.current;
    const target = book?.tracks.find((item) => item.id === place.trackId);
    if (!book || !track || !target) return false;
    const opened = unconfirmed.current;
    unconfirmed.current = null;
    if (target.id !== track.id)
      void playRef.current(book, target, place.position, !audio.current.paused, false, null, undefined, false, undefined, false).catch(() => {});
    else if (!seekTo(place.position, null, false)) {
      unconfirmed.current = opened;
      return false;
    }
    const taken = { ...place, updatedAt: progressClock(book.recordingId, Math.max(Date.now(), newestAt + 1), book.progress?.updatedAt) };
    lastSave.current = Date.now();
    onProgressRef.current(taken);
    audio.current.noteNativeProgress?.(taken.updatedAt);
    await saveProgress(taken, opened?.recordingId === book.recordingId ? keepOtherPlace(book, opened.savedAt, taken) : undefined);
    return true;
  };
  const performSkip = useCallback(
    (n: number, recordingId: string) => {
      const { book, track } = state.current;
      if (!book || !track || book.recordingId !== recordingId) return;
      const wanted = wantedPlace(short.current, generation.current);
      // The server's length does not reach the held place either: where the file ends is unknown, so stay in it. A place
      // only just past the browser's length (saved by another browser) is the file's end: the skip goes to the next file.
      if (wanted !== null && n > 0 && !(track.duration > wanted) && wanted - short.current!.target > SAME_PLACE) {
        seekTo(wanted + n, "skip");
        return;
      }
      const target = relativeSeekTarget(
        book.tracks.map((track) => ({
          ...track,
          duration: knownDurations.current.get(track.id) || track.duration,
        })),
        track.id,
        pendingSeek.current ?? elementPlace(),
        n,
        // Past the browser's length, the file is at least as long as the place in it.
        wanted === null ? audio.current.duration : Math.max(track.duration, wanted),
      );
      if (!target) return;
      if (target.track.id === track.id) seekTo(target.position, "skip");
      else
        return playRef.current(
          book,
          book.tracks.find((t) => t.id === target.track.id),
          target.position,
          !audio.current.paused,
          false,
          "skip",
        );
    },
    [seekTo, elementPlace],
  );
  const skip = useCallback((n: number) => {
    invalidateFeedbackLease();
    const recordingId = state.current.book?.recordingId;
    if (!recordingId) return;
    const running = pendingSkips.current;
    const work = running ? running.then(() => performSkip(n, recordingId)) : performSkip(n, recordingId);
    if (!work) return;
    const queued = work.catch(() => notifyRef.current?.("Could not skip playback."));
    pendingSkips.current = queued;
    void queued.finally(() => { if (pendingSkips.current === queued) pendingSkips.current = null; });
  }, [performSkip, invalidateFeedbackLease]);
  const seekTrack = useCallback(
    (trackId: string, position: number): SeekTarget | null => {
      const { book, track } = state.current;
      if (!book) return null;
      if (track?.id === trackId) {
        if (!seek(position)) return null;
        return { recordingId: book.recordingId, trackId, position: wantedPlace(short.current, generation.current) ?? audio.current.currentTime, done: Promise.resolve() };
      }
      const target = book.tracks.find((track) => track.id === trackId);
      if (!target) return null;
      const done = playRef.current(book, target, position, !audio.current.paused, false, "seek").catch(() => {});
      return { recordingId: book.recordingId, trackId, position, done };
    },
    [seek],
  );
  const seekBook = useCallback(
    (position: number): SeekTarget | null => {
      const { book, track, length } = state.current;
      if (!book || !track) return null;
      const target = absoluteSeekTarget(
        book.tracks.map((item) => ({
          ...item,
          duration:
            knownDurations.current.get(item.id) ||
            (item.id === track.id ? length : item.duration),
        })),
        position,
      );
      return target ? seekTrack(target.track.id, target.position) : null;
    },
    [seekTrack],
  );
  // The entry leaves the history only after the position was restored; any
  // other outcome keeps it, so a failed undo can be tried again.
  const restoreJump = useCallback((chosen?: PositionEntry) => {
    const { book } = state.current;
    if (!book || undoing.current) return;
    undoing.current = true;
    const held = () => state.current.book
      ? { recordingId: state.current.book.recordingId, trackId: state.current.track?.id }
      : null;
    void (async () => {
      await Promise.all([...pendingJumps.current]);
      const entry = chosen ?? await peekPositionHistory(book.recordingId);
      if (!entry) return;
      const plan = planUndo(entry, {
        recordingId: book.recordingId,
        trackIds: book.tracks.map((track) => track.id),
        current: held(),
        hasSource: !!audio.current.src,
      });
      const target = book.tracks.find((track) => track.id === entry.trackId);
      let done = false;
      if (plan.action === "seek") done = seekTo(entry.position, null);
      else if (plan.action === "play" && target) {
        await playRef.current(book, target, entry.position, !audio.current.paused, false, null, undefined, true);
        done = restored(entry, book.recordingId, held());
      }
      if (done) await forgetPositionHistory(book.recordingId, entry);
      // Switching recordings meanwhile is the user's own move, not a failure.
      else if (!(plan.action === "keep" && plan.reason === "recording-changed"))
        notifyRef.current?.("Could not undo the playback jump.");
    })().catch(() => notifyRef.current?.("Could not undo the playback jump."))
      .finally(() => { undoing.current = false; });
  }, [seekTo]);
  const undoJump = useCallback(() => restoreJump(), [restoreJump]);
  // A paused player picks up a newer place saved on another device (#773): it reads the server's place for the loaded
  // recording, and moves there, recording the place it leaves as a jump, when catchUpDecision says so. A playing
  // player is never moved. `resume` plays on from the new place when the move loads another track; on the same track
  // the caller plays. "superseded": a pause, another load or a newer check came meanwhile, so nothing more is done.
  const catchUpRequests = useRef(0);
  const catchUp = useCallback(async (resume: boolean): Promise<"stayed" | "moved" | "loaded" | "superseded"> => {
    const { book } = state.current;
    const el = audio.current;
    if (!book || !el.src || !el.paused) return "stayed";
    const id = ++catchUpRequests.current;
    const requests = playRequests.current;
    const live = () =>
      id === catchUpRequests.current && requests === playRequests.current && state.current.book?.recordingId === book.recordingId;
    const server = await serverProgressOf(book.recordingId, CATCH_UP_TIMEOUT_MS);
    if (!live()) return "superseded";
    if (server === undefined) return "stayed";
    const saved = await localDB.progress.get(book.recordingId).catch(() => undefined);
    if (!live()) return "superseded";
    const place = currentPosition();
    if (!place) return "stayed";
    const decision = catchUpDecision({
      playing: !el.paused,
      recordingId: book.recordingId,
      trackIds: book.tracks.map((item) => item.id),
      place: { trackId: place.track.id, position: place.position },
      savedAt: Math.max(saved?.updatedAt ?? 0, book.progress?.updatedAt ?? 0),
      server,
    });
    if (decision.action === "stay") return "stayed";
    unconfirmed.current = null;
    // The picked-up place is this device's last save now: the next save is stamped after it, and the throttled save
    // of the seek's `timeupdate` does not stamp it again.
    progressClock(book.recordingId, decision.progress.updatedAt);
    lastSave.current = Date.now();
    void keepServerProgress(decision.progress).catch(() => {});
    onProgressRef.current(decision.progress);
    if (decision.trackId === place.track.id) {
      seekTo(decision.position, "device", false);
      return "moved";
    }
    const target = book.tracks.find((item) => item.id === decision.trackId)!;
    await playRef.current(book, target, decision.position, resume, false, "device", undefined, false, undefined, false);
    return "loaded";
  }, [currentPosition, seekTo, progressClock]);
  /** A resume from a pause (play button, keyboard, Media Session play): first the check above, at most ~1.5 s. */
  const resumeFromPause = useCallback(() => {
    invalidateFeedbackLease();
    const el = audio.current;
    if (!el.src) return;
    // Another book was asked for last and is still on its way: this press comes after it, so that load is dropped.
    const own = state.current.book?.recordingId;
    if (own && asked.current && asked.current !== own) {
      asked.current = own;
      setAskedRecordingId(own);
      ++playRequests.current;
      setError(null);
    }
    if (!el.paused) return;
    setError(null);
    const requests = playRequests.current;
    let spinning = false;
    const spinner = setTimeout(() => { spinning = true; setLoading(true); }, 150);
    void catchUp(true).then((outcome) => {
      clearTimeout(spinner);
      if (spinning && outcome !== "loaded") setLoading(false);
      if (outcome === "superseded" || outcome === "loaded") return;
      if (playRequests.current !== requests || !el.paused) return;
      const { book, track } = state.current;
      if (book && track) void playRef.current(book, track, pendingSeek.current ?? elementPlace());
    });
  }, [catchUp, elementPlace, invalidateFeedbackLease]);
  const toggle = useCallback(() => {
    invalidateFeedbackLease();
    const el = audio.current;
    if (!el.src) return;
    if (el.paused) resumeFromPause();
    else {
      ++pauses.current;
      ++playRequests.current;
      el.pause();
    }
  }, [resumeFromPause, invalidateFeedbackLease]);
  const resume = useCallback(() => {
    const el = audio.current;
    const { book, track } = state.current;
    // A load that failed can leave the element unpaused with nothing on its way.
    if (error && el.src && !el.paused && !playing && !loading && book && track) {
      invalidateFeedbackLease();
      void playRef.current(book, track, pendingSeek.current ?? elementPlace());
    } else resumeFromPause();
  }, [error, playing, loading, resumeFromPause, elementPlace, invalidateFeedbackLease]);
  const pause = useCallback(() => {
    invalidateFeedbackLease();
    ++pauses.current;
    ++playRequests.current;
    audio.current.pause();
    setLoading(false);
  }, [invalidateFeedbackLease]);
  const checkpointForUpdate = useCallback(async () => {
    invalidateFeedbackLease();
    ++pauses.current;
    ++playRequests.current;
    const el = audio.current;
    const owner = userId(), token = getAuthToken(), origin = getServerOrigin();
    await checkpointPlaybackForUpdate(el, persist, () => !!(state.current.book && state.current.track), checkpointReady.current,
      () => userId() === owner && getAuthToken() === token && getServerOrigin() === origin, () => {
        const { book, track } = state.current;
        if (!book || !track) return;
        const preserve = () => {
          const { db } = accountDatabase();
          const known = book.progress?.recordingId === book.recordingId ? book.progress : undefined;
          return db.transaction("rw", db.progress, () => preserveSavedPlaybackPosition(known,
            () => db.progress.get(book.recordingId), (value) => db.progress.put({ ...value, pending: false })));
        };
        // Nothing to save, and waiting would not change that: the place stored here stays, and so does the server's.
        if (standsUnconfirmed()) return preserve();
        return checkpointFailedPlayback(failedLoad.current,
          installedPlayback(el, book.recordingId, track.id), pendingSeek.current, preserve);
      });
    setPlaying(false);
    setLoading(false);
  }, [persist, invalidateFeedbackLease, standsUnconfirmed]);
  const suspendForFeedback = useCallback(async (): Promise<(() => void) | null> => {
    const el = audio.current;
    if (feedbackLease.current?.pending) throw new Error("The audiobook is still pausing. Try voice feedback again in a moment.");
    if (loading) throw new Error("The audiobook is still starting. Try voice feedback again in a moment.");
    if (!el.src) return null;
    const alreadyPaused = el.paused;
    const existing = feedbackLease.current;
    if (alreadyPaused && existing && !existing.invalid) {
      existing.pending = true;
      try {
        const confirmed = el.pauseForFeedback ? await el.pauseForFeedback() : el.paused;
        if (!confirmed || existing.invalid || feedbackLease.current !== existing || !el.paused)
          throw new Error("The audiobook changed while it was pausing. Try voice feedback again.");
        return null;
      } finally { existing.pending = false; }
    }
    const { book: currentBook, track: currentTrack } = state.current;
    if (!currentBook || !currentTrack) throw new Error("The audiobook is still starting. Try voice feedback again in a moment.");
    invalidateFeedbackLease();
    const lease = { id: Symbol("feedback-pause"), invalid: false, pending: true };
    feedbackLease.current = lease;
    ++pauses.current;
    const request = ++playRequests.current;
    const loadGeneration = generation.current;
    setLoading(false);
    let confirmed = false;
    try {
      confirmed = el.pauseForFeedback ? await el.pauseForFeedback() : (el.pause(), el.paused);
    } catch (error) {
      if (feedbackLease.current === lease) feedbackLease.current = null;
      throw Object.assign(new Error("The audiobook could not pause. Try voice feedback again."), { cause: error });
    }
    if (!confirmed || lease.invalid || feedbackLease.current !== lease || playRequests.current !== request || generation.current !== loadGeneration || !el.paused) {
      if (feedbackLease.current === lease) feedbackLease.current = null;
      throw new Error("The audiobook changed while it was pausing. Try voice feedback again.");
    }
    lease.pending = false;
    if (alreadyPaused) return () => { if (feedbackLease.current === lease) feedbackLease.current = null; };
    const before: FeedbackPlaybackState = {
      request, generation: loadGeneration, recordingId: currentBook.recordingId, trackId: currentTrack.id,
      position: elementPlace(), paused: true, visible: true, sleepExpired: false,
    };
    return () => {
      if (feedbackLease.current !== lease) return;
      feedbackLease.current = null;
      const current: FeedbackPlaybackState = {
        request: playRequests.current, generation: generation.current, recordingId: state.current.book?.recordingId ?? "",
        trackId: state.current.track?.id ?? "", position: elementPlace(), paused: el.paused,
        visible: document.visibilityState === "visible", sleepExpired: timer.current?.kind === "clock" && timer.current.deadline <= Date.now(),
      };
      if (!lease.invalid && mayRestoreFeedbackPlayback(before, current)) {
        const resume = el.resumeAfterFeedback ? el.resumeAfterFeedback() : el.play();
        void resume.catch(() => notifyRef.current?.("Press play to resume your audiobook."));
      }
    };
  }, [elementPlace, invalidateFeedbackLease, loading]);
  const setPlaybackSource = useCallback(
    async (choice: PlaybackSourceChoice) => {
      const { book, track } = state.current;
      if (!book || !track) return;
      await setPreferredSource(book.recordingId, choice);
      // The user picked a source: try it instead of the remembered outage.
      failures.clear();
      await playRef.current(
        book,
        track,
        pendingSeek.current ?? elementPlace(),
        !audio.current.paused,
        true,
        "source",
      );
    },
    [failures, elementPlace],
  );
  useEffect(() => {
    const el = audio.current;
    el.setPreload("metadata");
    const rawEl = el instanceof WebAudioBackend ? el.element : null;
    // Every seek of the element, the player's or one made on the element itself (the live checks seek it so), is
    // the place a held load's seek now waits for (#730). Kept held, the load's old target stayed the place: a paused
    // seek left the reader on the held passage, or the landing sought back to it. The write is caught here, not at
    // `seeking`: Firefox already reports a device copy's short landing there (src/seek-landing.ts).
    if (rawEl) {
      Object.defineProperty(rawEl, "currentTime", {
        configurable: true,
        get: () => Reflect.get(HTMLMediaElement.prototype, "currentTime", rawEl) as number,
        set: (value: number) => {
          // Before `loadedmetadata` the load's seek to its saved place is still to come (#730 second round): the live
          // check seeks right after Read opens, while a TorBox stream's metadata is on its way. That seek is then the
          // place the load seeks to; kept apart, `loaded` sought back to the saved place over it.
          const sought = Number(value);
          armChapter(sought);
          pendingSeek.current = pendingSought(pendingSeek.current, sought);
          landing.current = landingSought(landing.current, generation.current, sought, Date.now());
          short.current = shortSought(short.current, generation.current, sought);
          Reflect.set(HTMLMediaElement.prototype, "currentTime", value, rawEl);
        },
      });
    }
    const liveLoad = () => {
      const load = streamLoad.current;
      return load && load.generation === generation.current ? load : null;
    };
    const watchdog = stallWatchdog(
      stallHandler({
        load: liveLoad,
        read: () => ({
          generation: generation.current,
          currentTime: el.currentTime,
          readyState: el.readyState,
          paused: el.paused,
        }),
        recover: (stillNeeded) => {
          // A live stream load with a device copy may switch to it; anything
          // else has no copy to switch to, so a confirmed outage surfaces the
          // stall as an error instead of leaving it silent.
          const load = liveLoad();
          return load?.deviceCopy ? recoverOnDevice(stillNeeded) : stalledStream(stillNeeded);
        },
        rearm: () => stalling(),
      }),
    );
    stall.current = watchdog;
    const positionState = () => {
      const report = mediaPositionState(el);
      if (report) el.setPositionState(report);
    };
    // Confirms a load's seek where the element landed; Firefox can land it short (src/seek-landing.ts).
    let landingCheck: ReturnType<typeof setTimeout> | undefined;
    const checkLanding = () => {
      const step = landingStep(landing.current, {
        generation: generation.current,
        seeking: el.seeking,
        currentTime: el.currentTime,
        covers: (target) => el.isBuffered(target),
        now: Date.now(),
      });
      if (step.action === "reseek") {
        landing.current = { ...landing.current!, tries: landing.current!.tries + 1 };
        el.seek(step.target);
      } else if (step.action === "none" || step.action === "done") {
        landing.current = null;
        if (saveWhenSeekLands.current && !el.seeking) persist();
      }
      else if (step.recheck && landingCheck === undefined)
        landingCheck = setTimeout(() => {
          landingCheck = undefined;
          checkLanding();
        }, LANDING_RECHECK_MS);
    };
    let warmedTrack: string | undefined;
    const time = () => {
      checkLanding();
      // The Android player reports a longer length without an event of its own.
      lengthened();
      // A seek past the browser's length while playing: not every browser says `playing` again after it.
      if (short.current && !el.paused && el.currentTime > short.current.target + 0.5) leaveWanted();
      // A timeupdate may arrive a fraction of a second into the next chapter.
      // Return to its first word before the pause is saved, without recording a jump.
      const boundary = timer.current?.kind === "chapter" ? timer.current.stopAt : null;
      if (boundary !== null && !el.ended &&
          !el.seeking && pendingSeek.current === null && el.currentTime >= boundary) {
        el.pause();
        clearSleep();
        el.seek(boundary);
      }
      const { book, track } = state.current;
      const remaining = (el.duration - el.currentTime) / el.playbackRate;
      if (remaining > 4) warmedTrack = undefined;
      if (book && track && warmedTrack !== track.id && !el.paused && !el.seeking && pendingSeek.current === null &&
          remaining > 0 && remaining <= 2.5 && !failures.recent() && navigator.onLine) {
        const at = book.tracks.findIndex((entry) => entry.id === track.id);
        const following = at >= 0 ? book.tracks[at + 1] : undefined;
        if (following && continuesAtBoundary(timer.current, !!following.chapters?.[0]?.continuesPrevious, Date.now() + remaining * 1000)) {
          warmedTrack = track.id;
          warmNextSources(book, following);
        }
      }
      setPosition(elementPlace());
      if (Date.now() - lastSave.current > 5000) persist();
      positionState();
    };
    const readLength = () => {
      if (
        state.current.track &&
        Number.isFinite(el.duration) &&
        el.duration > 0
      )
        knownDurations.current.set(state.current.track.id, el.duration);
      setLength(
        Number.isFinite(el.duration) ? el.duration : state.current.length,
      );
    };
    const loaded = () => {
      failedLoad.current = null;
      short.current = null;
      const wanted = pendingSeek.current;
      const cut = wanted !== null && reach(wanted, el.duration).cut;
      if (!cut) readLength();
      if (wanted !== null) {
        const target = Math.min(
          wanted,
          Math.max(0, el.duration - 0.1),
        );
        // Cleared before the write, which is the load's own seek and not one that replaces it.
        pendingSeek.current = null;
        el.seek(target);
        landing.current = { generation: generation.current, target, tries: 0, since: Date.now() };
        if (cut) short.current = { generation: generation.current, wanted, target };
      }
      const switched = sourceSwitch.current;
      sourceSwitch.current = null;
      if (switched && state.current.book?.recordingId === switched.recordingId &&
          state.current.track?.id === switched.entry.trackId && elementPlace() !== switched.entry.position) {
        rememberPosition(switched.recordingId, switched.entry);
        persistAfterLoad.current = true;
      }
      setLoading(false);
      if (streamLoad.current) failures.clear();
      if (!objectUrl.current) noticedFor.current = null;
      if (el.paused || persistAfterLoad.current) persist();
      persistAfterLoad.current = false;
    };
    // The browser read a longer length than it first said: a place it cut is within reach now.
    const lengthened = () => {
      const held = short.current;
      if (!held || !coversWanted(held, { generation: generation.current, length: el.duration, currentTime: el.currentTime })) return;
      short.current = null;
      readLength();
      const target = Math.min(held.wanted, Math.max(0, el.duration - 0.1));
      el.seek(target);
      landing.current = { generation: generation.current, target, tries: 0, since: Date.now() };
      setPosition(target);
      if (!held.left) return;
      if (held.left.entry) void forgetPositionHistory(held.left.recordingId, held.left.entry).catch(() => {});
      persist();
    };
    // Playback goes on from where the browser's length cut the place: that place is left, as by any other jump.
    const leaveWanted = () => {
      const { book, track } = state.current;
      const wanted = wantedPlace(short.current, generation.current);
      if (wanted === null || !book || !track) return;
      const { target } = short.current!;
      const entry: PositionEntry | null = wanted - target > SAME_PLACE ? { trackId: track.id, position: wanted, timestamp: Date.now(), kind: "play" } : null;
      if (entry) rememberPosition(book.recordingId, entry);
      short.current = { ...short.current!, left: { recordingId: book.recordingId, entry } };
      readLength();
      setPosition(elementPlace());
    };
    const started = () => {
      leaveWanted();
      invalidateFeedbackLease();
      watchdog.cancel();
      if (streamLoad.current) failures.clear();
      setPlaying(true);
      setLoading(false);
      el.setPlaybackState("playing");
    };
    const paused = () => {
      watchdog.cancel();
      setPlaying(false);
      el.setPlaybackState("paused");
      persist();
    };
    const ended = () => {
      leaveWanted();
      watchdog.cancel();
      persist();
      const { book, track } = state.current;
      if (!book || !track) return;
      const index = book.tracks.findIndex((t) => t.id === track.id);
      // Edited chapters may run across files. A repeated title alone is not enough to tell.
      const continues = book.tracks[index + 1]?.chapters?.[0]?.continuesPrevious;
      const stop = timer.current?.kind === "chapter" && !continues;
      if (stop) clearSleep();
      // Leave the next file ready to resume instead of replaying the finished one.
      if (index < book.tracks.length - 1) next({ automatic: true, autoplay: !stop });
      else {
        void api(`/library/${book.id}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "finished" }),
        }).catch(() => {});
        window.dispatchEvent(new Event("sonder:library-changed"));
      }
    };
    const failed = () => {
      watchdog.cancel();
      const load = streamLoad.current;
      if (!el.src || load?.generation !== generation.current) {
        failedLoad.current = pendingItem();
        return failLoad();
      }
      void recoverAfterError().then((recovered) => {
        if (!recovered && load.generation === generation.current) {
          watchdog.cancel();
          failLoad();
        }
      });
    };
    // A stream that neither plays nor fails never raises `error`, so after a
    // while the same connection check as for a failed load decides.
    const stalling = () => {
      if (el.src && !el.paused) watchdog.arm();
    };
    // What a surfaced failure does: the load is abandoned and the element is
    // stuck where the seek or buffer underrun left it.
    const failLoad = () => {
      // The load is abandoned: its source switch must not apply to a later one.
      sourceSwitch.current = null;
      landing.current = null;
      setLoading(false);
      setPlaying(false);
      if (el.src)
        setError(
          navigator.onLine
            ? "The audio source is unavailable. Please try again."
            : "This chapter isn’t downloaded on this device.",
        );
    };
    // A stalled stream with no device copy to switch to (an automatic stream
    // would have used a complete download at load time): a confirmed outage
    // means its bytes will never arrive, so surface the stall instead of
    // leaving the position stuck and silent. A reachable server only waits,
    // probed again on the next stall.
    const stalledStream = (stillNeeded: () => boolean) =>
      isTransportFailure(el.src).then((unreachable) => {
        // stillNeeded is generation-aware: a load that started while the
        // probe was in flight is a different stall and keeps no result of
        // this one.
        if (!unreachable || !stillNeeded()) return false;
        // Quiesce: a stalled, unpaused element keeps firing `waiting`, and
        // each event would re-arm the watchdog into probing the dead server
        // over and over while the error is shown.
        watchdog.cancel();
        el.pause();
        failedLoad.current = pendingItem();
        failLoad();
        return true;
      });
    const waiting = () => {
      setLoading(true);
      stalling();
    };
    const seeked = () => {
      watchdog.cancel();
      checkLanding();
      if (!rawEl) armChapter(el.currentTime);
      setPosition(elementPlace());
    };
    // An external controller's seek is newer than a load's held target and any optimistic UI seek.
    // Clear both before `seeked` can retry the old landing, and save the actual place even when paused.
    // A jump from headphones or the lock screen leaves an entry in Position history, as `skip` does.
    const externalSeek = (jumpedFrom?: number) => {
      const { book, track } = state.current;
      // The service knows only where its player stood, not a place held past its length.
      const left = jumpedFrom === undefined ? undefined : wantedPlace(short.current, generation.current) ?? jumpedFrom;
      if (left !== undefined && book && track && left !== el.currentTime)
        rememberPosition(book.recordingId, { trackId: track.id, position: left, timestamp: Date.now(), kind: "skip" });
      failedLoad.current = null;
      invalidateFeedbackLease();
      pendingSeek.current = null;
      landing.current = null;
      short.current = null;
      if (landingCheck !== undefined) clearTimeout(landingCheck);
      landingCheck = undefined;
      setPosition(el.currentTime);
      persist();
    };
    const ready = () => setLoading(false);
    const pagehide = () => {
      invalidateFeedbackLease();
      persist();
      // A speed write still in flight when the page goes is started again (#848).
      void speeds.rewritePending();
    };
    // Back in view while paused: the place another device saved since shows before play is pressed (#773).
    const visible = () => {
      if (document.visibilityState !== "visible") invalidateFeedbackLease();
      if (document.visibilityState === "visible") {
        void (el.refreshNativeStatus?.() ?? Promise.resolve()).catch(() => {})
          .then(() => restoreNativeCheckpoint())
          .catch(() => {}).then(() => catchUp(false));
      }
    };
    const online = () => {
      failures.clear();
      void syncProgress().catch(() => {});
    };
    const keydown = (event: KeyboardEvent) => {
      const action = playbackKeyAction({
        key: event.key,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        defaultPrevented: event.defaultPrevented,
        ...keyEventContext(event),
        canPlay: !!(state.current.book && state.current.track),
        canSeek: !!(state.current.book && state.current.track),
      });
      if (!action) return;
      event.preventDefault();
      if (action.type === "toggle") toggle();
      else skip(action.seconds);
    };
    const mediaSource = (event: MessageEvent) => {
      const data = event.data;
      if (
        event.source !== navigator.serviceWorker.controller ||
        data?.type !== "sonder:media-source"
      )
        return;
      const shown = reportedSource({
        from: "worker",
        source: data.source,
        currentLoad: data.trackId === state.current.track?.id,
        playingDeviceCopy: !!objectUrl.current,
      });
      if (shown === null) return;
      setSource(shown);
      sourceReportedFor.current = generation.current;
    };
    const unsubs = [
      el.on("timeupdate", time),
      el.on("ratechange", positionState),
      el.on("loadedmetadata", loaded),
      el.on("durationchange", lengthened),
      el.on("playing", started),
      el.on("pause", paused),
      el.on("ended", ended),
      el.on("error", failed),
      el.on("waiting", waiting),
      el.on("stalled", stalling),
      ...(el.onExternalSeek ? [el.onExternalSeek(externalSeek)] : []),
      ...(el.onExternalJump ? [el.onExternalJump(skip)] : []),
      ...(el.onExternalPlaybackIntent ? [el.onExternalPlaybackIntent(invalidateFeedbackLease)] : []),
      el.on("seeked", seeked),
      // More of a device copy read: a load's seek that landed short of it can now land.
      el.on("progress", checkLanding),
      el.on("canplay", ready),
      el.on("sleepended", () => {
        invalidateFeedbackLease();
        // Let the ended handler prepare the following file without starting it.
        if (timer.current?.kind !== "chapter" || !el.ended) clearSleep();
      }),
    ];
    window.addEventListener("pagehide", pagehide);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", online);
    window.addEventListener("keydown", keydown);
    navigator.serviceWorker?.addEventListener("message", mediaSource);
    el.setActionHandlers({
      // Lock screen and headphones: the same check before resuming as the play button (#773).
      play: () => resumeFromPause(),
      pause: () => { invalidateFeedbackLease(); el.pause(); },
      seekbackward: () => skip(-30),
      seekforward: () => skip(30),
      previoustrack: () => skip(-30),
      nexttrack: () => skip(30),
      seekto: (seekTime) => seek(seekTime),
    });
    return () => {
      el.pause();
      for (const off of unsubs) off();
      if (rawEl) delete (rawEl as { currentTime?: number }).currentTime;
      clearTimeout(landingCheck);
      watchdog.cancel();
      stall.current = null;
      window.removeEventListener("pagehide", pagehide);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", online);
      window.removeEventListener("keydown", keydown);
      navigator.serviceWorker?.removeEventListener("message", mediaSource);
    };
  }, [armChapter, clearSleep, persist, next, previous, skip, seek, toggle, recoverOnDevice, recoverAfterError, pendingItem, failures, rememberPosition, catchUp, resumeFromPause, restoreNativeCheckpoint, speeds, invalidateFeedbackLease]);
  const speedTarget = book?.recordingId ?? fallback?.recordingId;
  useEffect(() => {
    // Shows the fallback book's speed before playback and follows a changed
    // default for recordings that have no speed of their own.
    let live = true;
    void speedFor(speedTarget).then((n) => {
      if (live) applyRate(n);
    });
    return () => {
      live = false;
    };
  }, [speedTarget, preferredSpeed, speedFor, applyRate]);
  useEffect(() => {
    let idleSince = Date.now();
    let lastShown = -1;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const now = Date.now();
      const current = timer.current;
      let remaining: number | null = null;
      if (current?.kind === "clock") {
        remaining = (current.deadline - now) / 1000;
        if (remaining <= 0) {
          invalidateFeedbackLease();
          audio.current.pause();
          clearSleep();
          remaining = null;
        } else {
          const shown = Math.ceil(remaining);
          if (shown !== lastShown) { lastShown = shown; setSleepState(shown); }
        }
      } else if (current?.kind === "chapter" && webFade && sleepFadeRef.current) {
        const { book, track } = state.current;
        const plan = book && track ? chapterSleepPlan(book.tracks, track.id, pendingSeek.current ?? elementPlace()) : null;
        if (plan) remaining = plan.remaining / Math.max(0.01, audio.current.playbackRate);
      }
      if (current) idleSince = now;
      const transitioning = webFade?.update(current && sleepFadeRef.current && remaining !== null
        ? fadeTarget(remaining, sleepFadeWindow.current) : 1, now) ?? false;
      if (!timer.current && now - idleSince >= 600) return;
      const fading = webFade && current && sleepFadeRef.current && remaining !== null &&
        remaining <= sleepFadeWindow.current + 1;
      const interval = !current || fading || transitioning ? 100 : 1000;
      timeout = setTimeout(tick, current?.kind === "clock" && remaining !== null
        ? Math.min(interval, Math.max(1, remaining * 1000)) : interval);
    };
    tick();
    return () => clearTimeout(timeout);
  }, [clearSleep, elementPlace, sleep === null, webFade, invalidateFeedbackLease]);
  useEffect(() => () => {
    if (timer.current) audio.current.setNativeSleep?.(null);
    webFade?.restore();
  }, [webFade]);
  const setSpeed = (value: number, recordingId?: string) => {
    invalidateFeedbackLease();
    const n = clampSpeed(value);
    if (n === null) return;
    const target = (state.current.book ?? fallbackRef.current)?.recordingId;
    const id = recordingId ?? target;
    if (id === target) applyRate(n);
    if (!id) setDeviceSpeed(n);
    void speeds.remember(id, n);
    setSpeedRevision((revision) => revision + 1);
  };
  const resetSpeed = async (recordingId: string) => {
    invalidateFeedbackLease();
    // The value in memory changes at once; the delete is awaited so the reset
    // counts as done only when the device's database has it (#848).
    const forgotten = speeds.forget(recordingId);
    if (recordingId === (state.current.book ?? fallbackRef.current)?.recordingId)
      void speedFor(recordingId).then(applyRate);
    setSpeedRevision((revision) => revision + 1);
    await forgotten;
  };
  const setSleep = (minutes: SleepChoice) => {
    invalidateFeedbackLease();
    if (minutes === null) return clearSleep();
    if (minutes === "chapter") {
      timer.current = { kind: "chapter", stopAt: null };
      const { book, track } = state.current;
      const plan = book && track ? chapterSleepPlan(book.tracks, track.id, pendingSeek.current ?? elementPlace()) : null;
      sleepFadeWindow.current = fadeWindow(plan ? plan.remaining / Math.max(0.01, audio.current.playbackRate) : 30);
      armChapter(pendingSeek.current ?? elementPlace());
      setSleepState("chapter");
      return;
    }
    timer.current = { kind: "clock", deadline: Date.now() + minutes * 60000 };
    sleepFadeWindow.current = fadeWindow(minutes * 60);
    syncNativeSleep();
    setSleepState(minutes * 60);
  };
  const setSleepFade = (enabled: boolean) => {
    invalidateFeedbackLease();
    sleepFadeRef.current = enabled;
    setSleepFadeState(enabled);
    try { localStorage.setItem(userStorageKey("sonder-sleep-fade"), enabled ? "on" : "off"); } catch { /* In-memory choice still applies. */ }
    syncNativeSleep();
  };
  const playFromPage: PlayerState["play"] = (book, track, start, options) => play(book, track, start, true, false, options?.kind === undefined ? "play" : options.kind, options?.previous, options?.saveAfterLoad ?? false, options?.onRecord);
  const commands = useRef({ play: playFromPage, toggle, resume });
  useLayoutEffect(() => {
    commands.current = { play: playFromPage, toggle, resume };
  });
  const transport = useMemo<Transport>(() => ({
    book, playing, loading,
    play: (...args) => commands.current.play(...args),
    toggle: () => commands.current.toggle(),
    resume: () => commands.current.resume(),
  }), [book, playing, loading]);
  return (
    <TransportContext.Provider value={transport}>
    <Context.Provider
      value={{
        book,
        track,
        playing,
        loading,
        position,
        length,
        speed,
        defaultSpeed: resolveSpeed({ preferred: preferredSpeed, legacy: deviceSpeed }),
        deviceSpeed,
        speedOf: speedFor,
        ownSpeedOf: speeds.own,
        speedRecordingId: speedTarget,
        speedRevision,
        sleep,
        sleepFade,
        error,
        askedRecordingId,
        source,
        play: playFromPage,
        prepare: (book)=>play(book,undefined,0,false),
        toggle,
        resume,
        pause,
        checkpointForUpdate,
        suspendForFeedback,
        canRecordFeedback: () => audio.current.paused && !feedbackLease.current?.invalid && !feedbackLease.current?.pending,
        setPlaybackSource,
        seek,
        seekTrack,
        seekBook,
        skip,
        canUndoJump: !!book && history?.recordingId === book.recordingId && history.entries.length > 0,
        positionHistory: book && history?.recordingId === book.recordingId ? history.entries : [],
        undoJump,
        restoreJump,
        setSpeed,
        resetSpeed,
        setSleep,
        setSleepFade,
        next,
        previous,
      }}
    >
      {children}
    </Context.Provider>
    </TransportContext.Provider>
  );
}
export function usePlayer() {
  return useContext(Context);
}
/** The speed a book plays at: live while it is in the player, otherwise its saved speed. */
export function useBookSpeed(book: Pick<Book, "recordingId"> | null | undefined) {
  const p = usePlayer();
  const id = book?.recordingId;
  const live = !id || id === p.book?.recordingId;
  const [saved, setSaved] = useState<{ id: string; speed: number } | null>(null);
  const { speedOf, defaultSpeed, speedRevision } = p;
  useEffect(() => {
    if (live) return;
    let current = true;
    void speedOf(id).then((speed) => {
      if (current) setSaved({ id: id!, speed });
    });
    return () => {
      current = false;
    };
  }, [id, live, speedOf, defaultSpeed, speedRevision]);
  if (live) return p.speed;
  return saved?.id === id ? saved.speed : defaultSpeed;
}
/** Whether a book's recording has a speed of its own on this device (undefined while loading). */
export function useHasOwnSpeed(book: Pick<Book, "recordingId"> | null | undefined) {
  const p = usePlayer();
  const id = book?.recordingId ?? p.speedRecordingId;
  const [own, setOwn] = useState<{ id: string; has: boolean } | null>(null);
  const { ownSpeedOf, speedRevision } = p;
  useEffect(() => {
    if (!id) return;
    let current = true;
    void ownSpeedOf(id).then((speed) => {
      if (current) setOwn({ id, has: speed !== null });
    });
    return () => {
      current = false;
    };
  }, [id, ownSpeedOf, speedRevision]);
  return { recordingId: id, has: own && own.id === id ? own.has : undefined };
}
