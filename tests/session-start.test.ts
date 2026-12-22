import { test } from "node:test";
import assert from "node:assert/strict";
import { startSession, type AuthState } from "../src/session-start.ts";

const user = { id: 1, username: "admin", role: "admin" as const };
const signedIn: AuthState = { required: true, authenticated: true, user };
const never = <T>() => new Promise<T>(() => {});
const limits = { stored: 20, status: 40 };

/** Runs a start and returns what it decided, in order. */
async function run(stored: () => PromiseLike<AuthState | undefined>, status: (signal: AbortSignal) => Promise<AuthState>, live = () => true) {
  const said: string[] = [];
  const note = (by: string) => (state: AuthState) => void said.push(`${by}:${state.authenticated === true}`);
  await startSession({ stored, status, live, fromDevice: note("device"), fromServer: note("server"), unreachable: () => said.push("unreachable") }, limits);
  return said;
}

test("the stored account opens the app when the request fails at once, and when it is never answered", async () => {
  assert.deepEqual(await run(async () => signedIn, async () => { throw new TypeError("Failed to fetch"); }), ["device:true"]);
  assert.deepEqual(await run(async () => signedIn, never), ["device:true"]);
});

test("the server's answer follows the stored account, also when it says signed out", async () => {
  const later = (state: AuthState) => new Promise<AuthState>((resolve) => setTimeout(() => resolve(state), 10));
  assert.deepEqual(await run(async () => signedIn, () => later(signedIn)), ["device:true", "server:true"]);
  assert.deepEqual(await run(async () => signedIn, () => later({ required: true, authenticated: false })), ["device:true", "server:false"]);
});

test("a device database that does not answer or fails never holds the start", async () => {
  assert.deepEqual(await run(never, async () => signedIn), ["server:true"]);
  assert.deepEqual(await run(never, never), ["unreachable"]);
  assert.deepEqual(await run(() => Promise.reject(new Error("closed")), never), ["unreachable"]);
});

test("a slow device database opens the app when it answers after all", async () => {
  const slow = () => new Promise<AuthState>((resolve) => setTimeout(() => resolve(signedIn), 60));
  const said = await run(slow, async () => { throw new TypeError("Failed to fetch"); });
  assert.deepEqual(said, ["unreachable"]);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(said, ["unreachable", "device:true"]);
});

test("nothing stored and no answer is out of reach; a stored sign-out stays a sign-out", async () => {
  assert.deepEqual(await run(async () => undefined, never), ["unreachable"]);
  assert.deepEqual(await run(async () => ({ required: true, authenticated: false }), never), ["device:false"]);
});

test("a request without an answer is ended as a time-out, and a start that was overtaken decides nothing", async () => {
  let reason: unknown;
  await run(async () => signedIn, (signal) => {
    signal.addEventListener("abort", () => (reason = signal.reason));
    return never();
  });
  assert.equal((reason as Error).name, "TimeoutError");
  assert.deepEqual(await run(async () => signedIn, async () => signedIn, () => false), []);
});
