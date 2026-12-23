import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  createAudioBackend,
  registerAudioBackendFactory,
  WebAudioBackend,
  type AudioBackend,
} from "../src/audio-backend.ts";
import {
  getOfflineBackend,
  registerOfflineBackend,
  type OfflineBackend,
} from "../src/offline-backend.ts";
import { resolvePictureUrl } from "../src/prepared-html.ts";

function makeFakeAudioBackend(): AudioBackend {
  let src = "";
  let currentTime = 0;
  let paused = true;
  let playbackRate = 1;
  const listeners = new Map<string, Set<() => void>>();
  return {
    get src() { return src; },
    get currentTime() { return currentTime; },
    get duration() { return 120; },
    get paused() { return paused; },
    get ended() { return false; },
    get seeking() { return false; },
    get readyState() { return 4; },
    get playbackRate() { return playbackRate; },
    load(source) { src = source.url; },
    async play() { paused = false; },
    pause() { paused = true; },
    seek(seconds) { currentTime = seconds; },
    setPlaybackRate(rate) { playbackRate = rate; },
    setPreload() {},
    isBuffered() { return true; },
    setMetadata() {},
    setChapterTitle() {},
    setPlaybackState() {},
    setPositionState() {},
    setActionHandlers() {},
    on(event, handler) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return () => set!.delete(handler);
    },
    destroy() { listeners.clear(); },
  };
}

afterEach(() => {
  registerAudioBackendFactory(null);
  registerOfflineBackend(null);
});

test("audio-backend supports registering and resetting a custom factory", () => {
  const custom = makeFakeAudioBackend();
  registerAudioBackendFactory(() => custom);
  const created = createAudioBackend();
  assert.equal(created, custom);
  created.load({ url: "https://sonder.pecori.no/api/media/t1", headers: { Authorization: "Bearer tok" } });
  assert.equal(created.src, "https://sonder.pecori.no/api/media/t1");
  created.seek(35);
  assert.equal(created.currentTime, 35);
  created.setPlaybackRate(1.5);
  assert.equal(created.playbackRate, 1.5);

  // Resetting factory restores WebAudioBackend as default.
  registerAudioBackendFactory(null);
  const fakeEl = {
    src: "",
    currentTime: 0,
    duration: 0,
    paused: true,
    ended: false,
    seeking: false,
    readyState: 0,
    playbackRate: 1,
    preload: "none",
    buffered: { length: 0, start: () => 0, end: () => 0 },
    load() {},
    play: async () => {},
    pause() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLAudioElement;
  const web = new WebAudioBackend(fakeEl);
  assert.equal(web.element, fakeEl);
});

test("offline-backend defaults to null, supports registration/reset, and integrates with resolvePictureUrl", async () => {
  assert.equal(getOfflineBackend(), null);

  const removed: string[] = [];
  const backend: OfflineBackend = {
    async audioSize(trackId) { return trackId === "t-cached" ? 1024 : null; },
    async getAudioUrl(trackId) { return trackId === "t-cached" ? "capacitor://localhost/_capacitor_file_/t-cached.m4b" : null; },
    async downloadAudio() { return { size: 1024, mimeType: "audio/mp4" }; },
    async removeAudio(recordingId) { removed.push(recordingId); },
    async getPictureUrl(apiPath) { return apiPath.endsWith("/1.png") ? "capacitor://localhost/_capacitor_file_/1.png" : null; },
    async savePicture() { return 512; },
    async removePicture() {},
  };

  registerOfflineBackend(backend);
  assert.equal(getOfflineBackend(), backend);
  assert.equal(await getOfflineBackend()!.audioSize("t-cached"), 1024);
  assert.equal(await getOfflineBackend()!.getAudioUrl("t-cached"), "capacitor://localhost/_capacitor_file_/t-cached.m4b");
  await getOfflineBackend()!.removeAudio("rec-1");
  assert.deepEqual(removed, ["rec-1"]);

  // Prepared-text picture resolution checks registered OfflineBackend.
  const pic = await resolvePictureUrl("/api/reader/eb-1/prepared/0123456789abcdef/pictures/1.png");
  assert.equal(pic, "capacitor://localhost/_capacitor_file_/1.png");

  registerOfflineBackend(null);
  assert.equal(getOfflineBackend(), null);
});
