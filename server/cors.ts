import type { FastifyReply, FastifyRequest } from "fastify";

export const DEFAULT_CORS_ORIGINS = [
  "capacitor://localhost",
  "https://localhost",
  "http://localhost",
] as const;

export const CORS_ALLOW_METHODS = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS";
export const CORS_ALLOW_HEADERS =
  "Authorization, Content-Type, X-Sonder-User-Id, X-Sonder-Device-Id, X-Sonder-Feedback-Id, X-Sonder-Download, X-Sonder-Map-Version, Range, If-Range";
export const CORS_EXPOSE_HEADERS =
  "X-Sonder-Media-Source, X-Sonder-Media-Version, Retry-After, Content-Range, Accept-Ranges, Content-Length";

function normalizeOrigin(value: string): string | null {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "*") return null;
  try {
    const parsed = new URL(trimmed);
    if (!parsed.host || (parsed.pathname && parsed.pathname !== "/")) return null;
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

export function allowedCorsOrigins(extra = process.env.CORS_ORIGINS): Set<string> {
  const allowed = new Set<string>(DEFAULT_CORS_ORIGINS);
  if (extra) {
    for (const part of extra.split(",")) {
      const normalized = normalizeOrigin(part);
      if (normalized) allowed.add(normalized);
    }
  }
  return allowed;
}

export function isAllowedCorsOrigin(origin: string | undefined, extra = process.env.CORS_ORIGINS): boolean {
  if (!origin) return false;
  const normalized = normalizeOrigin(origin);
  return normalized !== null && allowedCorsOrigins(extra).has(normalized);
}

function appendVaryOrigin(reply: FastifyReply): void {
  const existing = reply.getHeader("vary");
  if (!existing) {
    reply.header("Vary", "Origin");
    return;
  }
  const values = (Array.isArray(existing) ? existing.join(",") : String(existing))
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (!values.some((v) => v.toLowerCase() === "origin")) {
    reply.header("Vary", [...values, "Origin"].join(", "));
  }
}

export function applyCorsHeaders(req: FastifyRequest, reply: FastifyReply, preflight = false): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== "string" || !origin) return false;
  appendVaryOrigin(reply);
  if (!isAllowedCorsOrigin(origin)) return false;
  reply.header("Access-Control-Allow-Origin", origin);
  if (preflight) {
    reply.header("Access-Control-Allow-Methods", CORS_ALLOW_METHODS);
    reply.header("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
    reply.header("Access-Control-Max-Age", "86400");
  } else {
    reply.header("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
  }
  return true;
}
