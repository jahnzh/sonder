import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeAudioBackend, type SonderAudioPluginInterface, type SonderAudioStatus } from "../src/native-audio-backend";

function nativePlayer() {
  const calls: { method: string; args?: unknown }[] = [];
  const listeners = new Map<string, (status: SonderAudioStatus) => void>();
  const plugin: SonderAudioPluginInterface = {
    async load(options) { calls.push({ method: "load", args: options }); return { currentTime: 0, paused: true }; },
    async play() { return { paused: false }; },
    async pause() { return { paused: true }; },
    async seek(options) { return { currentTime: options.position, seeking: false }; },
    async setPlaybackRate(options) { return { playbackRate: options.rate }; },
    async setSleep(options) { calls.push({ method: "setSleep", args: options }); },
    async getCheckpoint() { return {}; },
    async clearCheckpoint() {},
    async noteProgress() {},
    async setMetadata() {},
    async getStatus() { return { paused: true }; },
    async addListener(event, callback) { listeners.set(event, callback); return { remove: async () => { listeners.delete(event); } }; },
  };
  return { plugin, calls, emit: (event: string, status: SonderAudioStatus) => listeners.get(event)?.(status) };
}

test("native sleep receives fade settings and a pause after a seek keeps the sought position", async () => {
  const { plugin, calls, emit } = nativePlayer();
  const backend = new NativeAudioBackend(plugin);
  backend.load({ url: "https://example.test/book" });
  await backend.play();
  backend.setNativeSleep({ kind: "clock", deadline: 9000, fade: true, fadeSeconds: 30 });
  backend.seek(83);
  let finished = 0;
  backend.on("sleepended", () => finished++);
  emit("sleepended", {});
  emit("pause", { currentTime: 12, paused: true });
  assert.equal(backend.currentTime, 83);
  assert.equal(backend.paused, true);
  emit("seeked", { currentTime: 83, paused: true, seeking: false });
  assert.equal(backend.currentTime, 83);
  assert.equal(finished, 1);
  const args = calls.find((call) => call.method === "setSleep")?.args as Record<string, unknown>;
  assert.equal(args.kind, "clock");
  assert.equal(args.deadline, 9000);
  assert.equal(args.fade, true);
  assert.equal(args.fadeSeconds, 30);
  assert.equal(typeof args.sleepId, "string");
  backend.destroy();
});

test("a late native sleep-ended event cannot cancel an extended or cancelled timer", () => {
  const { plugin, calls, emit } = nativePlayer();
  const backend = new NativeAudioBackend(plugin);
  let ended = 0;
  backend.on("sleepended", () => ended++);
  backend.setNativeSleep({ kind: "clock", deadline: 1000, fade: true });
  const first = (calls.at(-1)?.args as { sleepId: string }).sleepId;
  backend.setNativeSleep({ kind: "clock", deadline: 5000, fade: true });
  const extended = (calls.at(-1)?.args as { sleepId: string }).sleepId;
  assert.notEqual(first, extended);
  emit("sleepended", { sleepId: first });
  assert.equal(ended, 0);
  emit("sleepended", { sleepId: extended });
  assert.equal(ended, 1);
  backend.setNativeSleep(null);
  emit("sleepended", { sleepId: extended });
  assert.equal(ended, 1);
  backend.destroy();
});

test("a native timer stop saves the latest external seek instead of an older bridge seek", async () => {
  const { plugin, calls, emit } = nativePlayer();
  const backend = new NativeAudioBackend(plugin);
  backend.load({ url: "https://example.test/book" });
  await backend.play();
  emit("state", { currentTime: 10, paused: false, seekGeneration: 10 });
  backend.setNativeSleep({ kind: "clock", deadline: 1000, fade: true });
  const sleepId = (calls.at(-1)?.args as { sleepId: string }).sleepId;
  backend.seek(35);
  emit("seeked", { currentTime: 55, paused: false, seekGeneration: 11, seekOrigin: "external" });
  emit("sleepended", { sleepId });
  emit("pause", { currentTime: 55, paused: true, seekGeneration: 11 });
  emit("seeked", { currentTime: 35, seekGeneration: 10 });
  assert.equal(backend.currentTime, 55);
  assert.equal(backend.paused, true);
  backend.destroy();
});

test("sleep expiry after a masked reload keeps a newer external seek and drops the queued skip", async () => {
  const { plugin, calls, emit } = nativePlayer();
  const ids: string[] = [];
  const requests: number[] = [];
  const url = "https://example.test/book";
  plugin.load = async ({ loadId }) => {
    ids.push(loadId!);
    return { src: url, loadId: ids[0], currentTime: 30, seekGeneration: 7, positionSource: "service" };
  };
  plugin.seek = async ({ position }) => {
    requests.push(position);
    return { src: url, loadId: ids[0], currentTime: 30, seeking: true,
      seekGeneration: 7, positionSource: "service" };
  };
  const backend = new NativeAudioBackend(plugin);
  try {
    backend.load({ url });
    await Promise.resolve();
    backend.load({ url });
    await Promise.resolve();
    backend.seek(160);
    await Promise.resolve();
    backend.seek(190);
    backend.setNativeSleep({ kind: "clock", deadline: 1000, fade: true });
    const sleepId = (calls.at(-1)?.args as { sleepId: string }).sleepId;
    emit("seeked", { src: url, loadId: ids[1], currentTime: 95, seeking: false,
      seekGeneration: 8, seekOrigin: "external", positionSource: "service" });
    emit("sleepended", { sleepId });
    emit("pause", { src: url, loadId: ids[1], currentTime: 95, paused: true,
      seekGeneration: 8, positionSource: "service" });
    assert.deepEqual(requests, [160]);
    assert.equal(backend.currentTime, 95);
    assert.equal(backend.paused, true);
    assert.equal(backend.seeking, false);
  } finally {
    backend.destroy();
  }
});

test("native track loads carry their initial position and checkpoint context into the service", () => {
  const { plugin, calls } = nativePlayer();
  const backend = new NativeAudioBackend(plugin);
  const checkpoint = { recordingId: "book", trackId: "part", userId: 1,
    serverOrigin: "https://example.test", updatedAt: 10 };
  backend.load({ url: "https://example.test/part", trackId: "part", position: 83, checkpoint });
  const loadId = (calls.find((call) => call.method === "load")?.args as { loadId: string }).loadId;
  assert.ok(loadId);
  assert.deepEqual(calls.find((call) => call.method === "load"), {
    method: "load", args: { url: "https://example.test/part", trackId: "part", position: 83, checkpoint, loadId },
  });
  backend.destroy();
});
