import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [unsigned, output, properties, tools, version, target] = process.argv.slice(2);
if (!unsigned || !output || !properties || !tools || !/^\d+$/.test(version ?? "")) {
  throw new Error("Expected unsigned APK, output, signing properties, build tools and version code");
}
const apksigner = join(tools, "apksigner");
const aapt = join(tools, "aapt");
const zipalign = join(tools, "zipalign");
const javaSource = fileURLToPath(new URL("./AndroidReleaseSign.java", import.meta.url));

function inspect(apk) {
  const verification = execFileSync(apksigner, ["verify", "--print-certs", apk], { encoding: "utf8" });
  const fingerprints = [...verification.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([0-9a-f:]+)$/gim)]
    .map((match) => match[1].replaceAll(":", "").toLowerCase());
  if (fingerprints.length !== 1 || fingerprints[0].length !== 64) throw new Error(`Expected one verified signer for ${apk}`);
  const badging = execFileSync(aapt, ["dump", "badging", apk], { encoding: "utf8" });
  const packageLine = badging.split("\n").find((line) => line.startsWith("package: ")) ?? "";
  const name = /\bname='([^']+)'/.exec(packageLine)?.[1];
  const code = /\bversionCode='(\d+)'/.exec(packageLine)?.[1];
  if (name !== "no.pecori.sonder" || !code) throw new Error(`Unexpected package or version in ${apk}`);
  return { fingerprint: fingerprints[0], version: Number(code) };
}

mkdirSync(dirname(output), { recursive: true });
const temp = mkdtempSync(join(dirname(output), ".android-sign-"));
let publishTemp;
try {
  const aligned = join(temp, "aligned.apk");
  const signed = join(temp, "signed.apk");
  execFileSync(zipalign, ["-P", "16", "-f", "4", unsigned, aligned], { stdio: "inherit" });
  execFileSync("java", [javaSource, apksigner, properties, aligned, signed], { stdio: "inherit" });
  execFileSync(zipalign, ["-c", "-P", "16", "4", signed], { stdio: "inherit" });
  const built = inspect(signed);
  if (built.version !== Number(version)) throw new Error(`APK version ${built.version} does not match ${version}`);
  if (target) {
    if (!existsSync(target)) throw new Error("The current APK is missing; refusing to replace an unverified signing identity");
    const current = inspect(target);
    if (built.fingerprint !== current.fingerprint) throw new Error("APK signer differs from the current release");
    if (built.version <= current.version) throw new Error(`APK version ${built.version} must exceed current version ${current.version}`);
  }
  chmodSync(signed, 0o644);
  renameSync(signed, output);
  console.log(`[android-release] verified package no.pecori.sonder, versionCode ${built.version}, signer SHA-256 ${built.fingerprint}`);
  console.log(`[android-release] signed APK: ${output}`);
  if (target) {
    // Same directory and filesystem: readers see the complete old or new APK.
    publishTemp = mkdtempSync(join(dirname(target), ".android-publish-"));
    const staged = join(publishTemp, "sonder-android.apk");
    copyFileSync(output, staged);
    chmodSync(staged, 0o644);
    renameSync(staged, target);
    console.log(`[android-release] installed to ${target}`);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
  if (publishTemp) rmSync(publishTemp, { recursive: true, force: true });
}
