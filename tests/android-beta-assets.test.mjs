import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { sealBetaAssets } from "../scripts/android-beta-assets.mjs";
import { tempDir } from "./temp-dir.ts";

test("the beta seal covers the finished web bundle and changes when an asset changes", async () => {
  const dir = tempDir("sonder-beta-assets-");
  await mkdir(join(dir, "assets"));
  await writeFile(join(dir, "build.json"), JSON.stringify({ id: "beta-build" }));
  await writeFile(join(dir, "sonder-beta-build.json"), JSON.stringify({ id: "beta-build", beta: true }));
  await writeFile(join(dir, "index.html"), "<main>beta</main>");
  await writeFile(join(dir, "assets", "app.js"), "first");
  await writeFile(join(dir, "sw.js"), "finished service worker");
  await sealBetaAssets(dir);
  const first = JSON.parse(await readFile(join(dir, "sonder-beta-build.json"), "utf8"));
  assert.deepEqual(Object.keys(first.files).sort(), ["assets/app.js", "build.json", "index.html", "sw.js"]);
  await writeFile(join(dir, "assets", "app.js"), "second");
  await sealBetaAssets(dir);
  const second = JSON.parse(await readFile(join(dir, "sonder-beta-build.json"), "utf8"));
  assert.notEqual(first.files["assets/app.js"], second.files["assets/app.js"]);
  assert.equal(first.files["sw.js"], second.files["sw.js"]);
});

test("sealing refuses a missing or stale beta marker", async () => {
  const dir = tempDir("sonder-beta-assets-");
  await writeFile(join(dir, "build.json"), JSON.stringify({ id: "current" }));
  await assert.rejects(sealBetaAssets(dir));
  await writeFile(join(dir, "sonder-beta-build.json"), JSON.stringify({ id: "older", beta: true }));
  await assert.rejects(sealBetaAssets(dir), /beta web bundle/);
});
