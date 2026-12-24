import { test } from "node:test";
import assert from "node:assert/strict";
import { checkpointFailedPlayback, checkpointPlaybackForUpdate, installedPlayback, preserveSavedPlaybackPosition, recoverFailedStream } from "../src/update-checkpoint.ts";
import {
  NativeAudioBackend,
  type SonderAudioPluginInterface,
  type SonderAudioStatus,
} from "../src/native-audio-backend.ts";

function makeMockPlugin() {
  const calls: { method: string; args?: unknown }[] = [];
  const listeners = new Map<string, Set<(status: SonderAudioStatus) => void>>();
  let removedHandles = 0;

  const plugin: SonderAudioPluginInterface = {
    async load(options) {
      calls.push({ method: "load", args: options });
      return { src: options.url, readyState: 2, paused: true, currentTime: 0, duration: 300 };
    },
    async play() {
      calls.push({ method: "play" });
      return { paused: false, ended: false, readyState: 4 };
    },
    async pause() {
      calls.push({ method: "pause" });
      return { paused: true };
    },
    async pauseForFeedback(options) {
      calls.push({ method: "pauseForFeedback", args: options });
      return { paused: true, feedbackPauseConfirmed: true, feedbackIntentGeneration: options.intentGeneration, seekGeneration: options.seekGeneration, loadId: options.loadId };
    },
    async resumeAfterFeedback(options) {
      calls.push({ method: "resumeAfterFeedback", args: options });
      return { paused: false, feedbackResumeConfirmed: true, feedbackIntentGeneration: options.intentGeneration, seekGeneration: options.seekGeneration, loadId: options.loadId };
    },
    async seek(options) {
      calls.push({ method: "seek", args: options });
      return { currentTime: options.position, seeking: false };
    },
    async setPlaybackRate(options) {
      calls.push({ method: "setPlaybackRate", args: options });
      return { playbackRate: options.rate };
    },
    async setSleep(options) {
      calls.push({ method: "setSleep", args: options });
    },
    async getCheckpoint() { return {}; },
    async clearCheckpoint() {},
    async noteProgress() {},
    async setMetadata(options) {
      calls.push({ method: "setMetadata", args: options });
    },
    async getStatus() {
      calls.push({ method: "getStatus" });
      return { currentTime: 10, duration: 300, paused: false };
    },
    async addListener(eventName, fn) {
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      set.add(fn);
      return {
        remove: async () => {
          removedHandles++;
          set!.delete(fn);
        },
      };
    },
  };

  const emit = (eventName: string, status: SonderAudioStatus) => {
    for (const fn of listeners.get(eventName) ?? []) fn(status);
  };

  return { plugin, calls, emit, getRemovedHandles: () => removedHandles };
}

test("NativeAudioBackend forwards load with Authorization headers, play, pause, seek, and playbackRate", async () => {
  const { plugin, calls } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);

  backend.load({
    url: "https://sonder.pecori.no/api/media/track-1",
    headers: { Authorization: "Bearer secret-tok" },
    mimeType: "audio/mp4",
  });
  await Promise.resolve();

  assert.equal(backend.src, "https://sonder.pecori.no/api/media/track-1");
  const { loadId } = calls[0].args as { loadId?: string };
  assert.ok(loadId);
  assert.deepEqual(calls[0], {
    method: "load",
    args: {
      loadId,
      url: "https://sonder.pecori.no/api/media/track-1",
      headers: { Authorization: "Bearer secret-tok" },
      mimeType: "audio/mp4",
    },
  });

  await backend.play();
  assert.equal(backend.paused, false);
  assert.equal(calls.some((c) => c.method === "play"), true);

  backend.seek(45.5);
  assert.equal(backend.currentTime, 45.5);
  await Promise.resolve();
  assert.deepEqual(
    calls.find((c) => c.method === "seek"),
    { method: "seek", args: { position: 45.5 } },
  );

  backend.setPlaybackRate(1.75);
  assert.equal(backend.playbackRate, 1.75);
  await Promise.resolve();
  assert.deepEqual(
    calls.find((c) => c.method === "setPlaybackRate"),
    { method: "setPlaybackRate", args: { rate: 1.75 } },
  );

  backend.pause();
  assert.equal(backend.paused, true);

  backend.destroy();
});

