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

export type TimeLimits = { answer: number; body: number };
/** A read of the start: 10 s for the server to answer, then 30 s for what it sends. */
export const READ_LIMITS: TimeLimits = { answer: 10_000, body: 30_000 };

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
    /** The answer began: its body has a limit of its own. */
    answered() {
      clearTimeout(timer);
      timer = after(limits.body);
    },
    done: () => clearTimeout(timer),
  };
}
