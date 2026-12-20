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

/** Pause the confirmed player first, then wait for its actual place to reach local storage. */
export async function checkpointPlaybackForUpdate(
  backend: { src: string; pause(): void; pauseForCheckpoint?(): Promise<void> },
  persist: () => Promise<void> | undefined,
  hasPlayback: () => boolean,
  restoreReady: Promise<void> = Promise.resolve(),
  stillCurrent: () => boolean = () => true,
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
  else if (hasPlayback()) throw new Error("Wait for the playback position to finish updating, then retry.");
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