test("feedback waits for a confirmed native pause and reports a refusal", async () => {
  const { plugin, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  backend.load({ url: "https://example.invalid/audio" });
  await Promise.resolve();
  emit("state", { feedbackIntentGeneration: 1, seekGeneration: 7 });
  await backend.play();
  let finish!: (status: SonderAudioStatus) => void;
  plugin.pauseForFeedback = () => new Promise((resolve) => { finish = resolve; });
  let settled = false;
  const waiting = backend.pauseForFeedback().then((result) => { settled = true; return result; });
  await Promise.resolve();
  assert.equal(settled, false);
  finish({ paused: true, feedbackPauseConfirmed: true, feedbackIntentGeneration: 1, seekGeneration: 7 });
  assert.equal(await waiting, true);
  await backend.play();
  plugin.pauseForFeedback = async () => ({ paused: true, feedbackPauseConfirmed: false });
  assert.equal(await backend.pauseForFeedback(), false);
  assert.equal(backend.paused, false);
  delete plugin.pauseForFeedback;
  await assert.rejects(() => backend.pauseForFeedback(), /needs an update/);
  assert.equal(backend.paused, false);
  backend.destroy();
});

test("a late feedback pause or resume response cannot undo a newer transport command", async () => {
  const { plugin, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  backend.load({ url: "https://example.invalid/audio" });
  await Promise.resolve();
  emit("state", { feedbackIntentGeneration: 1, seekGeneration: 7 });
  await backend.play();
  let finishPause!: (status: SonderAudioStatus) => void;
  plugin.pauseForFeedback = () => new Promise((resolve) => { finishPause = resolve; });
  const pause = backend.pauseForFeedback();
  await backend.play();
  finishPause({ paused: true, feedbackPauseConfirmed: true });
  assert.equal(await pause, false);
  assert.equal(backend.paused, false);
  let finishPlay!: (status: SonderAudioStatus) => void;
  plugin.play = () => new Promise((resolve) => { finishPlay = resolve; });
  const play = backend.play();
  backend.pause();
  await Promise.resolve();
  finishPlay({ paused: false });
  await play;
  assert.equal(backend.paused, true);
  backend.destroy();
});

test("native feedback resume uses the service identity and respects an external no-op pause", async () => {
  const { plugin, emit, calls } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  backend.load({ url: "https://example.invalid/audio" });
  await Promise.resolve();
  emit("state", { feedbackIntentGeneration: 1, seekGeneration: 7 });
  await backend.play();
  assert.equal(await backend.pauseForFeedback(), true);
  let external = 0;
  backend.onExternalPlaybackIntent(() => external++);
  emit("feedbackTransport", { feedbackIntentGeneration: 2 });
  assert.equal(external, 1);
  emit("state", { paused: false, feedbackIntentGeneration: 1, seekGeneration: 7 });
  assert.equal(backend.paused, true, "an older state cannot undo the external intent");
  assert.equal(await backend.resumeAfterFeedback(), false);
  assert.equal(calls.filter((call) => call.method === "resumeAfterFeedback").length, 0);
  assert.equal(backend.paused, true);
  backend.destroy();
});

test("native feedback resume requires the service to confirm the unchanged item and seek", async () => {
  const { plugin, emit, calls } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  backend.load({ url: "https://example.invalid/audio" });
  await Promise.resolve();
  emit("state", { feedbackIntentGeneration: 1, seekGeneration: 7 });
  await backend.play();
  assert.equal(await backend.pauseForFeedback(), true);
  plugin.resumeAfterFeedback = async (options) => ({ paused: true, feedbackResumeConfirmed: false, feedbackIntentGeneration: options.intentGeneration, seekGeneration: options.seekGeneration });
  assert.equal(await backend.resumeAfterFeedback(), false);
  assert.equal(backend.paused, true);
  await backend.play();
  assert.equal(await backend.pauseForFeedback(), true);
  plugin.resumeAfterFeedback = async (options) => {
    calls.push({ method: "resumeAfterFeedback", args: options });
    return { paused: false, feedbackResumeConfirmed: true, feedbackIntentGeneration: options.intentGeneration, seekGeneration: options.seekGeneration };
  };
  assert.equal(await backend.resumeAfterFeedback(), true);
  assert.equal(backend.paused, false);
  assert.equal((calls.find((call) => call.method === "resumeAfterFeedback")?.args as { seekGeneration: number }).seekGeneration, 7);
  backend.destroy();
});

test("feedback confirms a manually requested native pause before recording and never resumes it", async () => {
  const { plugin, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  backend.load({ url: "https://example.invalid/audio" });
  await Promise.resolve();
  emit("state", { feedbackIntentGeneration: 1, seekGeneration: 7 });
  await backend.play();
  plugin.pause = () => new Promise(() => {}); // The optimistic UI pause has not reached the service yet.
  backend.pause();
  let finish!: (status: SonderAudioStatus) => void;
  plugin.pauseForFeedback = () => new Promise((resolve) => { finish = resolve; });
  let settled = false;
  const confirmation = backend.pauseForFeedback().then((value) => { settled = true; return value; });
  await Promise.resolve();
  assert.equal(settled, false);
  finish({ paused: true, feedbackPauseConfirmed: true, feedbackIntentGeneration: 1, seekGeneration: 7 });
  assert.equal(await confirmation, true);
  assert.equal(await backend.resumeAfterFeedback(), false, "a manual pause is never resumed by feedback");
  backend.destroy();
});

test("rechecking the paused service for draft preview keeps the original feedback resume lease", async () => {
  const { plugin, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  backend.load({ url: "https://example.invalid/audio" });
  await Promise.resolve();
  emit("state", { feedbackIntentGeneration: 1, seekGeneration: 7 });
  await backend.play();
  assert.equal(await backend.pauseForFeedback(), true);
  assert.equal(await backend.pauseForFeedback(), true);
  assert.equal(await backend.resumeAfterFeedback(), true);
  backend.destroy();
});

test("NativeAudioBackend propagates timeupdate and ended events and cleans up listeners on destroy", async () => {
  const { plugin, emit, getRemovedHandles } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);

  let ticks = 0;
  let ended = 0;
  const offTick = backend.on("timeupdate", () => ticks++);
  backend.on("ended", () => ended++);

  emit("timeupdate", { currentTime: 12.5, duration: 300, bufferedEnd: 60, paused: false });
  assert.equal(ticks, 1);
  assert.equal(backend.currentTime, 12.5);
  assert.equal(backend.duration, 300);
  assert.equal(backend.isBuffered(30), true);
  assert.equal(backend.isBuffered(90), false);

  offTick();
  emit("timeupdate", { currentTime: 13.0 });
  assert.equal(ticks, 1);

  emit("ended", { currentTime: 300, ended: true, paused: true });
  assert.equal(ended, 1);
  assert.equal(backend.ended, true);

  backend.destroy();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(getRemovedHandles() > 0, "plugin listeners removed on destroy");
});

test("NativeAudioBackend preserves optimistic seek across canplay/state until seeked fires", async () => {
  const { plugin, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);

  backend.load({ url: "https://sonder.pecori.no/api/media/track-2" });
  assert.equal(backend.paused, true);

  backend.seek(90);
  assert.equal(backend.currentTime, 90);
  assert.equal(backend.seeking, true);

  // Stale pre-seek canplay / state / timeupdate must NOT clobber optimistic currentTime or seeking.
  emit("canplay", { currentTime: 0, duration: 300, readyState: 4, seeking: false });
  assert.equal(backend.currentTime, 90);
  assert.equal(backend.seeking, true);

  emit("state", { currentTime: 0.2, duration: 300, seeking: false });
  assert.equal(backend.currentTime, 90);
  assert.equal(backend.seeking, true);

  // Once seeked fires, seeking clears and authoritative position is accepted.
  emit("seeked", { currentTime: 90.1, duration: 300, seeking: false });
  assert.equal(backend.currentTime, 90.1);
  assert.equal(backend.seeking, false);

  // Subsequent load() resets paused to true and clears pending seek.
  await backend.play();
  assert.equal(backend.paused, false);
  backend.load({ url: "https://sonder.pecori.no/api/media/track-3" });
  assert.equal(backend.paused, true);
  assert.equal(backend.seeking, false);

  backend.destroy();
});

test("an earlier seeked event cannot replace the second rapid skip before the app saves", async () => {
  const { plugin, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  const landings: number[] = [];
  backend.on("seeked", () => landings.push(backend.currentTime));

  backend.seek(475);
  backend.seek(505);
  // Media3 reports the first seek after the second tap has already set its target.
  emit("seeked", { currentTime: 475, seeking: false });
  emit("state", { currentTime: 475, seeking: false });
  // Android can emit two seeked events for one seek, notably for a no-op seek.
  emit("seeked", { currentTime: 475, seeking: false });
  assert.equal(backend.currentTime, 505, "a pagehide save still sees the second target");
  assert.equal(backend.seeking, true);
  assert.deepEqual(landings, []);

  emit("seeked", { currentTime: 505, seeking: false });
  assert.equal(backend.currentTime, 505);
  assert.equal(backend.seeking, false);
  assert.deepEqual(landings, [505]);
  backend.destroy();
  await Promise.resolve();
});

test("a late response from an earlier seek cannot undo the latest seek", async () => {
  const { plugin, emit } = makeMockPlugin();
  const completions: ((status: SonderAudioStatus) => void)[] = [];
  plugin.seek = () => new Promise((resolve) => completions.push(resolve));
  const backend = new NativeAudioBackend(plugin);

  backend.seek(40);
  backend.seek(70);
  emit("seeked", { currentTime: 40, seeking: false });
  emit("seeked", { currentTime: 70, seeking: false });
  completions[1]({ currentTime: 70, seeking: false });
  completions[0]({ currentTime: 40, seeking: false });
  await Promise.resolve();
  assert.equal(backend.currentTime, 70);
  assert.equal(backend.seeking, false);
  backend.destroy();
});

test("the final native seek may land short of its requested position", () => {
  const { plugin, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  backend.seek(40);
  backend.seek(70);
  emit("seeked", { currentTime: 40, seeking: false });
  emit("seeked", { currentTime: 67, seeking: false });
  assert.equal(backend.currentTime, 67);
  assert.equal(backend.seeking, false);
  backend.destroy();
});

test("a newer external seek cannot be overwritten by a delayed initial native seek", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { plugin, emit } = makeMockPlugin();
  const ids: string[] = [];
  const requests: { options: { position: number; seekId?: string; seekGeneration?: number }; resolve: (status: SonderAudioStatus) => void }[] = [];
  let nativePosition = 30;
  let nativeGeneration = 7;
  plugin.load = async (options) => {
    ids.push(options.loadId!);
    return { src: options.url, loadId: ids[0], currentTime: 30, seekGeneration: 7, positionSource: "service" };
  };
  plugin.seek = (options) => new Promise((resolve) => requests.push({ options, resolve }));
  plugin.getStatus = async () => ({ loadId: ids[1], currentTime: nativePosition, seeking: false,
    seekGeneration: nativeGeneration, positionSource: "service" });
  const backend = new NativeAudioBackend(plugin);
  try {
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.seek(160);
    await Promise.resolve();
    // A lock-screen seek executes before the queued UI command, but its callback is delayed.
    nativePosition = 95;
    nativeGeneration = 8;
    t.mock.timers.tick(500);
    await Promise.resolve();
    for (const request of requests) {
      const accepted = request.options.seekGeneration === undefined || request.options.seekGeneration === nativeGeneration;
      if (accepted) nativePosition = request.options.position;
      request.resolve({ loadId: ids[1], currentTime: nativePosition, seeking: false,
        seekId: request.options.seekId, seekGeneration: nativeGeneration, seekRejected: !accepted });
    }
    await Promise.resolve();
    assert.equal(nativePosition, 95, "the older UI command must not execute after the external seek");
    emit("seeked", { loadId: ids[1], currentTime: 95, seeking: false, seekOrigin: "external", seekGeneration: 8 });
    assert.equal(backend.currentTime, 95);
  } finally {
    backend.destroy();
  }
});

test("a deferred tagged seek waits for the service item and sends the queued skip", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { plugin, emit } = makeMockPlugin();
  const ids: string[] = [];
  const requests: { position: number; seekId?: string; seekGeneration?: number }[] = [];
  const url = "https://example.test/same-track";
  plugin.load = async (options) => {
    ids.push(options.loadId!);
    return { src: url, loadId: ids[0], currentTime: 30, seeking: false, seekGeneration: 7 };
  };
  plugin.seek = async (options) => {
    requests.push(options);
    return requests.length === 1
      ? { src: url, loadId: ids[0], currentTime: 30, seekGeneration: 7,
          positionSource: "service", seekDeferred: true }
      : { src: url, loadId: ids[1], currentTime: options.position, seeking: false,
          seekId: options.seekId, seekGeneration: 7, positionSource: "service" };
  };
  let checks = 0;
  plugin.getStatus = async () => {
    checks++;
    return { src: url, loadId: checks === 1 ? ids[0] : ids[1],
      currentTime: checks === 2 ? 0 : 160, seeking: true, seekGeneration: 7,
      positionSource: "service" };
  };
  const backend = new NativeAudioBackend(plugin);
  const saved: number[] = [];
  backend.on("seeked", () => saved.push(backend.currentTime));
  try {
    backend.load({ url });
    await Promise.resolve();
    backend.load({ url });
    await Promise.resolve();
    backend.seek(160);
    backend.seek(190);
    await Promise.resolve();

    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.deepEqual(requests.map((request) => request.position), [160], "the old item's position is ignored");
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.deepEqual(requests.map((request) => request.position), [160, 160], "the seek is sent only once the new item exists");
    await Promise.resolve();
    emit("seeked", { src: url, loadId: ids[1], currentTime: 160, seeking: false,
      seekGeneration: 7, seekId: requests[1].seekId });
    assert.deepEqual(requests.map((request) => request.position), [160, 160, 190]);
    assert.equal(requests[2].seekGeneration, 7);
    assert.deepEqual(saved, [], "no obsolete place is reported as the final seek");

    emit("seeked", { src: url, loadId: ids[1], currentTime: 190, seeking: false,
      seekGeneration: 7, seekId: requests[2].seekId });
    assert.deepEqual(saved, [190]);
    assert.equal(backend.currentTime, 190);
    assert.equal(backend.seeking, false);
  } finally {
    backend.destroy();
  }
});

test("a deferred seek with a newer generation reconciles rather than sending the old target", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { plugin } = makeMockPlugin();
  let loadId = "";
  const requests: number[] = [];
  plugin.load = async (options) => {
    loadId = options.loadId!;
    return { loadId: "old-item", seekGeneration: 7, positionSource: "service" };
  };
  plugin.seek = async (options) => {
    requests.push(options.position);
    return { loadId: "old-item", seekGeneration: 7, seekDeferred: true, positionSource: "service" };
  };
  plugin.getStatus = async () => ({ loadId, currentTime: 95, seekGeneration: 8, positionSource: "service" });
  plugin.pause = async () => ({ loadId, currentTime: 95, paused: true, seekGeneration: 9,
    seekInvalidated: true, positionSource: "service" });
  const backend = new NativeAudioBackend(plugin);
  const saved: number[] = [];
  backend.onExternalSeek(() => saved.push(backend.currentTime));
  try {
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.seek(160);
    backend.seek(190);
    await Promise.resolve();
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.deepEqual(requests, [160]);
    t.mock.timers.tick(19_500);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(requests, [160]);
    assert.deepEqual(saved, [95]);
    assert.equal(backend.currentTime, 95);
  } finally {
    backend.destroy();
  }
});

test("a timed-out seek reconciles the actual place and allows a later skip", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { plugin, emit } = makeMockPlugin();
  let loadId = "";
  const requests: { position: number; seekId?: string }[] = [];
  let pauses = 0;
  plugin.load = async (options) => {
    loadId = options.loadId!;
    return { src: options.url, loadId: "old-item", seekGeneration: 7, positionSource: "service" };
  };
  plugin.seek = async (options) => {
    requests.push(options);
    return { loadId: "old-item", seeking: true, positionSource: "service" };
  };
  plugin.getStatus = async () => ({ loadId, currentTime: 50, seeking: true,
    seekGeneration: 7, positionSource: "service" });
  plugin.pause = async () => { pauses++; return { loadId, currentTime: 50, paused: true,
    seekGeneration: 8, seekInvalidated: true, positionSource: "service" }; };
  const backend = new NativeAudioBackend(plugin);
  const saved: number[] = [];
  const persisted: number[] = [];
  let errors = 0;
  backend.on("seeked", () => saved.push(backend.currentTime));
  backend.onExternalSeek(() => persisted.push(backend.currentTime));
  backend.on("error", () => errors++);
  try {
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.seek(160);
    backend.seek(190);
    await Promise.resolve();
    for (const delay of [500, 500, 1000, 2000, 4000, 5000, 5000, 2000]) {
      t.mock.timers.tick(delay);
      await Promise.resolve();
    }
    await Promise.resolve();
    assert.equal(errors, 1);
    assert.deepEqual(requests.map((request) => request.position), [160]);
    assert.deepEqual(saved, [50]);
    assert.deepEqual(persisted, [50]);
    assert.equal(backend.currentTime, 50);
    assert.equal(backend.seeking, false);
    assert.equal(pauses, 1);
    backend.seek(220);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(requests.map((request) => request.position), [160, 220]);
    emit("seeked", { loadId, currentTime: 160, seeking: false, seekGeneration: 7, seekId: requests[0].seekId });
    assert.equal(backend.currentTime, 220, "the timed-out response cannot replace a later skip");

    // A real later external seek is still allowed to replace the new target.
    emit("seeked", { loadId, currentTime: 95, seeking: false, seekOrigin: "external", seekGeneration: 9 });
    assert.deepEqual(saved, [50, 95]);
    assert.equal(backend.seeking, false);
  } finally {
    backend.destroy();
  }
});

test("a masked seek can recover at the actual duration when the request is clamped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { plugin } = makeMockPlugin();
  let loadId = "";
  plugin.load = async (options) => {
    loadId = options.loadId!;
    return { loadId: "old-item", seekGeneration: 7, positionSource: "service" };
  };
  plugin.seek = async () => ({ loadId: "old-item", seeking: true, seekGeneration: 7, positionSource: "service" });
  plugin.getStatus = async () => ({ loadId, currentTime: 100, duration: 100, seeking: false,
    seekGeneration: 7, positionSource: "service" });
  const backend = new NativeAudioBackend(plugin);
  const landed: number[] = [];
  backend.on("seeked", () => landed.push(backend.currentTime));
  try {
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.seek(120);
    await Promise.resolve();
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.deepEqual(landed, [100]);
    assert.equal(backend.seeking, false);
  } finally {
    backend.destroy();
  }
});

