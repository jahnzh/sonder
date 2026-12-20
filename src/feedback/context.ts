import { isNativeApp } from "../api-config";
import type { Route } from "../routes";

export type FeedbackPage = Exclude<Route["name"], "gallery" | "gallery-child" | "gallery-sheet">;
export type TrailEvent = { t: number; type: "tap" | "navigation" | "resize" | "visibility"; page: FeedbackPage;
  target?: "button" | "link" | "tab" | "switch" | "other"; x?: number; y?: number; visible?: boolean };
export type FeedbackSnapshot = {
  schema: 1; pressed_at: number; page: FeedbackPage;
  viewport: { width: number; height: number };
  device: { native: boolean; standalone: boolean; online: boolean };
  trail: TrailEvent[];
  recording?: { started_at: number; stopped_at: number; duration_ms: number; mode: "toggle" | "hold" };
};

const WINDOW_MS = 90_000;
const MAX_EVENTS = 150;
const dimension = (n: number) => Math.max(0, Math.min(16_384, Math.round(n)));

export function feedbackPage(name: Route["name"]): FeedbackPage {
  return name === "gallery" || name === "gallery-child" || name === "gallery-sheet" ? "unknown" : name;
}

/** A fixed-vocabulary trail: no input values, DOM text, URLs, book names, IDs or exception messages. */
export class FeedbackTrail {
  private events: TrailEvent[] = [];
  private page: FeedbackPage;
  constructor(page: FeedbackPage) { this.page = page; }
  private push(event: TrailEvent) {
    this.events.push(event);
    const cutoff = event.t - WINDOW_MS;
    while (this.events.length > MAX_EVENTS || (this.events[0]?.t ?? Infinity) < cutoff) this.events.shift();
  }
  private tap = (event: MouseEvent) => {
    const target = event.target;
    if (!(target instanceof Element) || target.closest("[data-feedback-ignore],[data-private],[data-feedback-private],input,textarea,select,[contenteditable=true]")) return;
    const control = target.closest("button,a,[role=button],[role=tab],[role=switch]");
    if (!control || control.closest("[data-private],[data-feedback-private]")) return;
    const role = control.getAttribute("role");
    const kind = role === "tab" ? "tab" : role === "switch" ? "switch" : control.tagName === "A" ? "link" : control.tagName === "BUTTON" ? "button" : "other";
    this.push({ t: Date.now(), type: "tap", page: this.page, target: kind, x: dimension(event.clientX), y: dimension(event.clientY) });
  };
  private resize = () => this.push({ t: Date.now(), type: "resize", page: this.page });
  private visibility = () => this.push({ t: Date.now(), type: "visibility", page: this.page, visible: document.visibilityState === "visible" });
  install(): () => void {
    document.addEventListener("click", this.tap, true);
    window.addEventListener("resize", this.resize, { passive: true });
    document.addEventListener("visibilitychange", this.visibility);
    return () => {
      document.removeEventListener("click", this.tap, true);
      window.removeEventListener("resize", this.resize);
      document.removeEventListener("visibilitychange", this.visibility);
      this.events = [];
    };
  }
  navigate(page: FeedbackPage): void {
    if (page === this.page) return;
    this.page = page;
    this.push({ t: Date.now(), type: "navigation", page });
  }
  current(since = Date.now() - WINDOW_MS): TrailEvent[] {
    return this.events.filter((event) => event.t >= since).slice(-MAX_EVENTS).map((event) => ({ ...event }));
  }
  snapshot(): FeedbackSnapshot {
    const now = Date.now();
    return {
      schema: 1, pressed_at: now, page: this.page,
      viewport: { width: dimension(innerWidth), height: dimension(innerHeight) },
      device: { native: isNativeApp(), standalone: !!window.matchMedia?.("(display-mode: standalone)").matches, online: navigator.onLine },
      trail: this.current(now - WINDOW_MS),
    };
  }
}

/**
 * Capture the visible layout as a redacted screenshot. Paint only visible box geometry and background colors:
 * never render text, images, input contents, canvases, iframes, CSS images, or a private subtree.
 * Running this after MediaRecorder.start keeps a slow layout pass from cutting off the start of speech.
 */
export async function captureRedactedScreenshot(): Promise<Blob | null> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const width = Math.min(2048, Math.max(1, Math.round(innerWidth)));
  const height = Math.min(2048, Math.max(1, Math.round(innerHeight)));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = getComputedStyle(document.body).backgroundColor || "#101510";
  ctx.fillRect(0, 0, width, height);
  const nodes = document.querySelectorAll("main,header,nav,section,dialog,button,[role=button],[role=tab]");
  // A bounded sample prevents a long library from blocking the recorder or the reader.
  for (let i = 0; i < Math.min(nodes.length, 700); i++) {
    const node = nodes[i];
    if (node.closest("[data-feedback-ignore],[data-private],[data-feedback-private],input,textarea,select,[contenteditable=true],iframe")) continue;
    const style = getComputedStyle(node);
    if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.bottom <= 0 || rect.left >= width || rect.top >= height) continue;
    const color = style.backgroundColor;
    if (color && color !== "transparent" && color !== "rgba(0, 0, 0, 0)") {
      ctx.fillStyle = color;
      ctx.fillRect(rect.left, rect.top, rect.width, rect.height);
    }
    if (node.matches("button,[role=button],[role=tab]")) {
      ctx.strokeStyle = "rgba(128,128,128,0.35)";
      ctx.strokeRect(rect.left, rect.top, rect.width, rect.height);
    }
  }
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.72));
}
