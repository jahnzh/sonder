import { isPaused } from "./activity-pause.ts";
import type { BackgroundProcess } from "./background-runner.ts";
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import { Readable } from "node:stream";
import { chooseEbookFile, ebookFilePattern, idleLimit, importTorrentEbook, InvalidEbookFileError } from "./ebook-torrents.ts";
import { pipeline } from "node:stream/promises";
import { and, eq, inArray } from "drizzle-orm";
import { parseFile } from "music-metadata";
import { audioParseOptions, normalizeChapters, type Chapter } from "./chapters.ts";
import { db, sqlite } from "./db.ts";
import { matchedWorkForMedia } from "./same-book.ts";
import { addWorkToLibrary, claimWorkAudio, workVisibleTo } from "./work-library.ts";
import { accountRemovedWork, shareEdition, shareWork } from "./one-library.ts";
import { userIsAdmin } from "./users.ts";
import * as s from "./schema.ts";
import { getSecret, torbox, torboxUrl } from "./services.ts";
import { ownCover } from "../src/types.ts";
import { addTorrent, getSeedingStates, getTorrent, keepSeeding, removeTorrent, transmission } from "./transmission.ts";
import { mam, mamLinkId } from "./sources/myanonamouse.ts";
import { torrentFacts } from "./sources/torrent.ts";
import { accountTorrentHealth, getTorrentHealth } from "./torrent-health.ts";
import { audioPattern } from "./preview-file.ts";
import { sharedDownloadForGet } from "./work-media-derivation.ts";
import { getWorkMediaState, trackWorkMediaState, workHasPlayableAudio } from "./work-media-state.ts";
import { assignWaitingPackWorks, importPack, isPackAcquisition, leavePack, packForJoin, packWorks, recordPack, settleJoinedBooks, type PackRequest } from "./acquisition-packs.ts";
import { checkDownloadedLanguage } from "./series-language-check.ts";
import { autoLinkWorkRecordings } from "./catalogue-links.ts";
import {
  ACTIVE_ACQUISITION_STATUSES,
  isActiveAcquisitionStatus,
  isFinishedAcquisitionStatus,
  setAcquisitionStatus,
  startAcquisitionRecord,
} from "./acquisition-status.ts";
import {
  ensureMediaStorage,
  resolveTorrentFile,
  torrentDownloadDir,
} from "./storage.ts";
/** MAM's rule the owner decided on (#911): a MAM torrent seeds at least 72 hours before anything may remove it. */
export const MAM_MIN_SEED_SECONDS = 72 * 3600;
/** Whether a MAM torrent has seeded long enough that the owner's own cancel may remove it from the client. */
export const mamTorrentMayBeRemoved = (secondsSeeding: number | null | undefined) =>
  typeof secondsSeeding === "number" && secondsSeeding >= MAM_MIN_SEED_SECONDS;

/** What `acquire` asks outside the database; a test replaces it. */
const acquireDeps = {
  mamTorrentFile: (id: number) => mam().torrentFile(id),
};
export function setAcquireDeps(overrides: Partial<typeof acquireDeps>) {
  Object.assign(acquireDeps, overrides);
}

/** The acquisition a link names: a MAM link by its torrent id, a magnet by its info hash; undefined when none. */
export function acquisitionOfLink(link: string) {
  const mamId = mamLinkId(link);
  if (mamId) return db.select().from(s.acquisitions).where(eq(s.acquisitions.mamTorrentId, mamId)).get();
  return db.select().from(s.acquisitions).where(eq(s.acquisitions.hash, magnetHash(link))).get();
}

