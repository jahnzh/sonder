// The parts of the app that are files of their own (`import()`), asked for through one place, so that a file that
// cannot be loaded is a known state and not an error nobody catches (#908). Two things keep a file away:
// - "unreached": there was no answer (no connection), or an error of the server;
// - "gone": the server was updated since this page was opened, and the file's name is of the earlier build. The server
//   then answers 404, or the app's own page (index.html) in the file's place.
//
// A failed `import()` can be remembered for the life of the page: the browser then never asks again for the same
// address. So once it failed, the address is asked for with `fetch` first, which also tells the two states apart, and
// a file that is there is imported under an address of its own (`?again=1`). The file's own imports are of the files
// this page already runs, so nothing is loaded twice.

import { within } from "./within";

export type FileFailure = "unreached" | "gone";

export class FileNotLoaded extends Error {
  constructor(readonly failure: FileFailure, options?: ErrorOptions) {
    super(failure === "gone" ? "The app has been updated. Reload it." : "A part of the app could not be loaded.", options);
    this.name = "FileNotLoaded";
  }
}

/** The address the import in `load` names, as the build wrote it there; null when it cannot be read. */
export function importedFile(load: () => unknown, base: string): string | null {
  const named = /\bimport\(\s*(["'`])([^"'`]+)\1/.exec(load.toString())?.[2];
  return named ? new URL(named, base).href : null;
}

/** What the server says of a file: there, gone, or no answer that tells. Only the head of the answer is taken. */
export async function askFor(url: string, ask: typeof fetch, wait: number): Promise<"there" | FileFailure> {
  // Not a HEAD: the service worker answers only a GET from its cache.
  const request = new AbortController();
  try {
    const answer = await within(wait, ask(url, { cache: "no-store", signal: request.signal }));
    if (answer.status === 404 || answer.status === 410) return "gone";
    if (!answer.ok) return "unreached";
    return /javascript/i.test(answer.headers.get("content-type") ?? "") ? "there" : "gone";
  } catch {
    return "unreached";
  } finally {
    // The file itself is for the import, which may still be on its way.
    request.abort();
  }
}

/**
 * Whether an import failed because the file, or one it imports, did not come: the browser's own TypeError, known by its
 * message in Chromium, Firefox and WebKit. Any other error is of the file's own code, also a TypeError.
 */
const didNotCome = (error: unknown) =>
  error instanceof TypeError &&
  /^(Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script (failed|is canceled))/i.test(error.message);

/** How long a file may take before the page says it could not be loaded: a network without internet never answers. */
const FILE_WAIT_MS = 15_000;

type Browser = { base: string; fetch: typeof fetch; importAt: (url: string) => Promise<unknown>; wait: number };
const browser: Browser = {
  base: import.meta.url,
  fetch: (...args) => fetch(...args),
  importAt: (url) => import(/* @vite-ignore */ url),
  wait: FILE_WAIT_MS,
};

/** A file of the app: a call loads it, and `arrival` resolves once any import of it came, also one past its time. */
export type OwnFile<Module> = (() => Promise<Module>) & { readonly arrival: Promise<Module> };

/**
 * Loads a file of the app: `ownFile(() => import("./pages/settings-page"))`. Each call that finds it not loaded yet
 * asks for it again; one that fails rejects with `FileNotLoaded`. An error of the file's own code, thrown while it
 * starts, is passed on as it is: asking again does not help.
 */
export function ownFile<Module>(load: () => Promise<Module>, { base, fetch, importAt, wait }: Browser = browser): OwnFile<Module> {
  let loaded: Module | null = null;
  let asking: Promise<Module> | null = null;
  let failures = 0;
  let arrived!: (module: Module) => void;
  const arrival = new Promise<Module>((resolve) => { arrived = resolve; });
  // An import cannot be stopped: one that comes after its time still brings the file.
  const take = async (file: Promise<Module>) => {
    let failed = false;
    const came = file.then((module) => {
      loaded ??= module;
      arrived(loaded);
      return loaded;
    });
    came.catch(() => { failed = true; });
    try {
      return await within(wait, came);
    } catch (error) {
      failures++;
      throw failed ? error : new FileNotLoaded("unreached", { cause: error });
    }
  };
  const attempt = async (): Promise<Module> => {
    const until = Date.now() + wait;
    let cause: unknown;
    if (!failures) {
      try {
        return await take(load());
      } catch (error) {
        // Out of time: the import goes on, and nothing more is asked for beside it.
        if (error instanceof FileNotLoaded) throw error;
        cause = error;
      }
    }
    const url = importedFile(load, base);
    const answer = url ? await askFor(url, fetch, Math.max(0, until - Date.now())) : "unreached";
    if (loaded) return loaded;
    if (!url || answer !== "there") throw new FileNotLoaded(answer === "gone" ? "gone" : "unreached", { cause });
    const again = new URL(url);
    again.searchParams.set("again", String(failures));
    try {
      return await take(importAt(again.href) as Promise<Module>);
    } catch (error) {
      throw didNotCome(error) ? new FileNotLoaded("unreached", { cause: error }) : error;
    }
  };
  // One request at a time, also for two callers; an earlier import that comes first ends it.
  const file = async () => loaded ?? (asking ??= Promise.race([arrival, attempt()]).finally(() => { asking = null; }));
  return Object.assign(file, { arrival });
}
