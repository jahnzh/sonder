import assert from "node:assert/strict";
import { test } from "node:test";
import { focusedTests } from "../scripts/test-focus.mjs";

test("book UI selects the model once and checks spec limits without server tests", () => {
  const model = "tests/book-model.test.ts";
  assert.deepEqual(focusedTests(["src/pages/book-model.ts"], [], file => file === model), [model]);
  const files = ["src/pages/book-page.tsx", "src/pages/book-model.ts", model, "tests/e2e/book-page.spec.ts"];
  assert.deepEqual(focusedTests(files, [], file => file === model), [model, "tests/browser-test-limits.test.mjs"]);
});

test("a route or permission inventory change includes the actual account tests", () => {
  const users = "tests/users.test.ts";
  for (const file of ["server/library-works.ts", "scripts/multi-user-forbidden.mjs"]) {
    assert.deepEqual(focusedTests([file], [], () => false), [users]);
    assert.deepEqual(focusedTests([file, users], [users], path => path === users), [users]);
  }
});

test("deleted tests are omitted and explicit unit files must exist", () => {
  const deleted = "tests/removed.test.ts";
  const extra = "tests/check-selection.test.mjs";
  const exists = file => file === extra;
  assert.deepEqual(focusedTests([deleted], [], exists), []);
  assert.deepEqual(focusedTests([deleted], [extra], exists), [extra]);
  assert.throws(() => focusedTests([], [deleted], exists));
  assert.throws(() => focusedTests([], ["--watch"], () => true));
});
