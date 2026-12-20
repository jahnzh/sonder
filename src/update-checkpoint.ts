/** Work that must be durable before Android may replace the running app. */
export function createUpdateCheckpointRegistry() {
  const checkpoints = new Set<() => Promise<void>>();
  return {
    register(checkpoint: () => Promise<void>) {
      checkpoints.add(checkpoint);
      return () => { checkpoints.delete(checkpoint); };
    },
    async run() {
      await Promise.all([...checkpoints].map((checkpoint) => checkpoint()));
    },
  };
}

export const readingUpdateCheckpoints = createUpdateCheckpointRegistry();

type PlaybackIdentity = { recordingId: string; trackId: string; loadId: string };

/** A cancelled device-copy lookup advances the play request but leaves the native item in place. */
export function installedPlayback(
  backend: { readonly installedLoadId?: string | null }, recordingId: string, trackId: string,
): PlaybackIdentity | null {
  const loadId = backend.installedLoadId;
  return loadId ? { recordingId, trackId, loadId } : null;
}

function samePlayback(a: PlaybackIdentity, b: PlaybackIdentity) {
  return a.loadId === b.loadId && a.recordingId === b.recordingId && a.trackId === b.trackId;
}

/** A replacement request may cancel recovery without ever replacing the failed native item. */
export async function recoverFailedStream(
  pendingItem: () => PlaybackIdentity | null,
  recover: () => Promise<boolean>,
  remember: (item: PlaybackIdentity) => void,
): Promise<boolean> {
  const failed = pendingItem();
  const recovered = await recover().catch(() => false);
  if (!recovered && failed) {
    const current = pendingItem();
    if (current && samePlayback(failed, current)) remember(failed);
  }
  return recovered;
}

/** An abandoned pre-metadata load has no confirmed position; keep the previous save instead. */
export function checkpointFailedPlayback(
  failed: PlaybackIdentity | null,
  current: PlaybackIdentity | null,
  pendingSeek: number | null,
  preserve: () => Promise<void>,
): Promise<void> | undefined {
  if (!failed || !current || pendingSeek === null || !samePlayback(failed, current)) return;
  return preserve();
}

/** Keep the most recent already-saved place without making the failed load a new playback event. */
export async function preserveSavedPlaybackPosition<P extends { updatedAt: number }>(
  known: P | undefined,
  read: () => Promise<{ updatedAt: number } | undefined>,
  write: (value: P) => Promise<unknown>,
): Promise<void> {
  const stored = await read();
  if (known && (!stored || known.updatedAt > stored.updatedAt)) await write(known);
}

/** Pause the confirmed player first, then wait for its actual place to reach local storage. */
export async function checkpointPlaybackForUpdate(
  backend: { src: string; pause(): void; pauseForCheckpoint?(): Promise<void> },
  persist: () => Promise<void> | undefined,
  hasPlayback: () => boolean,
  restoreReady: Promise<void> = Promise.resolve(),
  stillCurrent: () => boolean = () => true,
  preserveFailed?: () => Promise<void> | undefined,
): Promise<void> {
  // A native checkpoint can still be moving into local progress when the app opens.
  await restoreReady;
  if (!stillCurrent()) throw new Error("Your account changed. Check for updates again.");
  if (!backend.src) {
    if (hasPlayback()) throw new Error("Wait for the playback position to finish loading, then retry.");
    return;
  }
  if (backend.pauseForCheckpoint) await backend.pauseForCheckpoint();
  else backend.pause();
  if (!stillCurrent()) throw new Error("Your account changed. Check for updates again.");
  const saved = persist();
  if (saved) await saved;
  else if (hasPlayback()) {
    const preserved = preserveFailed?.();
    if (preserved) await preserved;
    else throw new Error("Wait for the playback position to finish updating, then retry.");
  }
}

/** Serialize reader place writes and retain failed or still-debounced choices for an explicit checkpoint. */
export function createReaderPlaceCheckpoint<L>(pending: () => L | null, persist: (place: L) => Promise<void>) {
  let tail: Promise<void> = Promise.resolve();
  let failed: L | null = null;
  let sequence = 0;
  const save = (place: L) => {
    const version = ++sequence;
    const writing = tail.catch(() => {}).then(() => persist(place));
    tail = writing;
    void writing.then(
      () => { if (version === sequence) failed = null; },
      () => { if (version === sequence) failed = place; },
    );
    return writing;
  };
  const settled = async () => {
    for (;;) {
      const observed = tail;
      try { await observed; } catch (error) { if (observed === tail) throw error; }
      if (observed === tail) return;
    }
  };
  const checkpoint = async () => {
    let failure: unknown;
    try { await settled(); } catch (error) { failure = error; }
    const place = pending() ?? failed;
    if (place !== null) { await save(place); await settled(); }
    else if (failure) throw failure;
  };
  return { save, checkpoint, settled };
}
