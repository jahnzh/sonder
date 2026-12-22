// A step of the start that may never settle gets a time limit (#1080): a plugin call without an answer, or a device
// database that does not open, must not hold the first screen.
/** `work`'s result, or a rejection when it has not settled within `ms`. The work itself goes on. */
export function within<T>(ms: number, work: PromiseLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No answer within ${ms} ms.`)), ms);
    Promise.resolve(work).then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
