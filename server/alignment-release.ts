// Single Sonder server. The deployer owns the drain file until both health paths pass.
// A new nonce for each attempt rules out a stale acknowledgement after a crash.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ModalFallbackConfig } from "./alignment-modal-budget.ts";

const root = () => resolve(process.env.DATA_DIR || "data", "worker-releases");

export function releaseDraining(host: string) {
  return (host === "lisa" || host === "wsl") && existsSync(resolve(root(), host + ".drain"));
}

export function acknowledgeDrain(host: string, idle: () => boolean, route: () => { sshTarget: string; workerUrl: string }) {
  if (!releaseDraining(host) || !idle()) return;
  const file = resolve(root(), host + ".drain");
  const nonce = readFileSync(file, "utf8");
  if (!/^[a-f0-9]{32}$/.test(nonce)) return;
  const ack = file + ".ack";
  const { sshTarget, workerUrl } = route();
  const url = new URL(workerUrl);
  if (url.username || url.password || url.search || url.hash || !["https:", "http:"].includes(url.protocol)) return;
  const content = JSON.stringify({ nonce, sshTarget, workerUrl });
  if (existsSync(ack) && readFileSync(ack, "utf8") === content) return;
  writeFileSync(ack + ".new", content, { mode: 0o600 });
  renameSync(ack + ".new", ack);
}

// Read for new sandboxes only. Reconnection always uses the existing sandbox id.
export function selectedModalImage(config: Pick<ModalFallbackConfig, "workspace" | "environment" | "appName">, sparseSync = false) {
  const file = resolve(root(), "modal.json");
  if (!existsSync(file)) {
    if (sparseSync) throw new Error("Sparse Modal requires a managed image");
    return null;
  }
  const { current } = JSON.parse(readFileSync(file, "utf8"));
  if (current?.workspace !== config.workspace || current.environment !== (config.environment ?? "") ||
      current.app !== config.appName || current.protocol !== 1 || !/^im-[a-zA-Z0-9]+$/.test(current.imageId) ||
      !/^[a-f0-9]{40}$/.test(current.revision) || !/^[a-f0-9]{64}$/.test(current.manifest)) {
    throw new Error("Incompatible Modal release");
  }
  if (sparseSync && current.sparseSync !== "adaptive-en-v1")
    throw new Error("Modal image lacks adaptive English sparse sync");
  return current.imageId as string;
}
