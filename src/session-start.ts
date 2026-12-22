// The start of the app (#1080): which account it opens for. The account stored on this device opens it at once and the
// server's answer follows; only a device that stores no account waits for the server, and never without an end.
// Free of React and the DOM, so it is testable in Node.
import type { Account } from "./components/SignIn";
import { within } from "./within";

/** What the server answers on `/auth/status`, and what this device keeps of it under `auth`. */
export type AuthState = { required?: boolean; authenticated?: boolean; user?: Account | null };

/** The device database that has not answered by now is treated as holding nothing. */
export const STORED_ACCOUNT_MS = 3_000;
/** The server that has not answered by now is out of reach: a network without internet leaves a request open for minutes. */
export const STATUS_ANSWER_MS = 10_000;

export type SessionStart = {
  /** Reads the account this device keeps. */
  stored: () => PromiseLike<AuthState | undefined>;
  /** Asks the server; the signal ends the request when its time is up. */
  status: (signal: AbortSignal) => Promise<AuthState>;
  /** False once something else decided the session: a sign-in, a sign-out, a refused request, a newer start. */
  live: () => boolean;
  /** Opens the app from the device's record, before the server's answer or in place of it. */
  fromDevice: (state: AuthState) => void;
  /** The server's answer. */
  fromServer: (state: AuthState) => void;
  /** No answer and nothing stored: there is nothing to open. */
  unreachable: () => void;
};

export async function startSession(start: SessionStart, limits = { stored: STORED_ACCOUNT_MS, status: STATUS_ANSWER_MS }): Promise<void> {
  let opened = false;
  let answered = false;
  const stored = within(limits.stored, start.stored()).catch(() => undefined);
  // A record that says signed out waits for the server: its session may be valid again.
  const early = stored.then((state) => {
    if (answered || !start.live() || !state?.authenticated || !state.user) return;
    opened = true;
    start.fromDevice(state);
  });
  const abort = new AbortController();
  try {
    const state = await within(limits.status, start.status(abort.signal));
    answered = true;
    if (start.live()) start.fromServer(state);
  } catch {
    // A time-out counts as no answer for the shell's offline line, which an abort of the tab's own does not.
    abort.abort(new DOMException("The server did not answer.", "TimeoutError"));
    await early;
    if (opened || !start.live()) return;
    const state = await stored;
    if (state) start.fromDevice(state);
    else start.unreachable();
  }
}
