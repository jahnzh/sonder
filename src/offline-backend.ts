// Platform offline storage seam for "Keep on this device" (ADR 0028).
// Defaults to `null` on web so existing IndexedDB / Cache API / Service Worker paths stay untouched.
// Capacitor Phase 3 registers a native filesystem backend via `registerOfflineBackend`.

export type OfflineAudioDownloadOptions = {
  trackId: string;
  recordingId: string;
  url: string;
  headers?: Record<string, string>;
  mimeType?: string;
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
};

export interface OfflineBackend {
  hasAudio(trackId: string): Promise<boolean>;
  getAudioUrl(trackId: string): Promise<string | null>;
  downloadAudio(options: OfflineAudioDownloadOptions): Promise<{ size: number; mimeType: string }>;
  removeAudio(recordingId: string): Promise<void>;
  getPictureUrl(apiPath: string): Promise<string | null>;
  savePicture(apiPath: string, url: string, headers?: Record<string, string>): Promise<number>;
  removePicture(apiPath: string): Promise<void>;
}

let offlineBackend: OfflineBackend | null = null;

export function registerOfflineBackend(backend: OfflineBackend | null): void {
  offlineBackend = backend;
}

export function getOfflineBackend(): OfflineBackend | null {
  return offlineBackend;
}
