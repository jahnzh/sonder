import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { tempDir } from "./temp-dir.ts";
import { releaseDraining, acknowledgeDrain, selectedModalImage } from "../server/alignment-release.ts";
import { bookResult, sparseStats, type BookStartRequest } from "../server/alignment-book-worker.ts";
import { BOOK_ENGINES } from "../server/alignment-engine.ts";

test("a drain blocks even a forced restart, and only idle releases get an acknowledgement", async () => {
  const dir = process.env.DATA_DIR = tempDir("sonder-release-");
  const state = join(dir, "worker-releases");
  mkdirSync(state);
  const marker = join(state, "lisa.drain");
  writeFileSync(marker, "a".repeat(32));
  assert.equal(releaseDraining("lisa"), true);
  assert.equal(releaseDraining("wsl"), false);
  const { restartPoolHost } = await import("../server/alignment-host-control.ts");
  await assert.rejects(restartPoolHost("lisa", { force: true }), /drained/);
  const route = () => ({ sshTarget: "lisa", workerUrl: "https://example.invalid/pool" });
  acknowledgeDrain("lisa", () => false, route);
  assert.equal(existsSync(marker + ".ack"), false);
  acknowledgeDrain("lisa", () => true, route);
  assert.deepEqual(JSON.parse(readFileSync(marker + ".ack", "utf8")), { ...route(), nonce: "a".repeat(32) });
});

test("new Modal jobs pin an immutable, environment-bound image and reject broken selectors", () => {
  const dir = process.env.DATA_DIR = tempDir("sonder-selector-");
  const config = { workspace: "fiction", environment: "test", appName: "sonder" };
  assert.equal(selectedModalImage(config), null);
  mkdirSync(join(dir, "worker-releases"));
  const file = join(dir, "worker-releases/modal.json");
  const current = { workspace: "fiction", environment: "test", app: "sonder", protocol: 1,
    imageId: "im-123", revision: "a".repeat(40), manifest: "1".repeat(64) };
  writeFileSync(file, JSON.stringify({ current }));
  assert.equal(selectedModalImage(config), "im-123");
  assert.throws(() => selectedModalImage({ ...config, environment: "other" }));
  writeFileSync(file, JSON.stringify({ current: { ...current, imageId: "worker:latest" } }));
  assert.throws(() => selectedModalImage(config));
});

const selected = process.env.SONDER_CHECK_TARGETS?.split(",");
const python = process.env.SONDER_WORKER_PYTHON;
for (const [target, device] of [["cpu", "cpu"], ["wsl", "cuda"]]) {
  test(`shared ${target} request and map contract with synthetic recognition`, {
    skip: !python || (selected && !selected.includes(target)),
  }, () => {
    const request: BookStartRequest = { jobId: "job-1", recordingId: "r1", language: "eng", sparseSync: true,
      sentences: Array.from({length: 40}, (_, i) => ({id: "p"+i, section: 0,
        text: "The traveller remembers the extraordinary journey number "+String(i).padStart(5,"0")+"."})),
      tracks: [{ id: "t1", audio: "/unused", duration: 120 }] };
    const result = spawnSync(python!, ["-B", "-c", `
import json, sys
sys.path[:0] = ["worker", "scripts/alignment"]
from align import BookJobRequest
from benchmark import fixture
from pydantic import ValidationError
request = json.load(sys.stdin)
assert BookJobRequest.model_validate(request).sparseSync is True
del request["sparseSync"]
assert BookJobRequest.model_validate(request).sparseSync is None
try:
    BookJobRequest.model_validate(dict(request, tracks=[]))
except ValidationError:
    pass
else:
    raise AssertionError("empty tracks accepted")
print(json.dumps(fixture("${device}", "eng")["result"]))
`], { encoding: "utf8", input: JSON.stringify(request), timeout: 60000,
      env: { ...process.env, CUDA_VISIBLE_DEVICES: "", MEDIA_ROOT: tempDir("sonder-contract-") } });
    assert.equal(result.status, 0, result.stderr);
    const map = bookResult.parse(JSON.parse(result.stdout));
    assert.ok(BOOK_ENGINES.some((engine) => engine === map.engine));
    assert.equal(map.jobId, request.jobId);
    assert.equal(sparseStats.parse(map.stats).language, "en");
    assert.ok(map.intervals.every((row) => row.trackId === "t1" && request.sentences.some((s) => s.id === row.paragraphId)));
    assert.equal(bookResult.safeParse({ ...map, intervals: [{ ...map.intervals[0], confidence: 2 }] }).success, false);
    if (process.env.SONDER_WORKER_RESULTS) writeFileSync(join(process.env.SONDER_WORKER_RESULTS, target), "passed");
  });
}
