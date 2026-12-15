import { test } from "node:test";
import assert from "node:assert/strict";
import type { AlignmentJob } from "../src/reading-types.ts";

globalThis.window = { fetch: globalThis.fetch, dispatchEvent: () => true } as any;
globalThis.sessionStorage = { setItem() {} } as any;
const { selectUserStorage, AccountChanged } = await import("../src/lib.ts");
const { fetchSummary, invalidateSummary, alignmentMapDeps, MAP_HANDOVER_MS } = await import("../src/alignment-map-deps.ts");

test("summary readers share only pending reads for this account and edition, and actions invalidate them", async () => {
  const asked: string[] = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return Response.json({ jobs: [], available: true });
  };
  selectUserStorage(1);
  const first = fetchSummary("ed");
  assert.equal(first, alignmentMapDeps().fetchSummary("ed"));
  invalidateSummary("ed");
  const fresh = fetchSummary("ed");
  assert.notEqual(first, fresh);
  await Promise.all([first, fresh, fetchSummary("other")]);
  const old = fetchSummary("ed");
  selectUserStorage(2, "user");
  await Promise.all([assert.rejects(old, AccountChanged), fetchSummary("ed")]);
  assert.equal(asked.length, 5);
  assert.ok(asked.every((url) => url.endsWith("&summary=1")));
});

test("only an exact confirmation reuses the cached map and each handover expires or is consumed once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  selectUserStorage(1);
  const reader = alignmentMapDeps("reader");
  const warming = alignmentMapDeps("warming");
  const cached = { id: "job", mapVersion: "exact" } as AlignmentJob & { mapVersion: string };
  const headers: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const header = new Headers(init?.headers).get("X-Sonder-Map-Version")!;
    headers.push(header);
    return Response.json(header === "full" ? cached : { unchanged: "exact" });
  };
  assert.equal(await reader.fetchMap("job", cached), cached);
  assert.equal(await warming.fetchMap("job"), cached);
  await warming.fetchMap("job");
  t.mock.timers.tick(MAP_HANDOVER_MS);
  await reader.fetchMap("job");
  assert.deepEqual(headers, ["exact", "full", "full"]);
  await assert.rejects(reader.fetchMap("job", { ...cached, mapVersion: "wrong" } as AlignmentJob), /confirmed/);
  await warming.fetchMap("job");
  assert.equal(headers.at(-1), "full", "a failed check leaves no handover");
  invalidateSummary();
});
