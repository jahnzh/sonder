import { test } from "node:test";
import assert from "node:assert/strict";
import { createReaderFollowing, MANUAL_SAVE_DELAY_MS } from "../src/reader-following";
import { checkpointPlaybackForUpdate, createReaderPlaceCheckpoint, createUpdateCheckpointRegistry } from "../src/update-checkpoint";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test("playback waits for the native pause result and the durable progress write", async () => {
  let finishPause!: () => void, finishWrite!: () => void;
  const calls: string[] = [];
  const backend = { src: "track", pause() { throw new Error("must await native pause"); },
    pauseForCheckpoint: () => { calls.push("pause"); return new Promise<void>((resolve) => { finishPause = resolve; }); } };
  const ready = checkpointPlaybackForUpdate(backend, () => {
    calls.push("save"); return new Promise<void>((resolve) => { finishWrite = resolve; });
  }, () => true).then(() => calls.push("ready"));
  await turn(); assert.deepEqual(calls, ["pause"]);
  finishPause(); await turn(); assert.deepEqual(calls, ["pause", "save"]);
  finishWrite(); await ready; assert.deepEqual(calls, ["pause", "save", "ready"]);
});

test("an unresolved playback position blocks the installer", async () => {
  const backend = { src: "track", pause() {} };
  await assert.rejects(checkpointPlaybackForUpdate(backend, () => undefined, () => true), /position/i);
  await checkpointPlaybackForUpdate({ src: "", pause() {} }, () => undefined, () => false);
});

test("playback checkpoint waits for an in-flight native progress restoration", async () => {
  let finishRestore!: () => void;
  const restored = new Promise<void>((resolve) => { finishRestore = resolve; });
  const calls: string[] = [];
  const backend = { src: "track", pause() { calls.push("pause"); } };
  const pending = checkpointPlaybackForUpdate(backend, async () => { calls.push("save"); }, () => true, restored);
  await turn(); assert.deepEqual(calls, []);
  finishRestore(); await pending;
  assert.deepEqual(calls, ["pause", "save"]);
});

test("a session change while the native pause is pending cannot save into the new account", async () => {
  let finishPause!: () => void;
  let current = true, saved = false;
  const backend = { src: "track", pause() {},
    pauseForCheckpoint: () => new Promise<void>((resolve) => { finishPause = resolve; }) };
  const pending = checkpointPlaybackForUpdate(backend, async () => { saved = true; }, () => true,
    Promise.resolve(), () => current);
  await turn(); current = false; finishPause();
  await assert.rejects(pending, /account changed/i);
  assert.equal(saved, false);
});

test("a pending or held reader place is durably checkpointed before continuing", async () => {
  let timer: (() => void) | undefined;
  const clock = { now: () => 1000, setTimeout: (fn: () => void) => { timer = fn; return 1; }, clearTimeout: () => {} };
  const saved: string[] = [];
  const following = createReaderFollowing<string>({ clock, onManualSave() {}, onRetry() {}, onClearFollowError() {} });
  following.gesture(); following.relocated("the chosen paragraph", true);
  const checkpoint = createReaderPlaceCheckpoint(() => following.pendingManual(), async (place) => { saved.push(place); });
  await checkpoint.checkpoint();
  assert.deepEqual(saved, ["the chosen paragraph"]);
  following.deferredReturn();
  assert.ok(timer); timer!();
  assert.equal(following.pendingManual(), "the chosen paragraph", `the ${MANUAL_SAVE_DELAY_MS}ms save is held`);
  await checkpoint.checkpoint();
  assert.deepEqual(saved, ["the chosen paragraph", "the chosen paragraph"]);
});

test("reader checkpoints await an in-flight write and retry a failed one", async () => {
  let finish!: () => void;
  let fail = false;
  const saved: string[] = [];
  const checkpoint = createReaderPlaceCheckpoint<string>(() => null, async (value) => {
    if (fail) throw new Error("storage unavailable");
    await new Promise<void>((resolve) => { finish = resolve; });
    saved.push(value);
  });
  const pending = checkpoint.save("a place");
  const beforeInstall = checkpoint.checkpoint();
  await turn(); assert.deepEqual(saved, []);
  finish(); await pending; await beforeInstall;
  assert.deepEqual(saved, ["a place"]);
  fail = true;
  await assert.rejects(checkpoint.save("newer"), /storage unavailable/);
  await assert.rejects(checkpoint.checkpoint(), /storage unavailable/);
  fail = false;
  const retry = checkpoint.checkpoint();
  await turn(); finish(); await retry;
  assert.deepEqual(saved, ["a place", "newer"]);
});

test("only registered reading checkpoints are awaited and a failure stops the checkpoint", async () => {
  const checkpoints = createUpdateCheckpointRegistry();
  const calls: string[] = [];
  const release = checkpoints.register(async () => { calls.push("reader"); });
  await checkpoints.run(); assert.deepEqual(calls, ["reader"]);
  release(); await checkpoints.run(); assert.deepEqual(calls, ["reader"]);
  checkpoints.register(async () => { throw new Error("save failed"); });
  await assert.rejects(checkpoints.run(), /save failed/);
});

test("a reader write queued while checkpointing must also finish before installation", async () => {
  const resolvers: Array<() => void> = [];
  const writes: string[] = [];
  const checkpoint = createReaderPlaceCheckpoint<string>(() => null, (place) => new Promise<void>((resolve) => {
    writes.push(place); resolvers.push(resolve);
  }));
  const first = checkpoint.save("first");
  await turn();
  let ready = false;
  const waiting = checkpoint.checkpoint().then(() => { ready = true; });
  const second = checkpoint.save("second");
  resolvers[0]!();
  await turn();
  assert.deepEqual(writes, ["first", "second"]);
  assert.equal(ready, false);
  resolvers[1]!();
  await Promise.all([first, second, waiting]);
  assert.equal(ready, true);
});
