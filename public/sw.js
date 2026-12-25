/* Complete downloads and a bounded streaming cache are deliberately separate. */
const VERSION = /* VERSION */ "dev";
const SHELL = `sonder-shell-${VERSION}`;
const SEGMENTS = "sonder-stream-v1";
// Kept prepared text (#805, src/keep-text.ts KEPT_TEXT_CACHE): Keep on this device stores a book's manifest, parts and
// pictures here under their own addresses. The page reads the manifest and the parts itself; this worker answers the
// pictures, which the page's <img> asks for. Reset this device leaves it, as it leaves the other kept files.
const KEPT_TEXT = "sonder-kept-text-v1";
const PRECACHE = /* PRECACHE */ [];
// A network without internet leaves a request open for minutes (#1080): the stored page opens after this long.
const PAGE_ANSWER_MS = 2_000;
const MAX_SEGMENTS = 24;
const MAX_SEGMENT_BYTES = 4 * 1024 * 1024;
self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      await (await caches.open(SHELL)).addAll(PRECACHE);
      await self.skipWaiting();
    })(),
  );
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys())
        if (key.startsWith("sonder-shell-") && key !== SHELL)
          await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});
// Share the connection during playback. A device reset or database upgrade must always be able to proceed.
let mediaConnection;
function mediaDatabase() {
  return mediaConnection ??= new Promise((resolve, reject) => {
    const req = indexedDB.open("sonder");
    req.onerror = () => {
      mediaConnection = undefined;
      reject(req.error);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = db.onclose = () => {
        mediaConnection = undefined;
        chunkTables.clear();
        db.close();
      };
      resolve(db);
    };
  });
}
async function getRecord(store, key) {
  try {
    const db = await mediaDatabase();
    if (!db.objectStoreNames.contains(store)) return null;
    return await new Promise((resolve) => {
      const get = db.transaction(store).objectStore(store).get(key);
      get.onsuccess = () => resolve(get.result || null);
      get.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}
// A completed copy is immutable. Keep only its offsets, never the Blobs. A new download gets a fresh
// generation, including a same-size replacement. Older saves have a completion timestamp instead.
const chunkTables = new Map();
function sameCopy(a, b) {
  return !!a && a.storage === "chunks" && a.trackId === b.trackId && a.recordingId === b.recordingId &&
    a.size === b.size && a.completedAt === b.completedAt && a.generation === b.generation;
}

// Read the generation and the requested data in one snapshot. A stream can outlive a deletion,
// a sign-out or a fault report, so check them again when it comes back for another chunk.
async function readChunks(item, read) {
  const db = await mediaDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["downloads", "downloadChunks", "preferences"], "readonly");
    const copy = tx.objectStore("downloads").get(item.trackId);
    const auth = tx.objectStore("preferences").get("auth");
    const fault = tx.objectStore("preferences").get(`device-fault:${item.recordingId}`);
    const result = read(tx.objectStore("downloadChunks"));
    tx.onabort = () => reject(tx.error);
    tx.oncomplete = () => {
      if (!sameCopy(copy.result, item) || fault.result?.value ||
          (auth.result?.value?.required && !auth.result.value.authenticated)) {
        reject(new Error("The device copy is no longer available."));
      } else resolve(result.result);
    };
  });
}

async function chunkOffsets(item) {
  const id = item.trackId;
  // A copy saved beside an unreadable one has its chunks under a key of its own (#1082).
  const key = item.chunks ?? id;
  const known = chunkTables.get(id);
  if (known && sameCopy(known.item, item)) {
    // Even an unrelated missing chunk makes a device copy incomplete.
    const count = await readChunks(item, (store) => store.index("trackId").count(key));
    if (count === known.offsets.length - 1) return known.offsets;
  }
  chunkTables.delete(id);
  // An index lookup for one track returns rows in primary-key order ([trackId, offset]).
  const chunks = await readChunks(item, (store) => store.index("trackId").getAll(key));
  const offsets = [0];
  for (const chunk of chunks) {
    if (chunk.offset !== offsets.at(-1) || !chunk.blob?.size) throw new Error("Incomplete device copy.");
    offsets.push(chunk.offset + chunk.blob.size);
  }
  if (!chunks.length || offsets.at(-1) !== item.size) throw new Error("Incomplete device copy.");
  if (chunkTables.size >= 16) chunkTables.delete(chunkTables.keys().next().value);
  chunkTables.set(id, { item, offsets });
  return offsets;
}