export function magnetHash(magnet: string) {
  const url = new URL(magnet);
  if (url.protocol !== "magnet:") throw new Error("Enter a valid magnet link.");
  const xt = url.searchParams.getAll("xt").find((v) => /^urn:btih:/i.test(v));
  const value = xt?.slice(9) || "";
  if (/^[a-f0-9]{40}$/i.test(value)) return value.toLowerCase();
  if (/^[a-z2-7]{32}$/i.test(value)) {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = 0,
      buffer = 0;
    const bytes: number[] = [];
    for (const char of value.toUpperCase()) {
      buffer = (buffer << 5) | chars.indexOf(char);
      bits += 5;
      if (bits >= 8) {
        bits -= 8;
        bytes.push((buffer >> bits) & 255);
      }
    }
    return Buffer.from(bytes).toString("hex");
  }
  throw new Error("This magnet link needs a valid BitTorrent v1 info hash.");
}
export function isHashCached(data: unknown, hash: string) {
  const values = Array.isArray(data)
    ? data
    : data && typeof data === "object"
      ? Object.values(data)
      : [];
  return values.some(
    (item) =>
      item &&
      typeof item === "object" &&
      "hash" in item &&
      String(item.hash).toLowerCase() === hash.toLowerCase(),
  );
}
export type AcquireRoute = "torbox-cached" | "torbox-uncached" | "local";
export async function chooseBackend(
  hash: string,
  configured: boolean,
  check: (hash: string) => Promise<unknown>,
): Promise<AcquireRoute> {
  if (!configured) return "local";
  try {
    return isHashCached(await check(hash), hash)
      ? "torbox-cached"
      : "torbox-uncached";
  } catch {
    // Cache check failed; still try an uncached TorBox take-job before local.
    return "torbox-uncached";
  }
}
type Acquisition = typeof s.acquisitions.$inferSelect;
export async function acquire(
  magnet: string,
  metadata: {
    title?: string;
    author?: string;
    cover?: string;
    workId?: string;
    language?: string | null;
    narrator?: string | null;
    userId?: number;
    /** The download is a series pack serving these books (ADR 0027); `workId` is the one it was chosen for. */
    pack?: PackRequest;
    /** "ebook": the torrent is fetched for its EPUB or PDF, imported into `workId` (#901). */
    kind?: "audio" | "ebook";
  } = {},
  assertSearching?: () => void,
) {
  if (
    metadata.workId &&
    !db.select().from(s.works).where(eq(s.works.id, metadata.workId)).get()
  )
    throw new Error("The selected book could not be found.");
  const existing = acquisitionOfLink(magnet);
  // A MyAnonamouse torrent (#911), asked for by its link or known as one (a retry gives its stored magnet).
  const mamId = mamLinkId(magnet) ?? existing?.mamTorrentId ?? null;
  // A retry of the same torrent (no kind given) stays what it was.
  const kind = metadata.kind ? (metadata.kind === "ebook" ? "ebook" : null) : (existing?.kind ?? null);
  const caller = metadata.userId ?? 1;
  const forAnotherBook = (job: Acquisition) => (job.workId ?? null) !== (metadata.workId ?? null);
  // A finished audiobook download is never started again as an ebook one (#966): its record, its accounts and the
  // recording that plays from its files stay as they are.
  const refuseAudiobookAsEbook = (job: Acquisition) => {
    if (job.status === "ready" && kind === "ebook" && job.kind !== "ebook") throw Object.assign(new Error(RELEASE_IS_AUDIOBOOK), { statusCode: 409 });
  };
  // A failed or cancelled download of the same torrent starts again; any other is joined. A finished ebook download
  // starts again too (#901): its file is imported into the book asked for now, which joining would not do.
  const startsAgain = (job: Acquisition) => job.status === "error" || job.status === "cancelled" || (kind === "ebook" && job.status === "ready");
  if (existing) refuseAudiobookAsEbook(existing);
  const checkedPack = existing ? packForJoin(existing, caller, metadata) : metadata.pack;
  if (existing && !startsAgain(existing)) {
    // A pack another book has got already serves this one too (ADR 0027): no second download. A torrent imported
    // whole before (not a pack) stays as it is.
    const wasPack = isPackAcquisition(existing.id);
    const asPack = (metadata.pack && (wasPack || existing.status !== "ready")) || (wasPack && metadata.workId);
    // A download on its way for another book is joined only by an account with a part in it (#966); anyone else
    // learns that the release is taken, nothing of the book or of its progress.
    if (!asPack && existing.status !== "ready" && forAnotherBook(existing) && !hasPartInDownload(caller, existing))
      throw Object.assign(new Error(RELEASE_TAKEN), { statusCode: 409 });
    const attach = () => db.insert(s.userAcquisitions).values({ userId: caller, acquisitionId: existing.id }).onConflictDoNothing().run();
    if (asPack) {
      const book = (workId: string) => {
        const work = db.select().from(s.works).where(eq(s.works.id, workId)).get()!;
        return { workId: work.id, position: null, title: work.title };
      };
      const request = checkedPack!;
      // A download on its way for one book that becomes a pack keeps serving that book.
      if (!wasPack && existing.workId && !request.works.some((entry) => entry.workId === existing.workId))
        request.works = [...request.works, book(existing.workId)];
      sqlite.transaction(() => {
        recordPack(existing.id, request);
        attach();
      })();
      await settleJoinedBooks(existing.id, caller, request.works.map((entry) => entry.workId));
      return db.select().from(s.acquisitions).where(eq(s.acquisitions.id, existing.id)).get()!;
    }
    attach();
    // A book the account removed stays removed (#968): a Get by hand has put it back before it came here.
    if (existing.bookId && !removedBookOf(caller, existing.bookId)) {
      db.delete(s.userHiddenLibrary).where(and(eq(s.userHiddenLibrary.userId, caller), eq(s.userHiddenLibrary.bookId, existing.bookId))).run();
      // A recording on the server that an account gets is in every other account's library too (#968).
      if (db.insert(s.userLibrary).values({userId: caller, bookId: existing.bookId, status: "unread", addedAt: Date.now()}).onConflictDoNothing().run().changes > 0)
        shareEdition(existing.bookId);
    }
    return existing;
  }
  ensureMediaStorage();
  let hash: string;
  let metainfo: Buffer | undefined;
  let seedPath: string | null = null;
  let prior = existing;
  if (mamId) {
    // MAM's own `.torrent`: its info hash names the download, its name the folder it seeds from. The magnet kept is
    // made of the hash and the name alone, so the passkey is written nowhere but in the torrent client.
    metainfo = await acquireDeps.mamTorrentFile(Number(mamId));
    // The search may have been dropped while MAM answered. Check before changing or claiming any download.
    assertSearching?.();
    const facts = torrentFacts(metainfo);
    hash = facts.hash;
    magnet = `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(facts.name)}`;
    seedPath = resolveTorrentFile(torrentDownloadDir, facts.name);
    // The same torrent known by its hash (got before from another source) is that download again, under the rules
    // of a download known by its link: never an audiobook's as an ebook, never another account's for another book.
    if (!prior) {
      prior = db.select().from(s.acquisitions).where(eq(s.acquisitions.hash, hash)).get();
      if (prior) refuseAudiobookAsEbook(prior);
      if (prior && !startsAgain(prior) && forAnotherBook(prior) && !hasPartInDownload(caller, prior)) throw Object.assign(new Error(RELEASE_TAKEN), { statusCode: 409 });
    }
  } else hash = magnetHash(magnet);
  const id = prior?.id || randomUUID();
  const title =
    metadata.title ||
    new URL(magnet).searchParams.get("dn") ||
    (kind === "ebook" ? "A new ebook" : "A new audiobook");
  const entry = {
    id,
    hash,
    magnet,
    backend: "local",
    remoteId: null,
    title,
    author: metadata.author || "Unknown author",
    // No cover of its own is "" (#763): never a sample book's.
    cover: metadata.cover?.startsWith("https://") ? metadata.cover : "",
    workId: metadata.workId || null,
    kind,
    language: metadata.language || null,
    narrator: metadata.narrator || null,
    mamTorrentId: mamId,
    seedPath,
    progress: 0,
    error: null,
    bookId: null,
    createdAt: prior?.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
  // MAM can reveal an existing pack only after fetching its torrent. Reject incompatible editions before
  // resetting that download, and commit the account, acquisition and pack rows together.
  sqlite.transaction(() => {
    const pack = prior ? packForJoin(prior, caller, metadata) : metadata.pack;
    if (prior && prior.hash !== hash) db.update(s.acquisitions).set({ hash, magnet }).where(eq(s.acquisitions.id, prior.id)).run();
    // A download that starts again for another book (#966) is the caller's now: the accounts whose download it was
    // leave it, so none of them reads a download of a book that is not its own.
    if (prior && startsAgain(prior) && forAnotherBook(prior))
      for (const row of db.select().from(s.userAcquisitions).where(eq(s.userAcquisitions.acquisitionId, prior.id)).all())
        if (row.userId !== caller) leaveAcquisition(row.userId, prior);
    startAcquisitionRecord(entry);
    if (pack) recordPack(id, pack);
    db.insert(s.userAcquisitions).values({userId: caller, acquisitionId: id}).onConflictDoNothing().run();
  })();
  try {
    // A private tracker's torrent is never shared into TorBox's cache (#911): the local client only.
    const route = mamId
      ? "local"
      : await chooseBackend(hash, !!getSecret("torbox"), (h) =>
          torbox(`torrents/checkcached?hash=${h}&format=list&list_files=false`),
        );
    let backend: "torbox" | "local" = route === "local" ? "local" : "torbox";
    if (backend === "torbox") {
      try {
        const form = new FormData();
        form.set("magnet", magnet);
        // Cache hits stay cache-only; misses ask TorBox to download the torrent.
        form.set(
          "add_only_if_cached",
          route === "torbox-cached" ? "true" : "false",
        );
        form.set("allow_zip", "false");
        const data = (await torbox("torrents/createtorrent", {
          method: "POST",
          body: form,
        })) as { torrent_id?: number };
        if (data.torrent_id === undefined || data.torrent_id === null)
          throw new Error(
            route === "torbox-cached"
              ? "The cached torrent is not ready."
              : "TorBox did not accept this torrent.",
          );
        setAcquisitionStatus(id, "preparing", {
          backend: "torbox",
          remoteId: String(data.torrent_id),
          updatedAt: Date.now(),
        });
      } catch {
        backend = "local";
      }
    }
    if (backend === "local") {
      // Refuse rather than queue a torrent that cannot download, e.g. when the VPN has no DNS.
      const health = await getTorrentHealth(15_000);
      if (health.status !== "ok") {
        console.warn(
          `Local torrent fallback refused for ${hash}: ${health.status} (${health.message})`,
        );
        // The record keeps the client's words for the administrator; another account that asked reads the plain line.
        if (userIsAdmin(caller)) throw new Error(health.message);
        throw Object.assign(new Error(accountTorrentHealth(health).message), { stored: health.message });
      }
      const session = await transmission<{
        "download-dir": string;
        "incomplete-dir": string;
        "incomplete-dir-enabled": boolean;
      }>("session-get");
      // Refuse an SSD incomplete directory, including when a shared client was configured accidentally.
      const root = torrentDownloadDir.replace(/\/complete\/?$/, "");
      if (
        session["incomplete-dir-enabled"] &&
        !session["incomplete-dir"].startsWith(root + "/")
      )
        throw new Error(
          "The torrent client’s incomplete folder must be on the media drive. Configure the dedicated Sonder queue.",
        );
      const torrent = await addTorrent(magnet, torrentDownloadDir, { metainfo });
      if (mamId) {
        if (torrent.hashString.toLowerCase() !== hash) throw new Error("The torrent client added another torrent than MyAnonamouse's.");
        // Seeds on with no ratio or idle limit (#911); a client that refuses is said in the log, the torrent stays.
        await keepSeeding(torrent.hashString).catch((error: Error) => console.warn(`MAM torrent ${hash}: seeding limits not lifted: ${error.message}`));
      }
      setAcquisitionStatus(id, "downloading", {
        backend: "local",
        remoteId: torrent.hashString,
        updatedAt: Date.now(),
      });
    }
    await refreshAcquisition(id);
    return db
      .select()
      .from(s.acquisitions)
      .where(eq(s.acquisitions.id, id))
      .get()!;
  } catch (error) {
    setAcquisitionStatus(id, "error", {
      error: (error as { stored?: string }).stored ?? (error as Error).message,
      updatedAt: Date.now(),
    });
    throw error;
  }
}
function createBook(
  job: Acquisition,
  files: {
    id: string;
    title: string;
    duration: number;
    chapters?: Chapter[];
    source: string;
    sourceType: "local" | "torbox";
  }[],
) {
  const id =
    job.backend === "torbox" ? `torbox-${job.remoteId}` : `local-${job.hash}`;
  const workId =
    job.workId || matchedWorkForMedia(job.title, job.author) || `work-${id}`;
  sqlite.transaction(() => {
    if (!db.select().from(s.editions).where(eq(s.editions.id, id)).get()) {
      db.insert(s.works)
        .values({
          id: workId,
          title: job.title,
          author: job.author,
          description:
            job.backend === "local"
              ? "Downloaded to your home server."
              : "Available from your TorBox cache.",
          genre: "Audiobook",
          year: new Date().getFullYear(),
        })
        .onConflictDoNothing()
        .run();
      db.insert(s.editions)
        .values({
          id,
          workId,
          // An acquisition stored by an older build may hold a sample book's cover: read as none (#763).
          cover: ownCover(job.cover, id),
          narrator: job.narrator || "Unknown narrator",
          language: job.language,
          releaseTitle: job.title,
          rating: 0,
          sourceLabel:
            job.backend === "local" ? "Your server · HDD" : "TorBox · Cached",
        })
        .run();
      db.insert(s.recordings)
        .values({ id: `recording-${id}`, editionId: id })
        .run();
      files.forEach((f, index) =>
        db
          .insert(s.tracks)
          .values({ ...f, recordingId: `recording-${id}`, index })
          .run(),
      );
    }
    for (const {userId} of db.select().from(s.userAcquisitions).where(eq(s.userAcquisitions.acquisitionId, job.id)).all()) {
      // A book the account removed while the download was on its way stays removed (#968), whether a search started
      // the download or the account did: Add to library and a Get by hand after the removal put it back.
      if (accountRemovedWork(userId, workId)) continue;
      db.delete(s.userHiddenLibrary).where(and(eq(s.userHiddenLibrary.userId, userId), eq(s.userHiddenLibrary.bookId, id))).run();
      db.insert(s.userLibrary).values({ userId, bookId: id, status: "unread", addedAt: Date.now() }).onConflictDoNothing().run();
    }
    claimWorkAudio(workId, id);
    // The book has a file: every account that has not removed it gets the recording, when some account has the book
    // (#968; also when the accounts of the download removed it meanwhile).
    shareWork(workId, Date.now(), id);
    setAcquisitionStatus(job.id, "ready", {
      progress: 1,
      error: null,
      bookId: id,
      updatedAt: Date.now(),
    });
  })();
  // A series book whose files carry an ASIN of another language is marked once the download is done (#897).
  void checkDownloadedLanguage(job.id).catch((error) => console.warn(`series language check: ${(error as Error).message}`));
  void autoLinkWorkRecordings(workId);
}
/** A pack is downloaded (ADR 0027): each of its books gets its own recording, and the acquisition is ready. */
async function finishPack(job: Acquisition, files: Parameters<typeof importPack>[1]) {
  const bookId = await importPack(job, files);
  setAcquisitionStatus(job.id, "ready", { progress: 1, error: null, bookId, updatedAt: Date.now() });
  // A book that joined while the files were read waits no longer.
  await assignWaitingPackWorks(job.id);
  void checkDownloadedLanguage(job.id).catch((error) => console.warn(`series language check: ${(error as Error).message}`));
}
const processing = new Set<string>();
// Completed files that fail validation won't change on the next refresh, so these end the job.
class InvalidTorrentError extends Error {}
/** Why a torrent gives no file for its book: it has no ebook, or a collection names none of its files after the book. */
const noEbookFile = (files: readonly { name: string }[]) =>
  files.some((file) => ebookFilePattern.test(file.name))
    ? "This torrent holds several ebooks and none is named after the book."
    : "This torrent contains no EPUB or PDF file.";
/** The finished torrent's ebook joins its book (#901); the download is then ready, with no audio edition. */
async function importEbookOf(job: Acquisition, file: Readable, name: string) {
  try {
    await importTorrentEbook(job, file, basename(name));
  } catch (error) {
    if (error instanceof InvalidEbookFileError) throw new InvalidTorrentError(error.message);
    throw error;
  }
  setAcquisitionStatus(job.id, "ready", { progress: 1, error: null, updatedAt: Date.now() });
}
export async function refreshAcquisition(id: string) {
  if (processing.has(id)) return;
  processing.add(id);
  try {
    const job = db
      .select()
      .from(s.acquisitions)
      .where(eq(s.acquisitions.id, id))
      .get();
    if (!job || isFinishedAcquisitionStatus(job.status) || job.status === "checking")
      return;
    if (job.backend === "local") {
      const torrent = await getTorrent(job.hash);
      if (!torrent) {
        setAcquisitionStatus(id, "error", {
          error:
            "This torrent is no longer in the local queue. Retry to add it again.",
          updatedAt: Date.now(),
        });
        return;
      }
      if (torrent.error) {
        db.update(s.acquisitions)
          .set({
            error:
              torrent.errorString ||
              "The torrent client reported a download error.",
            updatedAt: Date.now(),
          })
          .where(eq(s.acquisitions.id, id))
          .run();
        return;
      }
      setAcquisitionStatus(id, torrent.status === 0 ? "paused" : "downloading", {
        progress: torrent.percentDone,
        error: null,
        updatedAt: Date.now(),
      });
      if (job.kind === "ebook") {
        // Only the chosen file has to be complete; the torrent's other files may still arrive.
        const files = torrent.files.map((entry, index) => ({ ...entry, index }));
        const file = chooseEbookFile(files, job.title);
        if (!file) {
          // The file list is known once the metadata has come.
          if (torrent.files.length) throw new InvalidTorrentError(noEbookFile(files));
          return;
        }
        // Only the book's file is fetched: the torrent's other files (a collection's other books) are not wanted. A MAM
        // torrent is fetched whole (#911): it is seeded as it is.
        const others = job.mamTorrentId ? [] : files.filter((entry) => entry.index !== file.index && torrent.fileStats[entry.index]?.wanted !== false);
        if (others.length)
          await transmission("torrent-set", { ids: [job.hash], "files-unwanted": others.map((entry) => entry.index) }).catch(
            (error: Error) => console.warn(`ebook torrent ${job.id}: other files still wanted: ${error.message}`),
          );
        if (file.bytesCompleted < file.length) return;
        const path = resolveTorrentFile(torrent.downloadDir, file.name);
        if (!existsSync(path) || statSync(path).size !== file.length) return;
        await importEbookOf(job, createReadStream(path), file.name);
        return;
      }
      const files = torrent.files
        .map((file, index) => ({
          ...file,
          index,
          wanted: torrent.fileStats[index]?.wanted !== false,
        }))
        .filter((f) => audioPattern.test(f.name) && f.wanted)
        .sort((a, b) =>
          a.name.localeCompare(b.name, undefined, { numeric: true }),
        );
      // Transmission preallocates files. Their existence and on-disk length alone never prove completion.
      if (
        !files.length ||
        files.some((f) => f.bytesCompleted < f.length) ||
        torrent.percentDone < 1
      )
        return;
      if (isPackAcquisition(job.id)) {
        const stored = [];
        for (const file of files) {
          const path = resolveTorrentFile(torrent.downloadDir, file.name);
          if (!existsSync(path) || statSync(path).size !== file.length) return;
          stored.push({ key: String(file.index), name: file.name, path });
        }
        await finishPack(job, stored);
        return;
      }
      const ready = [];
      for (const file of files) {
        const path = resolveTorrentFile(torrent.downloadDir, file.name);
        if (!existsSync(path) || statSync(path).size !== file.length) return;
        let meta;
        try {
          meta = await parseFile(path, audioParseOptions);
        } catch {
          throw new InvalidTorrentError(
            "A completed torrent file could not be read as audio.",
          );
        }
        if (!meta.format.codec)
          throw new InvalidTorrentError("This torrent contains an invalid audio file.");
        ready.push({
          id: `local-${job.hash}-${ready.length}`,
          title: meta.common.title || file.name.split("/").pop() || "Chapter",
          duration: meta.format.duration || 0,
          chapters: normalizeChapters(
            meta.format.chapters,
            meta.format.duration || 0,
          ),
          source: path,
          sourceType: "local" as const,
        });
      }
      createBook(job, ready);
    } else {
      const torrent = (await torbox(`torrents/mylist?id=${job.remoteId}`)) as {
        download_present?: boolean;
        files?: { id: number; name: string; short_name?: string }[];
      };
      if (!torrent.download_present) return;
      if (job.kind === "ebook") {
        const file = chooseEbookFile(torrent.files || [], job.title);
        if (!file) throw new InvalidTorrentError(noEbookFile(torrent.files || []));
        // Loaded here: the ebook module loads the reader's, which the download queue does not need otherwise.
        const { publicFetch, ebookTimeouts } = await import("./ebooks.ts");
        const response = await publicFetch(await torboxUrl(Number(job.remoteId), file.id), {
          headers: { "Accept-Encoding": "identity" },
        });
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => {});
          throw new Error("TorBox did not give the ebook file. The download can retry shortly.");
        }
        // A transfer that stops sending fails after a minute, so it does not hold the queue (it is tried again).
        const limited = idleLimit(ebookTimeouts.idle);
        pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), limited).catch((error: Error) =>
          limited.destroy(error),
        );
        await importEbookOf(job, limited, file.short_name || file.name);
        return;
      }
      const files = (torrent.files || [])
        .filter((f) => audioPattern.test(f.name))
        .sort((a, b) =>
          a.name.localeCompare(b.name, undefined, { numeric: true }),
        );
      if (!files.length)
        throw new InvalidTorrentError("This torrent contains no supported audio files.");
      if (isPackAcquisition(job.id)) {
        await finishPack(job, files.map((f) => ({ key: String(f.id), name: f.name })));
        return;
      }
      createBook(
        job,
        files.map((f) => ({
          id: `torbox-${job.remoteId}-${f.id}`,
          title: f.short_name || f.name.split("/").pop() || "Chapter",
          duration: 0,
          source: JSON.stringify({
            torrentId: Number(job.remoteId),
            fileId: f.id,
          }),
          sourceType: "torbox" as const,
        })),
      );
    }
  } catch (error) {
    const fields = { error: (error as Error).message, updatedAt: Date.now() };
    if (error instanceof InvalidTorrentError) setAcquisitionStatus(id, "error", fields);
    else
      db.update(s.acquisitions)
        .set(fields)
        .where(eq(s.acquisitions.id, id))
        .run();
  } finally {
    processing.delete(id);
  }
}
export async function refreshQueue() {
  // Paused: downloads are not checked or imported. The torrents keep running in the client.
  if (isPaused("acquisitions")) return;
  const jobs = db
    .select()
    .from(s.acquisitions)
    .where(
      inArray(s.acquisitions.status, [...ACTIVE_ACQUISITION_STATUSES]),
    )
    .all();
  for (const job of jobs) {
    if (job.status === "checking") {
      if (Date.now() - job.updatedAt < 60000) continue; // A restart may have interrupted source selection. Stable hashes make retrying idempotent.
      try {
        setAcquisitionStatus(job.id, "error");
        const owner = db.select().from(s.userAcquisitions).where(eq(s.userAcquisitions.acquisitionId, job.id)).get();
        if (!owner) continue;
        await acquire(job.magnet, {
          title: job.title,
          author: job.author,
          cover: job.cover,
          workId: job.workId || undefined,
          language: job.language,
          narrator: job.narrator,
          userId: owner.userId,
        });
      } catch {}
    } else await refreshAcquisition(job.id);
  }
}

