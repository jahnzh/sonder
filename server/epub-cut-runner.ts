import { Worker } from "node:worker_threads";
import type { cutEpub } from "./epub-cut.ts";

type Cut = Awaited<ReturnType<typeof cutEpub>>;
export const cutCounts = { started: 0 };

/** One cold cut at a time. Queue paths, so waiting books consume neither threads nor file buffers. */
let idle = Promise.resolve();
export function cutOffThread(source: string) {
  const result = idle.then(() => run(source));
  idle = result.then(() => {}, () => {});
  return result;
}

// Reuse the parser for a burst of imports, then release its heap. Never keep Node alive between books.
let spare: Worker | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;
async function run(source: string) {
  clearTimeout(expiry);
  const worker = spare ?? new Worker(new URL("./epub-cut-worker.ts", import.meta.url), {
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 512 },
  });
  spare = undefined;
  worker.ref();
  cutCounts.started++;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await new Promise<Cut | { error: string; code?: string; errno?: number; syscall?: string }>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("The EPUB reader stopped before finishing this book.")));
      timer = setTimeout(() => reject(new Error("Reading the EPUB took too long.")), 300_000);
      worker.postMessage(source);
    });
    worker.removeAllListeners("error");
    worker.removeAllListeners("exit");
    spare = worker;
    worker.unref();
    expiry = setTimeout(() => {
      spare = undefined;
      void worker.terminate();
    }, 5_000).unref();
    if ("error" in result) {
      const { error, ...details } = result;
      throw Object.assign(new Error(error), details);
    }
    return result;
  } finally {
    clearTimeout(timer);
    if (spare !== worker) await worker.terminate();
  }
}
