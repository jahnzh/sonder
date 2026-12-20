import { test } from "node:test";
import assert from "node:assert/strict";
import { androidUpdateChannel, newerAndroidUpdate, parseAndroidUpdate } from "../src/android-update-contract.ts";

const stable = { available: true, channel: "stable", packageName: "no.pecori.sonder", versionCode: 10,
  versionName: "1.0.10", size: 123, sha256: "ab".repeat(32) };
const beta = { ...stable, channel: "beta", packageName: "no.pecori.sonder.beta", versionCode: 37 };

test("the installed Android package selects its own update channel", () => {
  assert.equal(androidUpdateChannel("no.pecori.sonder"), "stable");
  assert.equal(androidUpdateChannel("no.pecori.sonder.beta"), "beta");
  assert.equal(androidUpdateChannel("no.pecori.sonder.fake"), null);
  assert.deepEqual(parseAndroidUpdate(stable, "stable"), stable);
  assert.deepEqual(parseAndroidUpdate(beta, "beta"), beta);
  assert.equal(parseAndroidUpdate(stable, "beta"), null);
  assert.equal(parseAndroidUpdate(beta, "stable"), null);
});

test("malformed, oversized and misleading publication metadata is refused", () => {
  for (const patch of [
    { available: false }, { packageName: beta.packageName }, { sha256: "../other" },
    { sha256: "AB".repeat(32) }, { versionCode: 0 }, { versionCode: 1.5 },
    { versionCode: 2100000001 }, { size: 0 }, { size: 500 * 1024 * 1024 + 1 },
    { versionName: "" }, { versionName: "x".repeat(129) },
  ]) assert.equal(parseAndroidUpdate({ ...stable, ...patch }, "stable"), null, JSON.stringify(patch));
});


test("only a strictly newer version for the installed package is offered", () => {
  assert.deepEqual(newerAndroidUpdate(stable, "no.pecori.sonder", 9), stable);
  assert.equal(newerAndroidUpdate(stable, "no.pecori.sonder", 10), null);
  assert.equal(newerAndroidUpdate(stable, "no.pecori.sonder", 11), null);
  assert.equal(newerAndroidUpdate(beta, "no.pecori.sonder", 9), null);
  assert.equal(newerAndroidUpdate(beta, "no.pecori.sonder.beta", 36)?.versionCode, 37);
  assert.equal(newerAndroidUpdate(beta, "no.pecori.sonder.beta", 37), null);
  assert.equal(newerAndroidUpdate(stable, "other.package", 1), null);
});