export type AcquisitionControl = "pause" | "resume" | "retry";

/**
 * Pause, resume or retry an acquisition (the control route without HTTP). Retry marks the
 * acquisition failed and starts it again for `userId`; pause and resume act on the local
 * torrent client and move the status between `paused` and `downloading`.
 */
export async function controlAcquisition(
  id: string,
  action: AcquisitionControl,
  userId: number,
  deps: {
    transmission?: typeof transmission;
    acquire?: typeof acquire;
  } = {},
) {
  const job = db
    .select()
    .from(s.acquisitions)
    .where(eq(s.acquisitions.id, id))
    .get();
  if (!job) throw new Error("This download could not be found.");
  if (action === "retry") {
    // The account may have changed its preference since cancelling. Check every served book before
    // changing the status or triggering a fresh attempt.
    for (const book of packWorks(id)) packForJoin(job, userId, { workId: book.workId });
    setAcquisitionStatus(id, "error");
    return (deps.acquire ?? acquire)(job.magnet, {
      title: job.title,
      author: job.author,
      cover: job.cover,
      workId: job.workId || undefined,
      language: job.language,
      narrator: job.narrator,
      userId,
    });
  }
  if (job.backend !== "local" || job.status === "ready")
    throw new Error("Only active local downloads can be paused or resumed.");
  await (deps.transmission ?? transmission)(
    action === "pause" ? "torrent-stop" : "torrent-start",
    { ids: [job.hash] },
  );
  setAcquisitionStatus(id, action === "pause" ? "paused" : "downloading", {
    error: null,
    updatedAt: Date.now(),
  });
  return { ok: true };
}