test("a hanging native status request cannot prevent the masked seek timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { plugin } = makeMockPlugin();
  plugin.load = async () => ({ loadId: "old-item", seekGeneration: 7, positionSource: "service" });
  plugin.seek = async () => ({ loadId: "old-item", seeking: true, seekGeneration: 7, positionSource: "service" });
  plugin.getStatus = () => new Promise(() => {});
  const backend = new NativeAudioBackend(plugin);
  let errors = 0;
  backend.on("error", () => errors++);
  try {
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.seek(160);
    await Promise.resolve();
    t.mock.timers.tick(500);
    await Promise.resolve();
    t.mock.timers.tick(19_500);
    await Promise.resolve();
    assert.equal(errors, 1);
    assert.equal(Number.isFinite(backend.currentTime), false);
  } finally {
    backend.destroy();
  }
});

test("a cold start with hanging load and seek times out and accepts a later skip", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { plugin } = makeMockPlugin();
  let finishLoad!: (status: SonderAudioStatus) => void;
  let loadId = "";
  plugin.load = (options) => { loadId = options.loadId!; return new Promise((resolve) => { finishLoad = resolve; }); };
  plugin.seek = () => new Promise(() => {});
  plugin.getStatus = () => new Promise(() => {});
  let pauses = 0;
  plugin.pause = async () => { pauses++; return {}; };
  const backend = new NativeAudioBackend(plugin);
  let errors = 0;
  backend.on("error", () => errors++);
  try {
    backend.load({ url: "https://example.test/cold" });
    backend.seek(160);
    backend.seek(190);
    t.mock.timers.tick(20_000);
    await Promise.resolve();
    assert.equal(errors, 1);
    assert.equal(pauses, 1);
    assert.equal(backend.seeking, false);
    assert.equal(Number.isFinite(backend.currentTime), false, "an unknown actual position cannot be saved");
    backend.seek(220);
    assert.equal(backend.currentTime, 220);
    assert.equal(backend.seeking, true);
    finishLoad({ loadId, currentTime: 50, seekGeneration: 7, positionSource: "service" });
    await Promise.resolve();
    assert.equal(backend.currentTime, 220, "the expired load response cannot undo the new skip");
  } finally {
    backend.destroy();
  }
});

