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
  assert.deepEqual(calls.find((call) => call.method === "setSleep"), {
    method: "setSleep", args: { kind: "clock", deadline: 9000, fade: true, fadeSeconds: 30 },
  });
  backend.destroy();
});

test("native track loads carry their initial position and checkpoint context into the service", () => {
  const { plugin, calls } = nativePlayer();
  const backend = new NativeAudioBackend(plugin);
  const checkpoint = { recordingId: "book", trackId: "part", userId: 1,
    serverOrigin: "https://example.test", updatedAt: 10 };
  backend.load({ url: "https://example.test/part", trackId: "part", position: 83, checkpoint });
  assert.deepEqual(calls.find((call) => call.method === "load"), {
    method: "load", args: { url: "https://example.test/part", trackId: "part", position: 83, checkpoint },
  });
  backend.destroy();
});