// Fetch only the intersecting chunks, one at a time as the audio element consumes the response.
// The first lookup precedes the response, so a missing piece still allows normal source fallback.
async function chunkStream(item, offsets, start, stop) {
  let index = offsets.findIndex((offset) => offset > start) - 1;
  async function next() {
    const offset = offsets[index];
    const end = offsets[++index];
    const chunk = await readChunks(item, (store) => store.get([item.chunks ?? item.trackId, offset]));
    if (chunk?.blob?.size !== end - offset) {
      chunkTables.delete(item.trackId);
      throw new Error("Incomplete device copy.");
    }
    return chunk.blob.slice(Math.max(0, start - offset), Math.min(stop, end) - offset).stream().getReader();
  }
  let reader = await next();
  let cancelled = false;
  return new ReadableStream({
    async pull(controller) {
      for (;;) {
        const result = await reader.read();
        if (cancelled) return;
        if (!result.done) {
          controller.enqueue(result.value);
          return;
        }
        if (offsets[index] >= stop) {
          controller.close();
          return;
        }
        reader = await next();
        if (cancelled) return reader.cancel();
      }
    },
    cancel(reason) {
      cancelled = true;
      return reader.cancel(reason);
    },
  });
}
async function rangeResponse(file, request) {
  const size = file.size;
  const header = request.headers.get("range");
  let start = 0,
    end = size - 1,
    status = 200;
  if (header) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header);
    if (!match || (!match[1] && !match[2]))
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${size}` },
      });
    start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    end = match[1]
      ? match[2]
        ? Math.min(Number(match[2]), size - 1)
        : size - 1
      : size - 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start >= size ||
      end < start ||
      start < 0
    )
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${size}` },
      });
    status = 206;
  }
  const headers = {
    "Content-Type": file.type || "audio/mpeg",
    "Content-Length": String(end - start + 1),
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    // The page asks for a device copy by `?source=device` and plays it only when this worker says it answered (#783).
    "X-Sonder-Media-Source": "device",
  };
  if (status === 206)
    headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  return new Response(
    request.method === "HEAD" ? null :
      file.streamRange ? await file.streamRange(start, end + 1) : file.slice(start, end + 1).stream(),
    { status, headers },
  );
}
async function localMedia(trackId, request) {
  const item = await getRecord("downloads", trackId);
  if (!item) {
    chunkTables.delete(trackId);
    return null;
  }
  // Chunk reads make both checks in the transaction that reads the data.
  if (item.storage !== "chunks") {
    const auth = await getRecord("preferences", "auth");
    if (auth?.value?.required && !auth.value.authenticated) return null;
    if ((await getRecord("preferences", `device-fault:${item.recordingId}`))?.value) return null;
  }
  try {
    let file;
    if (item.storage === "opfs") {
      const directory = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle("sonder-audio");
      file = await (
        await directory.getFileHandle(`${trackId}.audio`)
      ).getFile();
    } else if (item.storage === "chunks") {
      const offsets = await chunkOffsets(item);
      return await rangeResponse({
        size: item.size,
        type: item.mime,
        streamRange: (start, stop) => chunkStream(item, offsets, start, stop),
      }, request);
    } else file = item.blob;
    if (!file || file.size !== item.size) return null;
    return rangeResponse(
      new Blob([file], { type: item.mime || file.type || "audio/mpeg" }),
      request,
    );
  } catch {
    return null;
  }
}
async function media(request, event) {
  const id = decodeURIComponent(new URL(request.url).pathname.split("/").pop());
  // Downloads must come from the server, so a cached fragment cannot masquerade as a whole file.
  if (request.headers.has("X-Sonder-Download")) return fetch(request);
  const choice=new URL(request.url).searchParams.get("source");
  // The device copy by byte ranges of its stored chunks (#783): Firefox seeks a page's Blob URL of the chunks only
  // forward, so a far place or an index at the end of the file meant reading the whole book first. Never the network:
  // without a complete copy here the answer is 404, and the page falls back to its own Blob URL.
  if (choice === "device") {
    const local = await localMedia(id, request);
    if (local) {
      reportSource(event, id, "device");
      return local;
    }
    return new Response(null, { status: 404, headers: { "Cache-Control": "private, no-store" } });
  }
  if(choice && choice!=="auto")return fetch(request);
  const item = await getRecord("downloads", id);
  const failures = item && (await getRecord("preferences", `unreadable-copy:${id}`))?.value;
  // The last check could not read this copy (#1082, src/unreadable-copies.ts): the server first, the copy if it fails.
  const unreadable = !!failures && failures.copy === (item.generation ?? String(item.completedAt));
  const local = unreadable ? null : await localMedia(id, request);
  if (local) {
    reportSource(event, id, "device");
    return local;
  }
  const auth = await getRecord("preferences", "auth");
  if (auth?.value?.required && !auth.value.authenticated) return fetch(request);
  const key = new URL(request.url);
  key.searchParams.set("sonder-range", request.headers.get("range") || "full");
  const cache = await caches.open(SEGMENTS);
  const cached = await cache.match(key.href);
  try {
    const response = await fetch(request);
    if (response.ok)
      reportSource(event, id, response.headers.get("X-Sonder-Media-Source"));
    if (response.ok && request.method === "GET") {
      const length = Number(response.headers.get("content-length"));
      if (length > 0 && length <= MAX_SEGMENT_BYTES) {
        const copy = response.clone();
        const headers = new Headers(copy.headers);
        headers.set("X-Sonder-Status", String(response.status));
        event.waitUntil(
          (async () => {
            const blob = await copy.blob();
            if (blob.size === length) {
              await cache.put(
                key.href,
                new Response(blob, { status: 200, headers }),
              );
              const keys = await cache.keys();
              while (keys.length > MAX_SEGMENTS)
                await cache.delete(keys.shift());
            }
          })().catch(() => {}),
        );
      }
    }
    return response;
  } catch (error) {
    if (cached) {
      reportSource(event, id, "device");
      const headers = new Headers(cached.headers);
      const status = Number(headers.get("X-Sonder-Status")) || 200;
      headers.delete("X-Sonder-Status");
      return new Response(cached.body, { status, headers });
    }
    const kept = unreadable ? await localMedia(id, request) : null;
    if (kept) {
      reportSource(event, id, "device");
      return kept;
    }
    throw error;
  }
}
// A picture of a kept book's prepared text: its address names the output's key and never changes, so the kept copy
// answers first, with or without a connection; a picture not kept is the server's.
async function keptText(request) {
  const auth = await getRecord("preferences", "auth");
  if (!(auth?.value?.required && !auth.value.authenticated)) {
    const kept = await caches
      .open(KEPT_TEXT)
      .then((cache) => cache.match(request.url))
      .catch(() => undefined);
    if (kept) return kept;
  }
  return fetch(request);
}
// The page: the server's while it answers in time, so a reload brings a new build; else the stored one.
async function appPage(request) {
  const network = fetch(request);
  network.catch(() => {});
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(resolve, PAGE_ANSWER_MS)));
  const response = await Promise.race([network, late]).catch(() => undefined);
  clearTimeout(timer);
  return response || (await caches.match("/index.html")) || network;
}
function reportSource(event, trackId, source) {
  if (
    !event.clientId ||
    !["device", "server", "torbox", "remote"].includes(source)
  )
    return;
  event.waitUntil(
    self.clients
      .get(event.clientId)
      .then((client) =>
        client?.postMessage({ type: "sonder:media-source", trackId, source }),
      ),
  );
}
self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (
    url.origin !== location.origin ||
    !["GET", "HEAD"].includes(request.method)
  )
    return;
  if (/^\/api\/media\/[^/]+$/.test(url.pathname)) {
    event.respondWith(media(request, event));
    return;
  }
  if (
    request.method === "GET" &&
    /^\/api\/reader\/[^/]+\/prepared\/[0-9a-f]{16}\/pictures\/[^/]+$/.test(
      url.pathname,
    )
  ) {
    event.respondWith(keptText(request));
    return;
  }
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/audio/"))
    return;
  if (request.mode === "navigate") {
    event.respondWith(appPage(request));
    return;
  }
  // A file of the app is asked for again as "?again=1" (src/own-file.ts): the same file, whatever the query.
  const ignoreSearch = url.pathname.startsWith("/assets/");
  event.respondWith(
    caches.match(request, { ignoreSearch }).then((cached) => cached || fetch(request)),
  );
});
self.addEventListener("message", (event) => {
  if (event.data === "clear-stream-cache") {
    chunkTables.clear();
    event.waitUntil(caches.delete(SEGMENTS));
  }
});