test("a timed-out seek response cannot replace a later tagged skip", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { plugin, emit } = makeMockPlugin();
  let loadId = "";
  const requests: { position: number; seekId?: string; resolve: (status: SonderAudioStatus) => void }[] = [];
  plugin.load = async (options) => {
    loadId = options.loadId!;
    return { loadId, currentTime: 50, seekGeneration: 7, positionSource: "service" };
  };
  plugin.seek = (options) => new Promise((resolve) => requests.push({ ...options, resolve }));
  plugin.pause = async () => ({ loadId, currentTime: 50, paused: true, seekGeneration: 8,
    seekInvalidated: true, positionSource: "service" });
  const backend = new NativeAudioBackend(plugin);
  try {
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.seek(160);
    backend.seek(190);
    t.mock.timers.tick(20_000);
    await Promise.resolve();
    assert.equal(backend.currentTime, 50);
    backend.seek(220);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(requests.map((request) => request.position), [160, 220]);
    requests[0].resolve({ loadId, currentTime: 160, seeking: false, seekId: requests[0].seekId, seekGeneration: 7 });
    emit("seeked", { loadId, currentTime: 160, seeking: false, seekId: requests[0].seekId, seekGeneration: 7 });
    await Promise.resolve();
    assert.equal(backend.currentTime, 220);
    assert.equal(backend.seeking, true);
  } finally {
    backend.destroy();
  }
});

test("timeout invalidates a delayed native command before a later skip executes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { plugin } = makeMockPlugin();
  let loadId = "";
  let generation = 7;
  let nativePosition = 50;
  const requests: { position: number; seekGeneration?: number }[] = [];
  plugin.load = async (options) => {
    loadId = options.loadId!;
    return { loadId, currentTime: 50, seekGeneration: generation, positionSource: "service" };
  };
  plugin.seek = (options) => { requests.push(options); return new Promise(() => {}); };
  plugin.pause = async (options) => {
    if (options?.invalidateSeek) generation++;
    return { loadId, currentTime: nativePosition, paused: true, seekGeneration: generation,
      seekInvalidated: !!options?.invalidateSeek, positionSource: "service" };
  };
  const backend = new NativeAudioBackend(plugin);
  try {
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.seek(160);
    backend.seek(190);
    t.mock.timers.tick(20_000);
    backend.seek(220);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(requests.map((request) => request.position), [160, 220]);
    assert.equal(requests[0].seekGeneration, 7);
    assert.equal(requests[1].seekGeneration, 8);
    if (requests[0].seekGeneration === generation) nativePosition = requests[0].position;
    assert.equal(nativePosition, 50, "the timed-out command is rejected at native execution");
    if (requests[1].seekGeneration === generation) nativePosition = requests[1].position;
    assert.equal(nativePosition, 220);
  } finally {
    backend.destroy();
  }
});

test("a delayed external callback from before timeout cannot replace the recovered place", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { plugin, emit } = makeMockPlugin();
  let loadId = "";
  let finishPause!: (status: SonderAudioStatus) => void;
  plugin.load = async (options) => {
    loadId = options.loadId!;
    return { loadId, currentTime: 50, seekGeneration: 7, positionSource: "service" };
  };
  plugin.seek = () => new Promise(() => {});
  plugin.pause = () => new Promise((resolve) => { finishPause = resolve; });
  const backend = new NativeAudioBackend(plugin);
  const saved: number[] = [];
  backend.onExternalSeek(() => saved.push(backend.currentTime));
  try {
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.seek(160);
    t.mock.timers.tick(20_000);
    emit("seeked", { loadId, currentTime: 160, seeking: false, seekOrigin: "external", seekGeneration: 7 });
    assert.equal(Number.isFinite(backend.currentTime), false);
    assert.deepEqual(saved, []);
    finishPause({ loadId, currentTime: 50, paused: true, seekGeneration: 8,
      seekInvalidated: true, positionSource: "service" });
    await Promise.resolve();
    assert.equal(backend.currentTime, 50);
    assert.deepEqual(saved, [50]);
  } finally {
    backend.destroy();
  }
});

test("a delayed timeout response cannot replace a newer external seek or lower its generation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { plugin, emit } = makeMockPlugin();
  let loadId = "";
  let finishPause!: (status: SonderAudioStatus) => void;
  const requests: { position: number; seekGeneration?: number }[] = [];
  plugin.load = async (options) => {
    loadId = options.loadId!;
    return { loadId, currentTime: 50, seekGeneration: 7, positionSource: "service" };
  };
  plugin.seek = (options) => { requests.push(options); return new Promise(() => {}); };
  plugin.pause = () => new Promise((resolve) => { finishPause = resolve; });
  plugin.getStatus = async () => ({ loadId, currentTime: 95, seeking: false,
    seekGeneration: 9, positionSource: "service" });
  const backend = new NativeAudioBackend(plugin);
  const persisted: number[] = [];
  backend.onExternalSeek(() => persisted.push(backend.currentTime));
  try {
    backend.load({ url: "https://example.test/book" });
    await Promise.resolve();
    backend.seek(190);
    t.mock.timers.tick(20_000);
    emit("seeked", { loadId, currentTime: 95, seeking: false,
      seekOrigin: "external", seekGeneration: 9, positionSource: "service" });
    assert.deepEqual(persisted, [95]);
    finishPause({ loadId, currentTime: 50, paused: true, seekInvalidated: true,
      seekGeneration: 8, positionSource: "service" });
    await Promise.resolve();
    assert.equal(backend.currentTime, 95);
    assert.deepEqual(persisted, [95], "the stale pause never reaches player persistence");
    backend.seek(220);
    await Promise.resolve();
    t.mock.timers.tick(500);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(requests.at(-1)?.position, 220);
    assert.equal(requests.at(-1)?.seekGeneration, 9);
    emit("seeked", { loadId, currentTime: 110, seeking: false,
      seekOrigin: "external", seekGeneration: 10, positionSource: "service" });
    assert.deepEqual(persisted, [95, 110]);
  } finally {
    backend.destroy();
  }
});

test("a timeout never saves an ambiguous zero and does not trust a legacy pause as an invalidation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { plugin } = makeMockPlugin();
  let loadId = "";
  const requests: number[] = [];
  plugin.load = async (options) => {
    loadId = options.loadId!;
    return { loadId, currentTime: 50, seekGeneration: 7, positionSource: "service" };
  };
  plugin.seek = (options) => { requests.push(options.position); return new Promise(() => {}); };
  // An older shell ignores invalidateSeek and may still be on a temporary zero.
  plugin.pause = async () => ({ loadId, currentTime: 0, paused: true, seekGeneration: 7, positionSource: "service" });
  plugin.getStatus = async () => ({ loadId, currentTime: 0, seekGeneration: 7, positionSource: "service" });
  const backend = new NativeAudioBackend(plugin);
  const saved: number[] = [];
  backend.onExternalSeek(() => saved.push(backend.currentTime));
  try {
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.seek(160);
    t.mock.timers.tick(20_000);
    await Promise.resolve();
    assert.equal(Number.isFinite(backend.currentTime), false);
    assert.deepEqual(saved, []);
    backend.seek(220);
    await Promise.resolve();
    await Promise.resolve();
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.deepEqual(requests, [160], "an unacknowledged barrier cannot release a stale command");
  } finally {
    backend.destroy();
  }
});

