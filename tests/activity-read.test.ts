import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActivityResponse } from "../src/types.ts";

globalThis.window = { fetch: globalThis.fetch, dispatchEvent: () => true } as any;
const { sharedActivity } = await import("../src/activity-read.ts");
const { AccountChanged } = await import("../src/lib.ts");

test("Activity readers share pending and recent reads, while an action supersedes a slow poll", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  let finish!: (response: ActivityResponse) => void;
  const slow = new Promise<ActivityResponse>((resolve) => { finish = resolve; });
  const updated = {} as ActivityResponse;
  let calls = 0;
  const read = sharedActivity(async () => ++calls === 1 ? slow : updated, () => 1);
  const poll = read();
  assert.equal(poll, read());
  assert.equal(await read(true), updated);
  finish({} as ActivityResponse);
  assert.equal(await poll, updated);
  assert.equal(await read(), updated);
  assert.equal(calls, 2);
  t.mock.timers.tick(1600);
  await read();
  assert.equal(calls, 3);
});

test("Activity never reuses errors or another account's answer", async () => {
  let owner = 1, calls = 0;
  const read = sharedActivity(async () => {
    if (++calls === 1) throw new Error("offline");
    return {} as ActivityResponse;
  }, () => owner);
  await assert.rejects(read(), /offline/);
  const pending = read();
  owner++;
  await assert.rejects(pending, AccountChanged);
  await read();
  assert.equal(calls, 3);
});
