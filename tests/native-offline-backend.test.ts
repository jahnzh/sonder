import { test } from "node:test";
import assert from "node:assert/strict";
import {
  audioStoragePath,
  createNativeOfflineBackend,
  partialPath,
  pictureStoragePath,
  sanitizeOfflineKey,
  type NativeFilesystemDeps,
} from "../src/native-offline-backend.ts";

/** What the Filesystem plugin answers for a file that is not there. */
const missing = () => Object.assign(new Error("'stat' failed because file does not exist."), { code: "OS-PLUG-FILE-0008" });

function makeMockFs() {
  const files = new Map<string, number>();
  const directories = new Set<string>();
  const progressListeners = new Set<(ev: { url: string; bytes: number; contentLength: number }) => void>();
  let removedListeners = 0;
  let deletedPaths: string[] = [];
  let failDownload = false;

  const deps: NativeFilesystemDeps = {
    directory: "DATA",
    convertFileSrc: (uri) => `https://localhost/_capacitor_file_${uri.replace(/^file:\/\//, "")}`,
    filesystem: {
      async stat({ path }) {
        if (directories.has(path)) return { size: 0, type: "directory" };
        const size = files.get(path);
        if (size === undefined) throw missing();
        return { size, type: "file" };
      },
      async mkdir({ path }) {
        if (directories.has(path) || files.has(path)) throw new Error("Path already exists");
        directories.add(path);
      },
      async getUri({ path }) {
        return { uri: `file:///data/user/0/no.pecori.sonder/files/${path}` };
      },
      async downloadFile({ url, path }) {
        if (!directories.has(path.slice(0, path.lastIndexOf("/")))) {
          throw new Error("ENOENT: parent directory does not exist");
        }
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
      async rename({ from, to }) {
        const size = files.get(from);
        if (size === undefined) throw missing();
        files.delete(from);
        files.set(to, size);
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
    directories,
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

test("NativeOfflineBackend creates the audio and picture folders, including when they already exist", async () => {
  const mock = makeMockFs();
  const backend = await createNativeOfflineBackend(mock.deps);
  const picture = "/api/reader/book/prepared/0123456789abcdef/pictures/1.png";

  await Promise.all([
    backend.downloadAudio({ trackId: "one", recordingId: "rec", url: "https://example.test/audio" }),
    backend.downloadAudio({ trackId: "two", recordingId: "rec", url: "https://example.test/audio" }),
  ]);
  await backend.savePicture(picture, "https://example.test/picture");
  await backend.savePicture(picture.replace("1.png", "2.png"), "https://example.test/picture");

  assert.deepEqual([...mock.directories].sort(), ["sonder-audio", "sonder-pictures"]);
  assert.equal(await backend.audioSize("one"), 1024);
  assert.ok(await backend.getPictureUrl(picture));
});

test("NativeOfflineBackend does not treat a file at the audio folder path as a directory", async () => {
  const mock = makeMockFs();
  mock.files.set("sonder-audio", 12);
  const backend = await createNativeOfflineBackend(mock.deps);

  await assert.rejects(
    backend.downloadAudio({ trackId: "one", recordingId: "rec", url: "https://example.test/audio" }),
    /Path already exists/,
  );
  assert.equal(mock.files.get("sonder-audio"), 12);
});

test("a folder lookup failure does not delete an existing kept audio file", async () => {
  const mock = makeMockFs();
  const path = audioStoragePath("one");
  mock.files.set(path, 1024);
  mock.deps.filesystem.mkdir = async () => { throw new Error("mkdir failed"); };
  const stat = mock.deps.filesystem.stat;
  mock.deps.filesystem.stat = async (options) => {
    if (options.path === "sonder-audio") throw new Error("stat failed");
    return stat(options);
  };
  const backend = await createNativeOfflineBackend(mock.deps);

  await assert.rejects(
    backend.downloadAudio({ trackId: "one", recordingId: "rec", url: "https://example.test/audio" }),
    /mkdir failed/,
  );
  assert.equal(mock.files.get(path), 1024);
});

test("NativeOfflineBackend downloads, reports progress, checks/resolves audio, removes, and cleans up on failure", async () => {
  const mock = makeMockFs();
  const backend = await createNativeOfflineBackend(mock.deps);

  assert.equal(await backend.audioSize("track-1"), null);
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
  assert.equal(await backend.audioSize("track-1"), 1024);
  assert.equal(
    await backend.getAudioUrl("track-1"),
    `file:///data/user/0/no.pecori.sonder/files/${audioStoragePath("track-1")}`,
  );

  await backend.removeAudio("track-1");
  assert.equal(await backend.audioSize("track-1"), null);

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
  assert.equal(await backend.audioSize("track-fail"), null);
  assert.ok(mock.getDeletedPaths().includes(partialPath(audioStoragePath("track-fail"))));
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

test("a download never touches a file already kept until the new one is complete", async () => {
  const mock = makeMockFs();
  const path = audioStoragePath("one");
  mock.directories.add("sonder-audio");
  mock.files.set(path, 700);
  const backend = await createNativeOfflineBackend(mock.deps);
  const save = (expectedSize?: number) => backend.downloadAudio({ trackId: "one", recordingId: "rec", url: "https://example.test/audio", expectedSize });

  mock.setFailDownload(true);
  await assert.rejects(save(), /network failed/);
  mock.setFailDownload(false);
  await assert.rejects(save(2048), /incomplete/);
  assert.deepEqual([...mock.files], [[path, 700]]);
  assert.deepEqual(new Set(mock.getDeletedPaths()), new Set([partialPath(path)]));

  assert.equal((await save(1024)).size, 1024);
  assert.deepEqual([...mock.files], [[path, 1024]]);
});

test("a check the plugin could not make is not a missing file", async () => {
  const mock = makeMockFs();
  mock.files.set(audioStoragePath("one"), 1024);
  const backend = await createNativeOfflineBackend(mock.deps);
  mock.deps.filesystem.stat = async () => { throw new Error("The plugin failed."); };
  await assert.rejects(backend.audioSize("one"), /plugin failed/);
  assert.match((await backend.getAudioUrl("one"))!, /^file:/);
});
