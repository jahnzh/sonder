import { test } from "node:test";
import assert from "node:assert/strict";

// app-update imports the shared client library, whose fetch guard is installed at module initialization.
Object.defineProperty(globalThis, "window", { value: { fetch: globalThis.fetch }, configurable: true });
const { claimUpdateNotice, isUpdateNoticeClaimed, showAppUpdateNotice } = await import("../src/app-update");

test("reader and Settings own the update notice until their own claims are released", () => {
  const update = { sha256: "a".repeat(64) };
  assert.equal(showAppUpdateNotice(update, isUpdateNoticeClaimed()), true);
  const readerLeaves = claimUpdateNotice();
  assert.equal(showAppUpdateNotice(update, isUpdateNoticeClaimed()), false);
  const settingsCloses = claimUpdateNotice();
  readerLeaves();
  readerLeaves(); // Repeated unmount cleanup cannot release Settings' claim.
  assert.equal(showAppUpdateNotice(update, isUpdateNoticeClaimed()), false);
  settingsCloses();
  assert.equal(showAppUpdateNotice(update, isUpdateNoticeClaimed()), true);
  assert.equal(showAppUpdateNotice(null, isUpdateNoticeClaimed()), false);
});
