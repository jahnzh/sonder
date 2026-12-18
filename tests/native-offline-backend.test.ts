import { test } from "node:test";
import assert from "node:assert/strict";
import {
  audioStoragePath,
  createNativeOfflineBackend,
  pictureStoragePath,
  sanitizeOfflineKey,
  type NativeFilesystemDeps,
} from "../src/native-offline-backend.ts";

function makeMockFs() {
  const files = new Map<string, number>();
  const progressListeners = new Set<(ev: { url: string; bytes: number; contentLength: number }) => void>();
  let removedListeners = 0;
  let deletedPaths: string[] = [];
  let failDownload = false;

  const deps: NativeFilesystemDeps = {
    directory: "DATA",
    convertFileSrc: (uri) => `https://localhost/_capacitor_file_${uri.replace(/^file:\/\//, "")}`,
    filesystem: {
      async stat({ path }) {
        const size = files.get(path);
        if (size === undefined) throw new Error("ENOENT");
        return { size };
      },
      async getUri({ path }) {
        return { uri: `file:///data/user/0/no.pecori.sonder/files/${path}` };
      },
      async downloadFile({ url, path }) {
        for (const fn of progressListeners) fn({ url, bytes: 512, contentLength: 1024 });
        if (failDownload) {
          files.set(path, 512);
          throw new Error("network failed");
        }
        files.set(path, 1024);
        for (const fn of progressListeners) fn({ url, bytes: 1024, contentLength: 1024 });
        return { path };
      },
      async deleteFile({ path }) {
        deletedPaths.push(path);
        files.delete(path);
      },
      async addListener(_event, fn) {
        progressListeners.add(fn);
        return {
          remove: async () => {
            removedListeners++;
            progressListeners.delete(fn);
          },
        };
      },
    },
  };

  return {
    deps,
    files,
    setFailDownload: (v: boolean) => { failDownload = v; },
    getRemovedListeners: () => removedListeners,
    getDeletedPaths: () => deletedPaths,
  };
}

test("sanitizeOfflineKey blocks path traversal, avoids collisions, and pictureStoragePath preserves safe extensions", () => {
  const traversal = sanitizeOfflineKey("../../etc/passwd");
  assert.doesNotMatch(traversal, /\.\.|\/|\\/);
  assert.match(traversal, /^[A-Za-z0-9_-]+$/);

  const slash = sanitizeOfflineKey("a/b");
  const dash = sanitizeOfflineKey("a-b");
  const under = sanitizeOfflineKey("a_b");
  assert.notEqual(slash, dash);
  assert.notEqual(slash, under);
  assert.notEqual(dash, under);

  assert.throws(() => sanitizeOfflineKey("   "), /Invalid offline storage key/);

  const longKey = sanitizeOfflineKey("x".repeat(200));
  assert.ok(longKey.length <= 120);
  assert.match(longKey, /^[A-Za-z0-9_-]+$/);

  // Preserves allowlisted image extensions (lowercased) and strips query/fragment.
  const svgPath = pictureStoragePath("/api/reader/eb-1/prepared/0123456789abcdef/pictures/1.SVG?v=2#frag");
  assert.match(svgPath, /^sonder-pictures\/[A-Za-z0-9_-]+\.svg$/);
  const pngPath = pictureStoragePath("/api/reader/eb-1/prepared/0123456789abcdef/pictures/2.png");
  assert.match(pngPath, /^sonder-pictures\/[A-Za-z0-9_-]+\.png$/);
  const disallowedExt = pictureStoragePath("/api/reader/eb-1/prepared/0123456789abcdef/pictures/3.html");
  assert.match(disallowedExt, /^sonder-pictures\/[A-Za-z0-9_-]+$/);
  assert.doesNotMatch(disallowedExt, /\.html$/);
});

test("NativeOfflineBackend downloads, reports progress, checks/resolves audio, removes, and cleans up on failure", async () => {
  const mock = makeMockFs();
  const backend = await createNativeOfflineBackend(mock.deps);

  assert.equal(await backend.hasAudio("track-1"), false);
  assert.equal(await backend.getAudioUrl("track-1"), null);

  const progressEvents: [number, number][] = [];
  const res = await backend.downloadAudio({
    trackId: "track-1",
    recordingId: "rec-1",
    url: "https://sonder.pecori.no/api/media/track-1",
    headers: { Authorization: "Bearer tok" },
    mimeType: "audio/mp4",
    onProgress: (loaded, total) => progressEvents.push([loaded, total]),
  });

  assert.deepEqual(res, { size: 1024, mimeType: "audio/mp4" });
  assert.deepEqual(progressEvents, [[512, 1024], [1024, 1024]]);
  assert.equal(mock.getRemovedListeners(), 1);
  assert.equal(await backend.hasAudio("track-1"), true);
  assert.equal(
    await backend.getAudioUrl("track-1"),
    `file:///data/user/0/no.pecori.sonder/files/${audioStoragePath("track-1")}`,
  );

  await backend.removeAudio("track-1");
  assert.equal(await backend.hasAudio("track-1"), false);

  // Failed download cleans up partial file and removes progress listener.
  mock.setFailDownload(true);
  await assert.rejects(
    () =>
      backend.downloadAudio({
        trackId: "track-fail",
        recordingId: "rec-1",
        url: "https://sonder.pecori.no/api/media/track-fail",
        onProgress: () => {},
      }),
    /network failed/,
  );
  assert.equal(mock.getRemovedListeners(), 2);
  assert.equal(await backend.hasAudio("track-fail"), false);
  assert.ok(mock.getDeletedPaths().includes(audioStoragePath("track-fail")));
});

test("NativeOfflineBackend savePicture, getPictureUrl, and removePicture roundtrip", async () => {
  const mock = makeMockFs();
  const backend = await createNativeOfflineBackend(mock.deps);
  const apiPath = "/api/reader/eb-1/prepared/0123456789abcdef/pictures/1.png";
  const url = `https://sonder.pecori.no${apiPath}`;

  assert.equal(await backend.getPictureUrl(apiPath), null);

  // savePicture downloads and returns byte size.
  const size = await backend.savePicture(apiPath, url, { Authorization: "Bearer tok" });
  assert.equal(size, 1024);

  // getPictureUrl resolves via convertFileSrc.
  const resolved = await backend.getPictureUrl(apiPath);
  assert.equal(
    resolved,
    `https://localhost/_capacitor_file_/data/user/0/no.pecori.sonder/files/${pictureStoragePath(apiPath)}`,
  );

  // Second savePicture hits existing file without re-downloading.
  mock.setFailDownload(true);
  assert.equal(await backend.savePicture(apiPath, url), 1024);

  // removePicture deletes file and makes getPictureUrl return null.
  await backend.removePicture(apiPath);
  assert.equal(await backend.getPictureUrl(apiPath), null);
});
