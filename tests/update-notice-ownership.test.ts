import { test } from "node:test";
import assert from "node:assert/strict";

// app-update imports the shared client library, whose fetch guard is installed at module initialization.
Object.defineProperty(globalThis, "window", { value: { fetch: globalThis.fetch }, configurable: true });
const { claimUpdateNotice, isUpdateNoticeClaimed, listenOwnsUpdateNotice, listenUpdateLocation, showAppUpdateNotice } = await import("../src/app-update");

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


test("an open Android Listen dialog takes the shell notice until it closes or switches to Read", () => {
  const update = { sha256: "b".repeat(64) };
  assert.equal(listenOwnsUpdateNotice(true, "listen", true), true);
  assert.equal(listenOwnsUpdateNotice(false, "listen", true), false);
  assert.equal(listenOwnsUpdateNotice(true, "read", true), false);
  assert.equal(listenOwnsUpdateNotice(true, "listen", false), false);
  assert.equal(listenUpdateLocation(true, true), "face");
  assert.equal(listenUpdateLocation(true, false), "fallback", "the dialog still has the action while its book is loading");
  assert.equal(listenUpdateLocation(false, true), null, "a closed dialog has no duplicate notice");
  const release = claimUpdateNotice();
  assert.equal(showAppUpdateNotice(update, isUpdateNoticeClaimed()), false);
  assert.equal(showAppUpdateNotice(update, false), true, "the dialog itself presents the update action");
  release();
  assert.equal(showAppUpdateNotice(update, isUpdateNoticeClaimed()), true);
});