/** Whether the account removed the book the audio edition `editionId` belongs to (`accountRemovedWork`, #968). */
function removedBookOf(userId: number, editionId: string) {
  const workId = db.select({ workId: s.editions.workId }).from(s.editions).where(eq(s.editions.id, editionId)).get()?.workId;
  return !!workId && accountRemovedWork(userId, workId);
}

export const RELEASE_IS_AUDIOBOOK = "This release is already in the library as an audiobook.";
export const RELEASE_TAKEN = "This release is already downloading for another book.";

/**
 * Whether an account has a part in a download on its way (#966): it is one of its accounts, it sees the book the
 * download is for, or it is the administrator, who reads every download.
 */
export function hasPartInDownload(userId: number, job: Pick<Acquisition, "id" | "workId">) {
  return userIsAdmin(userId) || userHasAcquisition(userId, job.id) || (!!job.workId && workVisibleTo(userId, job.workId));
}

/**
 * An account leaves a download (#966): it is no longer one of its accounts, and the books the download is for stay
 * books the account waits for ("Not added", with Get). The download itself goes on.
 */
function leaveAcquisition(userId: number, job: Pick<Acquisition, "id" | "workId">) {
  db.delete(s.userAcquisitions).where(and(eq(s.userAcquisitions.userId, userId), eq(s.userAcquisitions.acquisitionId, job.id))).run();
  for (const workId of new Set([job.workId, ...packWorks(job.id).map((row) => row.workId)])) if (workId) trackWorkMediaState(userId, workId);
}

