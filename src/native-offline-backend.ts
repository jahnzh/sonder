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

  return {
    async hasAudio(trackId: string): Promise<boolean> {
      try {
        const info = await filesystem.stat({ path: audioStoragePath(trackId), directory });
        return typeof info.size === "number" && info.size > 0;
      } catch {
        return false;
      }
    },

    async getAudioUrl(trackId: string): Promise<string | null> {
      const path = audioStoragePath(trackId);
      try {
        const info = await filesystem.stat({ path, directory });
        if (!(typeof info.size === "number" && info.size > 0)) return null;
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
        await filesystem.downloadFile({
          url: options.url,
          path,
          directory,
          ...(options.headers ? { headers: options.headers } : {}),
          progress: !!options.onProgress,
          recursive: true,
        });
        if (options.signal?.aborted) {
          await deleteSafe(path);
          options.signal.throwIfAborted();
        }
        const info = await filesystem.stat({ path, directory });
        if (!(typeof info.size === "number" && info.size > 0)) {
          await deleteSafe(path);
          throw new Error("Downloaded audio file is empty.");
        }
        return { size: info.size, mimeType: options.mimeType || "audio/mpeg" };
      } catch (error) {
        await deleteSafe(path);
        throw error;
      } finally {
        if (handle) {
          await handle.remove().catch((error) => {
            console.warn("NativeOfflineBackend: failed to remove progress listener", error);
          });
        }
      }
    },

    async removeAudio(id: string): Promise<void> {
      await deleteSafe(audioStoragePath(id));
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
      try {
        const existing = await filesystem.stat({ path, directory });
        if (typeof existing.size === "number" && existing.size > 0) return existing.size;
      } catch {
        // Not cached yet; download below.
      }
      await ensureParent(path);
      try {
        await filesystem.downloadFile({
          url,
          path,
          directory,
          ...(headers ? { headers } : {}),
          progress: false,
          recursive: true,
        });
        const info = await filesystem.stat({ path, directory });
        if (!(typeof info.size === "number" && info.size > 0)) {
          await deleteSafe(path);
          throw new Error("Downloaded picture file is empty.");
        }
        return info.size;
      } catch (error) {
        await deleteSafe(path);
        throw error;
      }
    },

    async removePicture(apiPath: string): Promise<void> {
      await deleteSafe(pictureStoragePath(apiPath));
    },
  };
}
