// Working-tree feedback only. Never used for committed CI selection.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";

const unit = /^tests\/[^/]+\.test\.(?:ts|mjs)$/;

export function focusedTests(files, extra, exists = existsSync) {
  const tests = new Set();
  if (files.some(file => file.startsWith("server/") || file === "scripts/multi-user-forbidden.mjs")) {
    tests.add("tests/users.test.ts");
  }
  for (const file of files) {
    if (unit.test(file) && exists(file)) tests.add(file);
    if (file.startsWith("tests/e2e/")) tests.add("tests/browser-test-limits.test.mjs");
    if (/^(src|server)\/.*\.tsx?$/.test(file)) {
      const test = `tests/${basename(file).replace(/\.tsx?$/, "")}.test.ts`;
      if (exists(test)) tests.add(test);
    }
  }
  for (const file of extra) {
    if (!unit.test(file) || !exists(file)) throw new Error(`Expected an existing unit test under tests/: ${file}`);
    tests.add(file);
  }
  return [...tests];
}

function paths(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).split("\0").filter(Boolean);
}

if (import.meta.main) {
  const files = [
    ...paths("diff", "--name-only", "--no-renames", "-z", "--merge-base", "origin/main", "--"),
    ...paths("ls-files", "--others", "--exclude-standard", "-z"),
  ];
  const tests = focusedTests(files, process.argv.slice(2));
  if (!tests.length) {
    console.error("No focused tests selected. Supply a unit file, e.g. npm run test:focus -- tests/book-model.test.ts");
    process.exitCode = 1;
  } else {
    console.log("Working-tree feedback only:", ...tests);
    const result = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-concurrency=2", ...tests], { stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  }
}