/** Whether the acquisition is one of the account's own (`user_acquisitions`). */
export function userHasAcquisition(userId: number, id: string) {
  return !!db
    .select()
    .from(s.userAcquisitions)
    .where(and(eq(s.userAcquisitions.userId, userId), eq(s.userAcquisitions.acquisitionId, id)))
    .get();
}

/**
 * An acquisition as an account that is not the administrator gets it (spec #964): the state of its own download.
 * Never the magnet link (a private tracker's carries the administrator's passkey), the hash, the client's ids or
 * folder, and never the stored error: the torrent client's own words, which can name paths on the server.
 */
export function accountAcquisition<T extends Acquisition>(job: T) {
  const { magnet: _magnet, hash: _hash, remoteId: _remoteId, mamTorrentId: _mamTorrentId, seedPath: _seedPath, ...rest } = job;
  return { ...rest, error: null };
}

/** A Get route's answer: the acquisition as it is for the administrator, `accountAcquisition` for anyone else. */
export function acquisitionFor<T extends Acquisition>(user: { role: "admin" | "user" }, job: T) {
  return user.role === "admin" ? job : accountAcquisition(job);
}

/** The account's own acquisitions, as `GET /api/acquisitions` answers an account that is not the administrator. */
export function accountAcquisitions(userId: number) {
  return db
    .select({ job: s.acquisitions })
    .from(s.acquisitions)
    .innerJoin(s.userAcquisitions, eq(s.userAcquisitions.acquisitionId, s.acquisitions.id))
    .where(eq(s.userAcquisitions.userId, userId))
    .all()
    .map(({ job }) => accountAcquisition(job));
}

