// Native Capacitor OfflineBackend backed by @capacitor/filesystem (Directory.Data) (ADR 0028).
// Streams audio files directly to native app storage via `Filesystem.downloadFile` (zero base64 / JS-bridge bloat).
// Dynamically imported by `src/native-shell.ts` only when running in native mode.
import type { PluginListenerHandle } from "@capacitor/core";
import type { OfflineAudioDownloadOptions, OfflineBackend } from "./offline-backend";

export type NativeFilesystemDeps = {
  directory: unknown;
  convertFileSrc(filePath: string): string;
  filesystem: {
    stat(options: { path: string; directory: unknown }): Promise<{ size: number; type?: "file" | "directory" }>;
    getUri(options: { path: string; directory: unknown }): Promise<{ uri: string }>;
    mkdir(options: { path: string; directory: unknown; recursive: boolean }): Promise<void>;
    downloadFile(options: {
      url: string;
      path: string;
      directory: unknown;
      headers?: Record<string, string>;
      progress?: boolean;
      recursive?: boolean;
    }): Promise<{ path?: string }>;
    deleteFile(options: { path: string; directory: unknown }): Promise<void>;
    rename(options: { from: string; to: string; directory: unknown; toDirectory: unknown }): Promise<void>;
    addListener(
      eventName: "progress",
      listenerFunc: (progress: { url: string; bytes: number; contentLength: number }) => void,
    ): Promise<PluginListenerHandle>;
  };
};

const ALLOWED_PICTURE_EXT = /\.(svg|png|jpe?g|webp|gif|avif)$/i;

function fnv1aHex(input: string, seed = 0x811c9dc5): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function hash16Hex(input: string): string {
  return `${fnv1aHex(input, 0x811c9dc5)}${fnv1aHex(`\0${input}`, 0x9e3779b9)}`;
}

/**
 * Produces a flat, collision-resistant, traversal-proof filename segment containing only `[A-Za-z0-9_-]`.
 * Always appends a 16-hex-char hash of the raw input so distinct keys never collide regardless of length or punctuation.
 */
export function sanitizeOfflineKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Invalid offline storage key.");
  const stem = trimmed
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80) || "file";
  return `${stem}_${hash16Hex(trimmed)}`;
}

export function audioStoragePath(trackId: string): string {
  return `sonder-audio/${sanitizeOfflineKey(trackId)}.audio`;
}