test("an ambiguous zero after timeout stays unsavable until a real external zero seek", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { plugin, emit } = makeMockPlugin();
  let loadId = "";
  plugin.load = async (options) => {
    loadId = options.loadId!;
    return { loadId, currentTime: 50, seekGeneration: 7, positionSource: "service" };
  };
  plugin.seek = () => new Promise(() => {});
  plugin.pause = async () => ({ loadId, currentTime: 0, paused: true, seekGeneration: 8,
    seekInvalidated: true, positionSource: "service" });
  const backend = new NativeAudioBackend(plugin);
  const saved: number[] = [];
  backend.onExternalSeek(() => saved.push(backend.currentTime));
  try {
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.seek(160);
    t.mock.timers.tick(20_000);
    await Promise.resolve();
    emit("state", { loadId, currentTime: 0, paused: true, seekGeneration: 9, positionSource: "service" });
    assert.equal(Number.isFinite(backend.currentTime), false);
    assert.deepEqual(saved, []);
    emit("seeked", { loadId, currentTime: 0, seeking: false, seekOrigin: "external", seekGeneration: 9 });
    assert.equal(backend.currentTime, 0);
    assert.deepEqual(saved, [0]);
  } finally {
    backend.destroy();
  }
});

test("a hanging initial native seek cannot keep the newer skip queued forever", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { plugin } = makeMockPlugin();
  let firstId = "";
  plugin.load = async (options) => {
    firstId ||= options.loadId!;
    return { loadId: firstId, seekGeneration: 7, positionSource: "service" };
  };
  plugin.seek = () => new Promise(() => {});
  const backend = new NativeAudioBackend(plugin);
  let errors = 0;
  backend.on("error", () => errors++);
  try {
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.seek(160);
    backend.seek(190);
    t.mock.timers.tick(20_000);
    await Promise.resolve();
    assert.equal(errors, 1);
    assert.equal(Number.isFinite(backend.currentTime), false);
  } finally {
    backend.destroy();
  }
});

test("loading another item cancels the previous masked seek timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { plugin } = makeMockPlugin();
  plugin.load = async (options) => ({ loadId: options.loadId, seekGeneration: 7, positionSource: "service" });
  plugin.seek = () => new Promise(() => {});
  const backend = new NativeAudioBackend(plugin);
  let errors = 0;
  backend.on("error", () => errors++);
  try {
    backend.load({ url: "https://example.test/first" });
    await Promise.resolve();
    backend.load({ url: "https://example.test/second" });
    backend.seek(160);
    backend.load({ url: "https://example.test/third" });
    t.mock.timers.tick(20_000);
    await Promise.resolve();
    assert.equal(errors, 0);
    assert.equal(backend.src, "https://example.test/third");
  } finally {
    backend.destroy();
  }
});

test("a native-confirmed masked seek can advance while playing before the status arrives", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { plugin } = makeMockPlugin();
  let loadId = "";
  plugin.load = async (options) => {
    loadId = options.loadId!;
    return { loadId: "old-item", seekGeneration: 7, positionSource: "service" };
  };
  plugin.seek = async () => ({ loadId: "old-item", seeking: true, seekGeneration: 7, positionSource: "service" });
  plugin.getStatus = async () => ({ loadId, currentTime: 163, seeking: false, seekConfirmed: true,
    seekGeneration: 7, positionSource: "service" });
  const backend = new NativeAudioBackend(plugin);
  const landed: number[] = [];
  backend.on("seeked", () => landed.push(backend.currentTime));
  try {
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.seek(160);
    await Promise.resolve();
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.deepEqual(landed, [163]);
    assert.equal(backend.seeking, false);
  } finally {
    backend.destroy();
  }
});

test("an initial controller-only native seek retains the legacy confirmation behavior", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { plugin } = makeMockPlugin();
  let loadId = "";
  plugin.load = async (options) => { loadId = options.loadId!; return { loadId, positionSource: "controller" }; };
  plugin.seek = async () => ({ loadId, seeking: true, positionSource: "controller" });
  plugin.getStatus = async () => ({ loadId, currentTime: 155, seeking: false, positionSource: "controller" });
  const backend = new NativeAudioBackend(plugin);
  try {
    backend.load({ url: "https://example.test/first-track" });
    await Promise.resolve();
    backend.seek(160);
    await Promise.resolve();
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.equal(backend.currentTime, 155);
    assert.equal(backend.seeking, false);
  } finally {
    backend.destroy();
  }
});

test("a newer external generation prevents masked seek recovery from sending the old skip", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { plugin, emit } = makeMockPlugin();
  let loadId = "";
  const requests: number[] = [];
  plugin.load = async (options) => {
    loadId = options.loadId!;
    return { loadId: "old-item", seekGeneration: 7, positionSource: "service" };
  };
  plugin.seek = async (options) => {
    requests.push(options.position);
    return { loadId: "old-item", seekGeneration: 7, positionSource: "service", seeking: true };
  };
  plugin.getStatus = async () => ({ loadId, currentTime: 160, seeking: false,
    seekGeneration: 8, positionSource: "service", seekConfirmed: true });
  const backend = new NativeAudioBackend(plugin);
  const saved: number[] = [];
  backend.on("seeked", () => saved.push(backend.currentTime));
  try {
    backend.load({ url: "https://example.test/same-track" });
    await Promise.resolve();
    backend.seek(160);
    backend.seek(190);
    await Promise.resolve();
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.deepEqual(requests, [160]);
    assert.deepEqual(saved, []);
    emit("seeked", { loadId, currentTime: 95, seeking: false, seekOrigin: "external", seekGeneration: 8 });
    assert.deepEqual(saved, [95]);
    assert.deepEqual(requests, [160]);
  } finally {
    backend.destroy();
  }
});

test("a final seek clamped to the previous landing is confirmed from native status", async () => {
  const { plugin, emit } = makeMockPlugin();
  plugin.getStatus = async () => ({ currentTime: 40, seeking: false });
  const backend = new NativeAudioBackend(plugin);
  backend.seek(40);
  backend.seek(70);
  emit("seeked", { currentTime: 40, seeking: false });
  // This is indistinguishable from Android's duplicate first completion until status is checked.
  emit("seeked", { currentTime: 40, seeking: false });
  await new Promise((resolve) => setTimeout(resolve, 650));
  assert.equal(backend.currentTime, 40);
  assert.equal(backend.seeking, false);
  backend.destroy();
});

test("a late clamped completion is confirmed even when the first status check is still seeking", async () => {
  const { plugin, emit } = makeMockPlugin();
  let checks = 0;
  plugin.getStatus = async () => ({ currentTime: 40, seeking: ++checks === 1 });
  const backend = new NativeAudioBackend(plugin);
  try {
    backend.seek(40);
    backend.seek(70);
    emit("seeked", { currentTime: 40, seeking: false });
    await new Promise((resolve) => setTimeout(resolve, 650));
    assert.equal(checks, 1);
    // The real landing arrives after the first check and resembles a duplicate of the first seek.
    emit("seeked", { currentTime: 40, seeking: false });
    await new Promise((resolve) => setTimeout(resolve, 650));
    assert.equal(backend.currentTime, 40);
    assert.equal(backend.seeking, false);
    assert.ok(checks >= 2);
  } finally {
    backend.destroy();
  }
});

test("status confirmation retries a transient failure and stops when a new track loads", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { plugin, emit } = makeMockPlugin();
  let checks = 0;
  plugin.getStatus = async () => {
    if (++checks === 1) throw new Error("temporarily unavailable");
    return { currentTime: 40, seeking: false };
  };
  const backend = new NativeAudioBackend(plugin);
  try {
    backend.seek(40);
    backend.seek(70);
    emit("seeked", { currentTime: 40, seeking: false });
    emit("seeked", { currentTime: 40, seeking: false });
    await Promise.resolve();
    t.mock.timers.tick(500);
    await Promise.resolve();
    await Promise.resolve();
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.equal(checks, 2);
    assert.equal(backend.currentTime, 40);
    assert.equal(backend.seeking, false);

    backend.seek(90);
    await Promise.resolve();
    backend.load({ url: "https://example.test/next-track" });
    t.mock.timers.tick(10_000);
    assert.equal(checks, 2, "the old track no longer polls native status");
  } finally {
    backend.destroy();
  }
});