const notFound = () => Object.assign(new Error("This download could not be found."), { statusCode: 404 });

/**
 * Retry or Cancel by an account that is not the administrator (spec #964): only a download of its own; another
 * account's reads as an unknown one. Retry starts a failed or cancelled download again. Cancel stops the download
 * when no other account waits for it; otherwise the account leaves it and it goes on for the others. The answer is
 * the same either way, so it tells nothing of another account.
 */
export async function controlOwnAcquisition(
  id: string,
  action: "retry" | "cancel",
  userId: number,
  deps: { acquire?: typeof acquire; cancel?: Parameters<typeof cancelAcquisition>[1] } = {},
) {
  if (!userHasAcquisition(userId, id)) throw notFound();
  const job = db.select().from(s.acquisitions).where(eq(s.acquisitions.id, id)).get();
  if (!job) throw notFound();
  if (action === "retry") {
    if (job.status !== "error" && job.status !== "cancelled")
      throw Object.assign(new Error("This download is not waiting for a retry."), { statusCode: 409 });
    return accountAcquisition(await controlAcquisition(id, "retry", userId, { acquire: deps.acquire }) as Acquisition);
  }
  if (!(CANCELLABLE_ACQUISITION_STATUSES as readonly string[]).includes(job.status))
    throw Object.assign(new Error("This download cannot be cancelled now."), { statusCode: 409 });
  const shared =
    db.select().from(s.userAcquisitions).where(eq(s.userAcquisitions.acquisitionId, id)).all().some((row) => row.userId !== userId);
  if (shared) leaveAcquisition(userId, job);
  else await cancelAcquisition(id, deps.cancel);
  return { ok: true };
}

/** Statuses a download can be cancelled in (#716): on its way or failed; not while it looks for a source, not once done. */
export const CANCELLABLE_ACQUISITION_STATUSES = ["preparing", "downloading", "paused", "error"] as const;

/**
 * Cancel a download (#716): stop and remove its torrent in the local client with its partial data, then mark it
 * `cancelled`, so the queue neither checks nor imports it again. Nothing else is touched: the work's other recordings,
 * its library rows and every listening position stay. A TorBox download has no local torrent; it is only marked. When
 * the client cannot remove the torrent the download is left as it was and the client's reason is thrown.
 * A torrent a recording in the library plays from (#966, `playsFromTorrent`) is never removed: the download is marked
 * cancelled, so the queue leaves it alone, and its torrent and files stay (`removed: false`).
 */
