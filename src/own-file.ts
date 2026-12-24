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

/** What the server says of a file: there, gone, or no answer that tells. */
export async function askFor(url: string, ask: typeof fetch): Promise<"there" | FileFailure> {
  try {
    const answer = await ask(url, { cache: "no-store" });
    void answer.body?.cancel().catch(() => {});
    if (answer.status === 404 || answer.status === 410) return "gone";
    if (!answer.ok) return "unreached";
    return /javascript/i.test(answer.headers.get("content-type") ?? "") ? "there" : "gone";
  } catch {
    return "unreached";
  }
}

type Browser = { base: string; fetch: typeof fetch; importAt: (url: string) => Promise<unknown> };
const browser: Browser = {
  base: import.meta.url,
  fetch: (...args) => fetch(...args),
  importAt: (url) => import(/* @vite-ignore */ url),
};

/**
 * Loads a file of the app: `ownFile(() => import("./pages/settings-page"))`. Each call that finds it not loaded yet
 * asks for it again; one that fails rejects with `FileNotLoaded`.
 */
export function ownFile<Module>(load: () => Promise<Module>, { base, fetch, importAt }: Browser = browser): () => Promise<Module> {
  let loaded: Promise<Module> | null = null;
  let failures = 0;
  const attempt = async (): Promise<Module> => {
    let cause: unknown;
    if (!failures)
      try {
        return await load();
      } catch (error) {
        failures++;
        cause = error;
      }
    const url = importedFile(load, base);
    const answer = url ? await askFor(url, fetch) : "unreached";
    if (!url || answer !== "there") throw new FileNotLoaded(answer === "gone" ? "gone" : "unreached", { cause });
    const again = new URL(url);
    again.searchParams.set("again", String(failures));
    try {
      return (await importAt(again.href)) as Module;
    } catch (error) {
      failures++;
      throw new FileNotLoaded("unreached", { cause: error });
    }
  };
  // One request at a time, also for two callers; a failure is not kept.
  return () => (loaded ??= attempt().catch((error) => {
    loaded = null;
    throw error;
  }));
}
