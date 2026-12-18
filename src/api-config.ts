// Central API origin, Bearer token, and device ID configuration for web and Capacitor mobile apps (ADR 0028).
// On web (`isNativeApp() === false`), `getServerOrigin()` is "" and all relative `/api/...` paths stay unchanged.

export const DEFAULT_NATIVE_SERVER_ORIGIN = "https://sonder.pecori.no";

const SERVER_ORIGIN_KEY = "sonder-server-origin";
const AUTH_TOKEN_KEY = "sonder-auth-token";
const DEVICE_ID_KEY = "sonder-device-id";
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;

let nativeOverride: boolean | null = null;
let activeUserId: number | null = null;
const authChangeListeners = new Set<() => void>();

/** Subscribe to auth token clears or server origin changes (e.g., to revoke cached auth blob URLs). */
export function onAuthContextChange(listener: () => void): () => void {
  authChangeListeners.add(listener);
  return () => {
    authChangeListeners.delete(listener);
  };
}

function notifyAuthContextChange(): void {
  for (const listener of authChangeListeners) listener();
}

export function getActiveUserId(): number | null {
  return activeUserId;
}

export function setActiveUserId(id: number | null): void {
  activeUserId = id;
}

function storage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function isNativeApp(): boolean {
  if (nativeOverride !== null) return nativeOverride;
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return cap?.isNativePlatform?.() === true;
}

/** Test-only override for `isNativeApp()`. Pass `null` to restore detection. */
export function setNativeAppForTesting(value: boolean | null): void {
  nativeOverride = value;
}

/**
 * Validates and normalizes a server origin (`http:` or `https:`, valid host, no path/query/hash/trailing slash).
 * Throws an Error with a user-facing message if invalid.
 */
export function normalizeServerOrigin(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Enter a server address.");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Enter a valid http:// or https:// server address.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Server address must start with http:// or https://.");
  }
  if (!parsed.host) {
    throw new Error("Enter a valid server address.");
  }
  return parsed.origin.replace(/\/+$/, "");
}

export function getServerOrigin(): string {
  if (!isNativeApp()) return "";
  const stored = storage()?.getItem(SERVER_ORIGIN_KEY);
  if (stored) {
    try {
      return normalizeServerOrigin(stored);
    } catch {
      // Fall through to default if stored value is corrupted.
    }
  }
  return DEFAULT_NATIVE_SERVER_ORIGIN;
}

export function setServerOrigin(url: string): string {
  const normalized = normalizeServerOrigin(url);
  const previous = storage()?.getItem(SERVER_ORIGIN_KEY);
  storage()?.setItem(SERVER_ORIGIN_KEY, normalized);
  if (previous && previous !== normalized) notifyAuthContextChange();
  return normalized;
}

export function apiUrl(path: string): string {
  if (/^(?:https?:|blob:|data:|capacitor:)/i.test(path)) return path;
  if (path === "/api" || path.startsWith("/api/")) {
    const origin = getServerOrigin();
    return origin ? `${origin}${path}` : path;
  }
  return path;
}

export function isApiRequestUrl(url: string): boolean {
  if (url === "/api" || url.startsWith("/api/") || url.startsWith("/api?")) return true;
  let parsed: URL;
  try {
    const base = typeof location !== "undefined" && location.href ? location.href : undefined;
    parsed = base ? new URL(url, base) : new URL(url);
  } catch {
    return false;
  }
  if (parsed.pathname !== "/api" && !parsed.pathname.startsWith("/api/")) return false;
  const configuredOrigin = getServerOrigin();
  if (configuredOrigin) return parsed.origin === configuredOrigin;
  if (typeof location !== "undefined" && location.origin) {
    return parsed.origin === location.origin;
  }
  return false;
}

export function getAuthToken(): string | null {
  const token = storage()?.getItem(AUTH_TOKEN_KEY);
  return token && token.trim() ? token : null;
}

export function setAuthToken(token: string | null): void {
  const s = storage();
  if (!s) return;
  if (token && token.trim()) {
    s.setItem(AUTH_TOKEN_KEY, token.trim());
  } else {
    s.removeItem(AUTH_TOKEN_KEY);
    notifyAuthContextChange();
  }
}

export function getOrCreateDeviceId(): string {
  const s = storage();
  const existing = s?.getItem(DEVICE_ID_KEY);
  if (existing && DEVICE_ID_PATTERN.test(existing)) return existing;
  const generated = crypto.randomUUID();
  s?.setItem(DEVICE_ID_KEY, generated);
  return generated;
}