export async function cancelAcquisition(
  id: string,
  deps: { removeTorrent?: (hash: string) => Promise<void>; waitMs?: number; seedingSeconds?: (hash: string) => Promise<number | null> } = {},
) {
  // A refresh of this download in flight would write its status after ours: wait for it, then hold the next one off.
  const until = Date.now() + (deps.waitMs ?? 5000);
  while (processing.has(id)) {
    if (Date.now() > until) throw Object.assign(new Error("This download is being checked. Try again in a moment."), { statusCode: 409 });
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  processing.add(id);
  try {
    const job = db.select().from(s.acquisitions).where(eq(s.acquisitions.id, id)).get();
    if (!job) throw Object.assign(new Error("This download could not be found."), { statusCode: 404 });
    if (!(CANCELLABLE_ACQUISITION_STATUSES as readonly string[]).includes(job.status))
      throw Object.assign(
        new Error(job.status === "ready" ? "This download is finished; its recording stays." : job.status === "cancelled" ? "This download is already cancelled." : "This download is still finding a source."),
        { statusCode: 409 },
      );
    const local = job.backend !== "torbox";
    // A MAM torrent stays in the client and seeds on (#911) until it has seeded 72 hours; only then does Cancel remove it.
    const plays = local && playsFromTorrent(job);
    const keep = !plays && !!job.mamTorrentId && !(await mamSeededEnough(job.hash, deps.seedingSeconds));
    if (local && !keep && !plays) {
      try {
        await (deps.removeTorrent ?? removeTorrent)(job.hash);
      } catch (error) {
        // The torrent is still in the client: the download stays as it was, and the client's reason is the answer.
        throw Object.assign(new Error((error as Error).message), { statusCode: 502, cause: error });
      }
    }
    setAcquisitionStatus(id, "cancelled", { error: null, updatedAt: Date.now() });
    return { ok: true, removed: local && !keep && !plays, ...(keep ? { seeding: true } : {}) };
  } finally {
    processing.delete(id);
  }
}

/**
 * Whether a recording in the library plays from the torrent's files: a track of the edition the download made
 * (`local-<hash>`, also the one `bookId` names) or of a pack's edition for one of its books (`local-<hash>-<work>`),
 * or any track kept under the torrent's own ids (`local-<hash>-<n>`), wherever its recording was moved since.
 */
export function playsFromTorrent(job: Pick<Acquisition, "hash" | "bookId">) {
  const own = `local-${job.hash}`;
  return !!sqlite
    .prepare(
      `SELECT 1 FROM tracks t JOIN recordings r ON r.id=t.recording_id
       WHERE r.edition_id=? OR r.edition_id=? OR substr(r.edition_id,1,?)=? OR substr(t.id,1,?)=? LIMIT 1`,
    )
    .get(own, job.bookId ?? own, own.length + 1, `${own}-`, own.length + 1, `${own}-`);
}

/** Whether a MAM torrent has seeded its 72 hours, as the client counts them; not known (no answer) is not enough. */
async function mamSeededEnough(hash: string, seedingSeconds?: (hash: string) => Promise<number | null>) {
  const ask = seedingSeconds ?? (async (h: string) => (await getSeedingStates([h]))[0]?.secondsSeeding ?? null);
  return mamTorrentMayBeRemoved(await ask(hash).catch(() => null));
}

/** The download queue loop (ADR 0010): checks the torrents every 10 s and imports the finished ones. */
export const acquisitionsLoop: BackgroundProcess = {
  id: "acquisitions",
  intervalMs: 10_000,
  runAtStart: true,
  pausedBy: "acquisitions",
  tick: refreshQueue,
};

/** The error a replaced download of the user's own is marked with (spec #600, "Replacing the download on its way"). */
export const REPLACED_ERROR = "Replaced by a new recording.";

/** The acquisition behind the work's media state while it is queued (ADR 0011), the user's own or not; or null. */
function queuedWorkAcquisition(userId: number, workId: string) {
  const state = getWorkMediaState(userId, workId);
  if (state?.state !== "queued" || !state.acquisitionId) return null;
  const job = db
    .select()
    .from(s.acquisitions)
    .where(eq(s.acquisitions.id, state.acquisitionId))
    .get();
  if (!job || !isActiveAcquisitionStatus(job.status)) return null;
  return job;
}

/**
 * The user's own download for the work that is still on its way: the acquisition behind the work's media state while
 * it is queued (ADR 0011), or null. A work with playable audio is never queued, so a second recording replaces
 * nothing. Another account's download of a work in the user's library is queued for the user too (#968), and is not
 * the user's to replace: it answers null here, and `joinWorkDownload` is what Get does with it.
 */
export function activeWorkAcquisition(userId: number, workId: string) {
  const job = queuedWorkAcquisition(userId, workId);
  return job && userHasAcquisition(userId, job.id) ? job : null;
}

/**
 * Get for a work whose download another account started (one library for every account, #968): the user joins that
 * download, as one of its accounts, and no second one starts. Answers the download joined, or null when there is
 * none to join: the work is not in the user's library, nothing is on its way for it, or what is on its way is the
 * user's own. Cancel and Retry are the user's from then on as for any download of its own (`controlOwnAcquisition`:
 * its Cancel leaves a download others wait for).
 */
export function joinWorkDownload(userId: number, workId: string) {
  let job = queuedWorkAcquisition(userId, workId);
  // A removed but visible book can join the same download as a book in the library, without restoring
  // it before a possible late MAM rejection. Never expose another account's download on ordinary reads.
  if (!job && accountRemovedWork(userId, workId) && workVisibleTo(userId, workId) && !workHasPlayableAudio(workId)) {
    const id = sharedDownloadForGet(sqlite, userId, workId);
    if (id) job = db.select().from(s.acquisitions).where(eq(s.acquisitions.id, id)).get() ?? null;
  }
  if (!job || userHasAcquisition(userId, job.id)) return null;
  packForJoin(job, userId, { workId });
  db.insert(s.userAcquisitions).values({ userId, acquisitionId: job.id }).onConflictDoNothing().run();
  return job;
}

export type ReplacePreviousResult =
  | { action: "skipped_same_hash" }
  | { action: "stopped_local" }
  | { action: "detached_shared" }
  | { action: "detached_torbox"; note: string };

/** Detach or stop the caller's previous acquisition after a new one has started. */
export async function replacePreviousAcquisition(
  userId: number,
  previousAcquisitionId: string,
  newMagnet: string,
  /** The book the new download is for; a series pack that also serves other books only lets this one go. */
  workId?: string,
): Promise<ReplacePreviousResult> {
  const previous = db
    .select()
    .from(s.acquisitions)
    .where(eq(s.acquisitions.id, previousAcquisitionId))
    .get();
  if (!previous) return { action: "skipped_same_hash" };
  const newHash = mamLinkId(newMagnet) ? acquisitionOfLink(newMagnet)?.hash : magnetHash(newMagnet);
  if (previous.hash === newHash) return { action: "skipped_same_hash" };
  // A series pack that serves other books too keeps downloading for them (ADR 0027): only this book leaves it.
  const leaving = workId ?? previous.workId;
  if (leaving && isPackAcquisition(previous.id) && leavePack(previous.id, leaving).remaining > 0) return { action: "detached_shared" };

  const users = db
    .select()
    .from(s.userAcquisitions)
    .where(eq(s.userAcquisitions.acquisitionId, previousAcquisitionId))
    .all();
  const shared =
    users.length !== 1 ||
    users[0].userId !== userId ||
    users.some((row) => row.userId !== userId);

  if (shared) {
    db.delete(s.userAcquisitions)
      .where(
        and(
          eq(s.userAcquisitions.userId, userId),
          eq(s.userAcquisitions.acquisitionId, previousAcquisitionId),
        ),
      )
      .run();
    if (previous.workId) trackWorkMediaState(userId, previous.workId);
    return { action: "detached_shared" };
  }

  if (previous.backend === "torbox") {
    db.delete(s.userAcquisitions)
      .where(
        and(
          eq(s.userAcquisitions.userId, userId),
          eq(s.userAcquisitions.acquisitionId, previousAcquisitionId),
        ),
      )
      .run();
    return {
      action: "detached_torbox",
      note:
        "The previous TorBox download was not cancelled upstream; this account no longer tracks it.",
    };
  }

  db.delete(s.userAcquisitions)
    .where(
      and(
        eq(s.userAcquisitions.userId, userId),
        eq(s.userAcquisitions.acquisitionId, previousAcquisitionId),
      ),
    )
    .run();
  // A MAM torrent is never stopped (#911): it finishes and seeds on; only this book no longer waits for it.
  if (!isFinishedAcquisitionStatus(previous.status) && !previous.mamTorrentId) {
    try {
      await transmission("torrent-stop", { ids: [previous.hash] });
    } catch (error) {
      // Best effort: the acquisition is marked replaced whatever the client says; the refresh loop skips it.
      console.warn(`Stopping replaced torrent ${previous.hash} failed: ${(error as Error).message}`);
    }
  }
  setAcquisitionStatus(previousAcquisitionId, "error", {
    error: REPLACED_ERROR,
    updatedAt: Date.now(),
  });
  return { action: "stopped_local" };
}

/**
 * Get a recording for a work and, when asked to (`replaceActive`), replace the user's download for that work that is
 * still on its way: the new acquisition starts first, then the previous one is replaced. Without the flag, without a
 * work or without a download on its way this is `acquire` as it is. The answer gains `replaced` (the action) only when
 * something was replaced; an answer in `error` replaces nothing.
 *
 * This is a Get by hand (the Get routes call it), so for the work it names (#968):
 * - a work the user removed from their library is in it again, as Add to library puts it there;
 * - an audiobook another account's download is on its way for is joined (`joinWorkDownload`): the answer is that
 *   download, and the release asked for is not started.
 */
export async function acquireReplacing(
  magnet: string,
  metadata: Parameters<typeof acquire>[1] & { replaceActive?: boolean },
  acquireFn: typeof acquire = acquire,
): Promise<Acquisition & { replaced?: Exclude<ReplacePreviousResult["action"], "skipped_same_hash"> }> {
  const { replaceActive, ...rest } = metadata;
  const userId = rest.userId ?? 1;
  const held = (rest.pack || rest.workId) && acquisitionOfLink(magnet);
  if (held) packForJoin(held, userId, rest);
  const restore = rest.workId && accountRemovedWork(userId, rest.workId);
  if (rest.workId && db.select({ id: s.works.id }).from(s.works).where(eq(s.works.id, rest.workId)).get()) {
    const joined = rest.kind === "ebook" ? null : joinWorkDownload(userId, rest.workId);
    if (joined) {
      if (restore) addWorkToLibrary(userId, rest.workId);
      return joined;
    }
  }
  const previous = replaceActive && rest.workId ? activeWorkAcquisition(userId, rest.workId) : null;
  const job = await acquireFn(magnet, rest);
  // A MAM link can reveal a conflicting hash only inside acquire. A refusal must leave the removal intact.
  if (restore && rest.workId) addWorkToLibrary(userId, rest.workId);
  if (!previous || job.status === "error") return job;
  const result = await replacePreviousAcquisition(userId, previous.id, magnet, rest.workId);
  return result.action === "skipped_same_hash" ? job : { ...job, replaced: result.action };
}