test("a newer native seek cancels queued UI skips and ignores the older completion", async () => {
  const { plugin, calls, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  try {
    // A newer native bridge advertises its command generation in ordinary status.
    emit("state", { currentTime: 10, seeking: false, seekGeneration: 0 } as SonderAudioStatus);
    backend.seek(40);
    backend.seek(70);
    assert.equal(calls.filter((call) => call.method === "seek").length, 1);
    const first = calls.find((call) => call.method === "seek")!.args as { seekId?: string };
    assert.ok(first.seekId, "the native command has a correlation id");
    emit("seeked", { currentTime: 110, seeking: false, seekOrigin: "external", seekGeneration: 1 } as SonderAudioStatus);
    assert.equal(backend.currentTime, 110);
    assert.equal(backend.seeking, false);
    assert.equal(calls.filter((call) => call.method === "seek").length, 1, "the superseded UI target is never sent");
    emit("seeked", { currentTime: 40, seeking: false, seekId: first.seekId, seekGeneration: 0 } as SonderAudioStatus);
    await Promise.resolve();
    assert.equal(backend.currentTime, 110, "the old command cannot replace the external position");
  } finally {
    backend.destroy();
  }
});

test("an external seek tells the player before the generic seeked event, once per generation", () => {
  const { plugin, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  const seen: string[] = [];
  backend.onExternalSeek(() => seen.push(`external:${backend.currentTime}`));
  backend.on("seeked", () => seen.push(`seeked:${backend.currentTime}`));
  try {
    emit("state", { currentTime: 10, seeking: false, seekGeneration: 3 });
    backend.seek(40);
    backend.seek(70);
    // A native state may precede the external seeked event for the same operation.
    emit("state", { currentTime: 110, seeking: false, seekGeneration: 4 });
    emit("seeked", { currentTime: 110, seeking: false, seekOrigin: "external", seekGeneration: 4 });
    assert.deepEqual(seen, ["external:110", "seeked:110"]);
  } finally {
    backend.destroy();
  }
});

test("a jump from headphones tells the player the place it left", () => {
  const { plugin, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  const seen: [number | undefined, number][] = [];
  backend.onExternalSeek((jumpedFrom) => seen.push([jumpedFrom, backend.currentTime]));
  try {
    emit("seeked", { currentTime: 130, seeking: false, seekOrigin: "external", seekGeneration: 1, jumpedFrom: 100 });
    emit("seeked", { currentTime: 20, seeking: false, seekOrigin: "external", seekGeneration: 2 });
    assert.deepEqual(seen, [[100, 130], [undefined, 20]], "a drag on the lock screen is no jump");
  } finally {
    backend.destroy();
  }
});

test("a page that has loaded nothing takes no jump from the playback service", () => {
  const { plugin } = makeMockPlugin();
  const heard: string[] = [];
  const addListener = plugin.addListener;
  plugin.addListener = ((name: string, listener: (status: SonderAudioStatus) => void) => {
    heard.push(name);
    return addListener(name, listener);
  }) as typeof addListener;
  const backend = new NativeAudioBackend(plugin);
  const jumps = () => heard.filter((name) => name === "jump").length;
  try {
    assert.ok(heard.includes("seeked"));
    assert.equal(jumps(), 0, "the service makes the jump itself while nobody listens");
    backend.load({ url: "https://example.test/first" });
    backend.load({ url: "https://example.test/second" });
    assert.equal(jumps(), 1);
  } finally {
    backend.destroy();
  }
});

test("a jump past the file's edge is the player's, from the place native playback has reached", async () => {
  const { plugin, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  const seen: [number, number][] = [];
  const stop = backend.onExternalJump((seconds) => seen.push([seconds, backend.currentTime]));
  try {
    backend.load({ url: "https://example.test/first" });
    await Promise.resolve();
    emit("state", { src: "https://example.test/first", currentTime: 615, seeking: false });
    emit("jump", { src: "https://example.test/first", currentTime: 620, seeking: false, jumpSeconds: 30 });
    assert.deepEqual(seen, [[30, 620]]);
    // A second press reaches the page after it began to load the next file: it counts, the old file's place does not.
    backend.load({ url: "https://example.test/second" });
    emit("jump", { src: "https://example.test/first", currentTime: 621, seeking: false, jumpSeconds: 30 });
    assert.deepEqual(seen, [[30, 620], [30, 0]]);
    stop();
    emit("jump", { src: "https://example.test/first", currentTime: 621, seeking: false, jumpSeconds: 30 });
    assert.equal(seen.length, 2);
  } finally {
    backend.destroy();
  }
});

test("an external seek from the previous source cannot cancel a new load or save its position", async () => {
  const { plugin, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  const external: number[] = [];
  let ended = 0;
  backend.onExternalSeek(() => external.push(backend.currentTime));
  backend.on("ended", () => ended++);
  try {
    backend.load({ url: "https://example.test/new-track" });
    await Promise.resolve();
    backend.seek(160);
    emit("state", { src: "https://example.test/old-track", currentTime: 12,
      seeking: false, seekGeneration: 2 });
    emit("ended", { src: "https://example.test/old-track", currentTime: 12, ended: true });
    emit("seeked", { src: "https://example.test/old-track", currentTime: 12,
      seeking: false, seekOrigin: "external", seekGeneration: 2 });
    assert.equal(backend.src, "https://example.test/new-track");
    assert.equal(backend.currentTime, 160);
    assert.equal(backend.seeking, true);
    assert.deepEqual(external, []);
    assert.equal(ended, 0);
    emit("seeked", { src: "https://example.test/new-track", currentTime: 95,
      seeking: false, seekOrigin: "external", seekGeneration: 2 });
    assert.deepEqual(external, [95], "a seek on the new source still takes effect");
  } finally {
    backend.destroy();
  }
});

test("a delayed external seek from an earlier load of the same source cannot replace its new landing", async () => {
  const { plugin, emit } = makeMockPlugin();
  const loadIds: string[] = [];
  plugin.load = async (options) => {
    const id = (options as typeof options & { loadId?: string }).loadId ?? `missing-${loadIds.length}`;
    loadIds.push(id);
    return { src: options.url, loadId: id, readyState: 4, seekGeneration: 7 } as SonderAudioStatus;
  };
  plugin.seek = () => new Promise(() => {});
  const backend = new NativeAudioBackend(plugin);
  const external: number[] = [];
  backend.onExternalSeek(() => external.push(backend.currentTime));
  const url = "https://example.test/same-track";
  try {
    backend.load({ url });
    await Promise.resolve();
    backend.load({ url });
    await Promise.resolve();
    assert.notEqual(loadIds[0], loadIds[1], "each load has its own identity");
    backend.seek(160);

    // This callback was made by the old media item but reached the WebView after the reload.
    emit("state", { src: url, loadId: "", currentTime: 0, seeking: false, seekGeneration: 8 });
    emit("state", { src: url, loadId: loadIds[0], currentTime: 30, seeking: false,
      seekGeneration: 8 } as SonderAudioStatus);
    emit("seeked", { src: url, loadId: loadIds[0], currentTime: 30, seeking: false,
      seekOrigin: "external", seekGeneration: 8 } as SonderAudioStatus);
    assert.equal(backend.currentTime, 160, "the new landing remains the place to save");
    assert.equal(backend.seeking, true, "the new landing is not cancelled");
    assert.deepEqual(external, [], "the previous load does not trigger progress persistence");

    emit("seeked", { src: url, loadId: loadIds[1], currentTime: 95, seeking: false,
      seekOrigin: "external", seekGeneration: 8 } as SonderAudioStatus);
    assert.deepEqual(external, [95], "a current external seek still wins");
    assert.equal(backend.currentTime, 95);
    assert.equal(backend.seeking, false);
  } finally {
    backend.destroy();
  }
});

test("a delayed legacy play response cannot alter a reloaded source", async () => {
  const { plugin } = makeMockPlugin();
  let finishPlay!: (status: SonderAudioStatus) => void;
  plugin.play = () => new Promise((resolve) => { finishPlay = resolve; });
  const backend = new NativeAudioBackend(plugin);
  const url = "https://example.test/same-track";
  try {
    backend.load({ url });
    await Promise.resolve();
    const play = backend.play();
    backend.load({ url });
    await Promise.resolve();
    finishPlay({ src: url, currentTime: 30, paused: false });
    await play;
    assert.equal(backend.currentTime, 0);
    assert.equal(backend.paused, true);
  } finally {
    backend.destroy();
  }
});

test("a reload waits for the new media item before adopting the seek generation", async () => {
  const { plugin, emit } = makeMockPlugin();
  const ids: string[] = [];
  plugin.load = async (options) => {
    ids.push(options.loadId!);
    // The controller masks the new item before the service has left the old item.
    return { src: options.url, loadId: ids[0], currentTime: 30, seekGeneration: 8 };
  };
  plugin.seek = () => new Promise(() => {});
  const backend = new NativeAudioBackend(plugin);
  const external: number[] = [];
  backend.onExternalSeek(() => external.push(backend.currentTime));
  const url = "https://example.test/same-track";
  try {
    backend.load({ url });
    await Promise.resolve();
    backend.load({ url });
    await Promise.resolve();
    backend.seek(160);
    emit("state", { src: url, loadId: ids[1], currentTime: 0, seekGeneration: 8 });
    assert.equal(backend.currentTime, 160);
    assert.equal(backend.seeking, true);
    assert.deepEqual(external, []);
    emit("seeked", { src: url, loadId: ids[1], currentTime: 95, seeking: false,
      seekOrigin: "external", seekGeneration: 9 });
    assert.deepEqual(external, [95]);
  } finally {
    backend.destroy();
  }
});

test("an older load response without native identities cannot replace the newer load", async () => {
  const { plugin } = makeMockPlugin();
  const complete: ((status: SonderAudioStatus) => void)[] = [];
  plugin.load = () => new Promise((resolve) => complete.push(resolve));
  const backend = new NativeAudioBackend(plugin);
  const url = "https://example.test/same-track";
  try {
    backend.load({ url });
    backend.load({ url });
    complete[1]({ src: url, currentTime: 160, paused: true });
    await Promise.resolve();
    complete[0]({ src: url, currentTime: 30, paused: false });
    await Promise.resolve();
    assert.equal(backend.currentTime, 160);
    assert.equal(backend.paused, true);
  } finally {
    backend.destroy();
  }
});

test("a legacy native shell without load identities still accepts its current external seek", async () => {
  const { plugin, emit } = makeMockPlugin();
  plugin.seek = () => new Promise(() => {});
  const backend = new NativeAudioBackend(plugin);
  const external: number[] = [];
  backend.onExternalSeek(() => external.push(backend.currentTime));
  try {
    backend.load({ url: "https://example.test/legacy" });
    await Promise.resolve();
    emit("state", { currentTime: 0, seekGeneration: 7 });
    backend.seek(160);
    emit("seeked", { currentTime: 95, seeking: false, seekOrigin: "external", seekGeneration: 8 });
    assert.deepEqual(external, [95]);
    assert.equal(backend.seeking, false);
  } finally {
    backend.destroy();
  }
});

test("seek confirmation ignores the prior load of the same source", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { plugin } = makeMockPlugin();
  const ids: string[] = [];
  plugin.load = async (options) => {
    ids.push(options.loadId!);
    return { src: options.url, loadId: options.loadId, readyState: 4 };
  };
  let checks = 0;
  const url = "https://example.test/same-track";
  plugin.getStatus = async () => ++checks === 1
    ? { src: url, loadId: ids[0], currentTime: 30, seeking: false }
    : { src: url, loadId: ids[1], currentTime: 160, seeking: false };
  const backend = new NativeAudioBackend(plugin);
  const landings: number[] = [];
  backend.on("seeked", () => landings.push(backend.currentTime));
  try {
    backend.load({ url });
    await Promise.resolve();
    backend.load({ url });
    await Promise.resolve();
    backend.seek(160);
    await Promise.resolve();
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.equal(backend.currentTime, 160);
    assert.equal(backend.seeking, true);
    assert.deepEqual(landings, []);
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.deepEqual(landings, [160]);
    assert.equal(backend.seeking, false);
  } finally {
    backend.destroy();
  }
});

test("status confirmation keeps waiting when the native response is for the previous source", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { plugin } = makeMockPlugin();
  let checks = 0;
  plugin.getStatus = async () => ++checks === 1
    ? { src: "https://example.test/old-track", currentTime: 12, seeking: false }
    : { src: "https://example.test/new-track", currentTime: 150, seeking: false };
  const backend = new NativeAudioBackend(plugin);
  try {
    backend.load({ url: "https://example.test/new-track" });
    await Promise.resolve();
    backend.seek(160);
    await Promise.resolve();
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.equal(backend.currentTime, 160);
    assert.equal(backend.seeking, true);
    t.mock.timers.tick(500);
    await Promise.resolve();
    assert.equal(backend.currentTime, 150);
    assert.equal(backend.seeking, false);
    assert.equal(checks, 2);
  } finally {
    backend.destroy();
  }
});

test("a new source adopts its initial generation without treating an old external seek as its own", async () => {
  const { plugin, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  const external: number[] = [];
  backend.onExternalSeek(() => external.push(backend.currentTime));
  try {
    backend.load({ url: "https://example.test/old-track" });
    await Promise.resolve();
    emit("state", { src: "https://example.test/old-track", currentTime: 40, seekGeneration: 1 });
    backend.load({ url: "https://example.test/new-track" });
    await Promise.resolve();
    backend.seek(160);
    // Generation 2 came from an external seek on the old track before this load reached native.
    emit("state", { src: "https://example.test/new-track", currentTime: 0, seeking: false, seekGeneration: 2 });
    assert.deepEqual(external, []);
    assert.equal(backend.currentTime, 160);
    assert.equal(backend.seeking, true);
    emit("seeked", { src: "https://example.test/new-track", currentTime: 95,
      seeking: false, seekOrigin: "external", seekGeneration: 3 });
    assert.deepEqual(external, [95]);
  } finally {
    backend.destroy();
  }
});

test("a native generation change rejects a UI seek already sent across the bridge", async () => {
  const { plugin, emit } = makeMockPlugin();
  const requests: { seekId?: string; seekGeneration?: number; resolve: (status: SonderAudioStatus) => void }[] = [];
  plugin.seek = (options) => new Promise((resolve) => requests.push({ ...options, resolve }));
  const backend = new NativeAudioBackend(plugin);
  try {
    emit("state", { currentTime: 10, seeking: false, seekGeneration: 3 });
    backend.seek(40);
    backend.seek(70);
    emit("seeked", { currentTime: 40, seeking: false, seekId: requests[0].seekId, seekGeneration: 3 });
    assert.equal(requests.length, 2);
    assert.equal(requests[1].seekGeneration, 3);
    assert.ok(requests[0].seekId && requests[1].seekId && requests[0].seekId !== requests[1].seekId);

    // The lock screen moved after the command was sent, but before native executed it.
    requests[1].resolve({ currentTime: 110, seeking: false, seekId: requests[1].seekId, seekGeneration: 4, seekRejected: true });
    await Promise.resolve();
    emit("seeked", { currentTime: 40, seeking: false, seekId: requests[0].seekId, seekGeneration: 3 });
    emit("state", { currentTime: 40, seeking: false, seekGeneration: 3 });
    assert.equal(backend.currentTime, 110);
    assert.equal(backend.seeking, false);
  } finally {
    backend.destroy();
  }
});

test("a newer UI seek survives a delayed duplicate of an external seek", () => {
  const { plugin, calls, emit } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  try {
    emit("state", { currentTime: 10, seeking: false, seekGeneration: 3 });
    backend.seek(40);
    backend.seek(70);
    // State can reach JavaScript before the corresponding external seeked notification.
    emit("state", { currentTime: 110, seeking: false, seekGeneration: 4 });
    assert.equal(backend.currentTime, 110);
    assert.equal(backend.seeking, false);
    backend.seek(140);
    emit("seeked", { currentTime: 110, seeking: false, seekOrigin: "external", seekGeneration: 4 });
    assert.equal(backend.currentTime, 140);
    assert.equal(backend.seeking, true);
    const newest = calls.filter((call) => call.method === "seek").at(-1)!.args as { seekId: string };
    emit("seeked", { currentTime: 140, seeking: false, seekId: newest.seekId, seekGeneration: 4 });
    assert.equal(backend.seeking, false);
  } finally {
    backend.destroy();
  }
});

test("a failed earlier seek does not discard a newer queued seek", async () => {
  const { plugin, emit } = makeMockPlugin();
  const requested: number[] = [];
  let rejectFirst!: (error: Error) => void;
  plugin.seek = ({ position }) => {
    requested.push(position);
    return requested.length === 1
      ? new Promise((_resolve, reject) => { rejectFirst = reject; })
      : Promise.resolve({ currentTime: position, seeking: true });
  };
  const backend = new NativeAudioBackend(plugin);
  const warn = console.warn;
  console.warn = () => {};
  try {
    backend.seek(40);
    backend.seek(70);
    rejectFirst(new Error("first seek failed"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(requested, [40, 70]);
    emit("seeked", { currentTime: 70, seeking: false });
    assert.equal(backend.currentTime, 70);
    assert.equal(backend.seeking, false);
  } finally {
    console.warn = warn;
    backend.destroy();
  }
});

for (const pending of [false, true]) test(`cancelling a device-copy lookup with recovery ${pending ? "pending" : "finished"} keeps the failed item retryable`, async () => {
  const { plugin } = makeMockPlugin();
  plugin.load = async () => ({ paused: true, readyState: 0, currentTime: 0 });
  plugin.pause = async (options) => ({
    paused: true, currentTime: 0, positionSource: "service", loadId: options?.loadId,
  });
  const backend = new NativeAudioBackend(plugin);
  const source = { url: "https://example.invalid/audio", trackId: "chapter" };
  const current = () => installedPlayback(backend, "book", source.trackId);
  assert.equal(current(), null);
  backend.load(source);
  await Promise.resolve();
  let failed: ReturnType<typeof current> = null;
  let finish!: (recovered: boolean) => void;
  const recovery = recoverFailedStream(current, () => new Promise<boolean>((resolve) => { finish = resolve; }),
    (item) => { failed = item; });
  if (!pending) {
    finish(false);
    await recovery;
  }
  let request = 1;
  const lookup = ++request;
  let resolveUrl!: (url: string) => void;
  const replacement = new Promise<string>((resolve) => { resolveUrl = resolve; }).then((url) => {
    if (request === lookup) backend.load({ ...source, url });
  });
  let saved = { position: 128, updatedAt: 20 };
  const checkpoint = () => {
    ++request;
    return checkpointPlaybackForUpdate(backend, () => undefined, () => true, Promise.resolve(), () => true,
      () => checkpointFailedPlayback(failed, current(), 128, () => preserveSavedPlaybackPosition(
        { position: 128, updatedAt: 20 }, async () => saved, async (value) => { saved = value; })));
  };
  if (pending) {
    await assert.rejects(checkpoint(), /playback position/i, "the first update cancels the lookup while recovery is undecided");
    saved = { position: 132, updatedAt: 21 };
    finish(false);
    await recovery;
  } else {
    saved = { position: 132, updatedAt: 21 };
    await checkpoint();
  }
  resolveUrl("blob:device-copy");
  await replacement;
  await checkpoint();
  assert.deepEqual(saved, { position: 132, updatedAt: 21 });
  backend.load(source);
  await assert.rejects(checkpoint(), /playback position/i, "even the same URL has a new native item");
  backend.destroy();
});

test("late stream recovery failure cannot mark a real replacement even at the same URL", async () => {
  const { plugin } = makeMockPlugin();
  plugin.load = async () => ({ paused: true, readyState: 0, currentTime: 0 });
  const backend = new NativeAudioBackend(plugin);
  const source = { url: "https://example.invalid/audio", trackId: "chapter" };
  const current = () => installedPlayback(backend, "book", source.trackId);
  backend.load(source);
  const first = current();
  let finish!: (recovered: boolean) => void;
  const remembered: ReturnType<typeof current>[] = [];
  const recovery = recoverFailedStream(current, () => new Promise<boolean>((resolve) => { finish = resolve; }),
    (item) => remembered.push(item));
  backend.load(source);
  assert.notDeepEqual(current(), first);
  finish(false);
  await recovery;
  assert.deepEqual(remembered, []);
  backend.destroy();
});

test("the update checkpoint waits for native pause and applies its confirmed position", async () => {
  const { plugin, calls } = makeMockPlugin();
  let finish!: (status: SonderAudioStatus) => void;
  let requested: Parameters<SonderAudioPluginInterface["pause"]>[0];
  plugin.pause = (options) => { requested = options; return new Promise((resolve) => { finish = resolve; }); };
  const backend = new NativeAudioBackend(plugin);
  backend.load({ url: "https://example.invalid/audio" });
  await Promise.resolve();
  const { loadId } = calls[0].args as { loadId: string };
  let completed = false;
  const paused = backend.pauseForCheckpoint().then(() => { completed = true; });
  await Promise.resolve(); assert.equal(completed, false);
  assert.deepEqual(requested, { checkpoint: true, loadId });
  finish({ paused: true, currentTime: 74.5, duration: 300, positionSource: "service", loadId });
  await paused;
  assert.equal(backend.currentTime, 74.5);
  assert.equal(backend.paused, true);
  backend.destroy();
});

test("the update checkpoint rejects a stale track or a controller-only position", async () => {
  const { plugin, calls } = makeMockPlugin();
  let finish!: (status: SonderAudioStatus) => void;
  plugin.pause = () => new Promise((resolve) => { finish = resolve; });
  const backend = new NativeAudioBackend(plugin);
  backend.load({ url: "https://example.invalid/one" });
  await Promise.resolve();
  const { loadId } = calls[0].args as { loadId: string };
  const pause = backend.pauseForCheckpoint();
  backend.load({ url: "https://example.invalid/two" });
  finish({ paused: true, currentTime: 74, positionSource: "service", loadId });
  await assert.rejects(pause, /confirm the playback position/i);
  const next = calls.filter((call) => call.method === "load").at(-1)!.args as { loadId: string };
  const controller = backend.pauseForCheckpoint();
  finish({ paused: true, currentTime: 75, positionSource: "controller", loadId: next.loadId });
  await assert.rejects(controller, /confirm the playback position/i);
  backend.destroy();
});

test("an update checkpoint cancels feedback's right to resume playback", async () => {
  const { plugin, emit, calls } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  backend.load({ url: "https://example.invalid/audio" });
  await Promise.resolve();
  emit("state", { feedbackIntentGeneration: 1, seekGeneration: 7 });
  await backend.play();
  assert.equal(await backend.pauseForFeedback(), true);
  plugin.pause = async (options) => ({
    paused: true, currentTime: 74, positionSource: "service", loadId: options?.loadId,
    feedbackIntentGeneration: 1, seekGeneration: 7,
  });
  await backend.pauseForCheckpoint();
  assert.equal(await backend.resumeAfterFeedback(), false);
  assert.equal(calls.some((call) => call.method === "resumeAfterFeedback"), false);
  assert.equal(backend.paused, true);
  assert.equal(backend.currentTime, 74);
  backend.destroy();
});

test("a late update checkpoint cannot undo a newer confirmed feedback pause", async () => {
  const { plugin, emit, calls } = makeMockPlugin();
  const backend = new NativeAudioBackend(plugin);
  backend.load({ url: "https://example.invalid/audio" });
  await Promise.resolve();
  emit("state", { feedbackIntentGeneration: 1, seekGeneration: 7 });
  await backend.play();
  let finish!: (status: SonderAudioStatus) => void;
  plugin.pause = () => new Promise((resolve) => { finish = resolve; });
  const checkpoint = backend.pauseForCheckpoint();
  assert.equal(await backend.pauseForFeedback(), true);
  const { loadId } = calls[0].args as { loadId: string };
  finish({ paused: true, currentTime: 74, positionSource: "service", loadId, feedbackIntentGeneration: 1, seekGeneration: 7 });
  await assert.rejects(checkpoint, /confirm the playback position/i);
  assert.equal(backend.paused, true);
  assert.notEqual(backend.currentTime, 74);
  backend.destroy();
});
