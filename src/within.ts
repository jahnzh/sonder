// A step of the start that may never settle gets a time limit (#1080): a plugin call without an answer, or a device
// database that does not open, must not hold the first screen.
/** `work`'s result, or a rejection when it has not settled within `ms`. The work itself goes on. */
export function within<T>(ms: number, work: PromiseLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No answer within ${ms} ms.`)), ms);
    Promise.resolve(work).then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * How long Listen and Read wait for the server when this device keeps the book: then the kept copy opens. Whether the
 * server answers decides it, not whether the device reports a network, which may lead nowhere.
 */
export const KEPT_COPY_WAIT_MS = 2_000;

/** How long a server may take to begin its answer, and how long it may then send nothing. */
export type TimeLimits = { answer: number; silence: number };
/** The longest silence inside an answer that began: a slow line that still delivers is never cut off (#1080). */
export const SILENCE_MS = 30_000;
/** The longest wait for an answer to begin while the server answers other requests: a stuck request holds up later ones. */
export const BEGIN_MS = 120_000;
/** A small request of the start: 10 s for the server to answer. */
export const READ_LIMITS: TimeLimits = { answer: 10_000, silence: SILENCE_MS };

/**
 * Time limits of one request. A network without internet leaves a request open for minutes, and what waits for it with
 * it. A time-out is no answer for the shell's offline line, unlike a request this tab aborted itself.
 */
export function timeLimit(limits: TimeLimits) {
  const abort = new AbortController();
  const after = (ms: number) => setTimeout(() => abort.abort(new DOMException("The server did not answer.", "TimeoutError")), ms);
  let timer = after(limits.answer);
  return {
    signal: abort.signal,
    /** The answer began, or more of it arrived: the silence is counted from here. */
    heard() {
      clearTimeout(timer);
      timer = after(limits.silence);
    },
    done: () => clearTimeout(timer),
  };
}

/** An answer's text; `heard` is called for every piece that arrives. */
export async function readText(response: Response, heard: () => void): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return response.text();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    heard();
    text += decoder.decode(value, { stream: true });
  }
}
/** An answer's JSON; `heard` is called for every piece that arrives. */
export const readJson = async (response: Response, heard: () => void): Promise<any> =>
  response.body ? JSON.parse(await readText(response, heard)) : response.json();
