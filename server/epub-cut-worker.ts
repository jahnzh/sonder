// Pure EPUB processing only. The API owns the database, catalog lookups and place migration.
import { parentPort } from "node:worker_threads";
import { readFile } from "node:fs/promises";
import { cutEpub } from "./epub-cut.ts";

parentPort!.on("message", async (source: string) => {
  try {
    parentPort!.postMessage(await cutEpub(await readFile(source)));
  } catch (error) {
    // Structured-cloning an Error alone loses the I/O details the API uses to return a retryable 503.
    const { code, errno, syscall } = error as NodeJS.ErrnoException;
    parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error), code, errno, syscall });
  }
});
