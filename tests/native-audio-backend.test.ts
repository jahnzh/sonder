import { test } from "node:test";
import assert from "node:assert/strict";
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
  assert.deepEqual(calls[0], {
    method: "load",
    args: {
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