export function pictureStoragePath(apiPath: string): string {
  const clean = apiPath.trim().split(/[?#]/, 1)[0] ?? "";
  const extMatch = ALLOWED_PICTURE_EXT.exec(clean);
  const ext = extMatch ? `.${extMatch[1].toLowerCase()}` : "";
  const withoutExt = ext ? clean.slice(0, -ext.length) : clean;
  return `sonder-pictures/${sanitizeOfflineKey(withoutExt || clean)}${ext}`;
}

/** Whether the Filesystem plugin says for certain that there is no such file; any other failure tells nothing of it. */
export function isMissingFile(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === "OS-PLUG-FILE-0008" || (typeof message === "string" && /\bdoes not exist\b/i.test(message));
}

/** Where a download is written until it is complete: never the path of a file already kept. */
export const partialPath = (path: string) => `${path}.part`;

async function loadCapacitorFilesystemDeps(): Promise<NativeFilesystemDeps> {
  const [{ Capacitor }, { Directory, Filesystem }] = await Promise.all([
    import("@capacitor/core"),
    import("@capacitor/filesystem"),
  ]);
  return {
    directory: Directory.Data,
    convertFileSrc: (uri) => Capacitor.convertFileSrc(uri),
    filesystem: Filesystem as unknown as NativeFilesystemDeps["filesystem"],
  };
}

export async function createNativeOfflineBackend(
  depsOverride?: NativeFilesystemDeps,
): Promise<OfflineBackend> {
  const deps = depsOverride ?? (await loadCapacitorFilesystemDeps());
  const { filesystem, directory, convertFileSrc } = deps;

  const deleteSafe = async (path: string): Promise<void> => {
    try {
      await filesystem.deleteFile({ path, directory });
    } catch {
      // Missing file is already deleted.
    }
  };

  // Filesystem.downloadFile on Android does not create parent directories, even with recursive set.
  // mkdir may reject an existing directory (including one made by another concurrent save).
  const ensureParent = async (path: string): Promise<void> => {
    const parent = path.slice(0, path.lastIndexOf("/"));
    try {
      await filesystem.mkdir({ path: parent, directory, recursive: true });
    } catch (error) {
      const existing = await filesystem.stat({ path: parent, directory }).catch(() => null);
      if (existing?.type !== "directory") throw error;
    }
  };

  /** A file's size; null when there is certainly none (or an empty one). Throws when the plugin could not tell. */
  const sizeOf = async (path: string): Promise<number | null> => {
    try {
      const { size } = await filesystem.stat({ path, directory });
      if (typeof size !== "number") throw new Error("The device did not tell the file's size.");
      return size > 0 ? size : null;
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
  };

  /**
   * Downloads to a path of its own and puts the file in place once it is complete, so a file already there stays until
   * then; a download that fails removes only what it wrote.
   */
  const downloadInto = async (
    path: string,
    options: { url: string; headers?: Record<string, string>; progress: boolean; signal?: AbortSignal; expectedSize?: number | null; empty: string },
  ): Promise<number> => {
    const partial = partialPath(path);
    try {
      await filesystem.downloadFile({
        url: options.url,
        path: partial,
        directory,
        ...(options.headers ? { headers: options.headers } : {}),
        progress: options.progress,
        recursive: true,
      });
      options.signal?.throwIfAborted();
      const size = await sizeOf(partial);
      if (size === null) throw new Error(options.empty);
      if (options.expectedSize && size !== options.expectedSize) throw new Error("The downloaded file is incomplete.");
      await filesystem.rename({ from: partial, to: path, directory, toDirectory: directory });
      return size;
    } catch (error) {
      await deleteSafe(partial);
      throw error;
    }
  };

  return {
    audioSize: (trackId) => sizeOf(audioStoragePath(trackId)),

    async getAudioUrl(trackId: string): Promise<string | null> {
      const path = audioStoragePath(trackId);
      try {
        // A failed check says nothing of the file: the player tries it.
        const missing = await sizeOf(path).then((size) => size === null, () => false);
        if (missing) return null;
        const { uri } = await filesystem.getUri({ path, directory });
        return uri || null;
      } catch {
        return null;
      }
    },

    async downloadAudio(
      options: OfflineAudioDownloadOptions,
    ): Promise<{ size: number; mimeType: string }> {
      options.signal?.throwIfAborted();
      const path = audioStoragePath(options.trackId);
      await ensureParent(path);
      options.signal?.throwIfAborted();
      let handle: PluginListenerHandle | null = null;
      try {
        if (options.onProgress) {
          handle = await filesystem.addListener("progress", (event) => {
            if (event.url === options.url) {
              options.onProgress?.(event.bytes, event.contentLength);
            }
          });
        }
        const size = await downloadInto(path, {
          url: options.url,
          headers: options.headers,
          progress: !!options.onProgress,
          signal: options.signal,
          expectedSize: options.expectedSize,
          empty: "Downloaded audio file is empty.",
        });
        return { size, mimeType: options.mimeType || "audio/mpeg" };
      } finally {
        if (handle) {
          await handle.remove().catch((error) => {
            console.warn("NativeOfflineBackend: failed to remove progress listener", error);
          });
        }
      }
    },

    async removeAudio(id: string): Promise<void> {
      const path = audioStoragePath(id);
      await deleteSafe(path);
      await deleteSafe(partialPath(path));
    },

    async getPictureUrl(apiPath: string): Promise<string | null> {
      const path = pictureStoragePath(apiPath);
      try {
        const info = await filesystem.stat({ path, directory });
        if (!(typeof info.size === "number" && info.size > 0)) return null;
        const { uri } = await filesystem.getUri({ path, directory });
        return uri ? convertFileSrc(uri) : null;
      } catch {
        return null;
      }
    },

    async savePicture(
      apiPath: string,
      url: string,
      headers?: Record<string, string>,
    ): Promise<number> {
      const path = pictureStoragePath(apiPath);
      const existing = await sizeOf(path).catch(() => null);
      if (existing !== null) return existing;
      await ensureParent(path);
      return downloadInto(path, { url, headers, progress: false, empty: "Downloaded picture file is empty." });
    },

    async removePicture(apiPath: string): Promise<void> {
      await deleteSafe(pictureStoragePath(apiPath));
    },
  };
}
