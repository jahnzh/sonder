import { createHash } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Record the complete Vite output after the service worker is generated. Gradle
// checks these bytes after Capacitor sync so stale or mixed assets cannot ship.
export async function sealBetaAssets(directory) {
  const markerPath = join(directory, "sonder-beta-build.json");
  const marker = JSON.parse(await readFile(markerPath, "utf8"));
  const build = JSON.parse(await readFile(join(directory, "build.json"), "utf8"));
  if (marker.beta !== true || !marker.id || marker.id !== build.id) {
    throw new Error("Build the beta web bundle before sealing its assets");
  }
  const names = (await readdir(directory, { recursive: true })).sort();
  const files = {};
  for (const name of names) {
    if (name === "sonder-beta-build.json") continue;
    const path = join(directory, name);
    if (!(await stat(path)).isFile()) continue;
    files[name] = createHash("sha256").update(await readFile(path)).digest("hex");
  }
  if (!Object.keys(files).length) throw new Error("The beta web bundle is empty");
  await writeFile(markerPath, JSON.stringify({ id: marker.id, beta: true, files }));
}
