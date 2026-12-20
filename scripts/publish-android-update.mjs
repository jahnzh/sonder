#!/usr/bin/env node
// Publish an already signed APK once for a channel; never read signing keys or contact a device.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [channel, apk, baseline, root, tools, legacyTarget, expectedVersion] = process.argv.slice(2);
const packages = { stable: "no.pecori.sonder", beta: "no.pecori.sonder.beta" };
if (!Object.hasOwn(packages, channel ?? "") || !apk || !baseline || !root || !tools) {
  throw new Error("Usage: publish-android-update.mjs stable|beta signed.apk trusted-baseline.apk updates-dir build-tools-dir [legacy-target [expected-version]]");
}
if (legacyTarget && channel !== "stable") throw new Error("A legacy target is valid only for stable");
if (expectedVersion && (!/^\d+$/.test(expectedVersion) || Number(expectedVersion) < 1)) throw new Error("Invalid expected version");
const channelDir = join(root, channel);
const manifestPath = join(channelDir, "latest.json");
const packageName = packages[channel];
const sha256 = async (path) => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
};
function inspect(path, expectedPackage = packageName) {
  const verified = execFileSync(join(tools, "apksigner"), ["verify", "--print-certs", path], { encoding: "utf8" });
  const certs = [...verified.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([0-9a-f:]+)$/gim)]
    .map((match) => match[1].replaceAll(":", "").toLowerCase());
  if (certs.length !== 1 || !/^[a-f0-9]{64}$/.test(certs[0])) throw new Error("Expected one verified APK signer");
  const badging = execFileSync(join(tools, "aapt"), ["dump", "badging", path], { encoding: "utf8" });
  const line = badging.split("\n").find((entry) => entry.startsWith("package: ")) ?? "";
  const name = /\bname='([^']+)'/.exec(line)?.[1];
  const code = /\bversionCode='(\d+)'/.exec(line)?.[1];
  const versionName = /\bversionName='([^']+)'/.exec(line)?.[1];
  const versionCode = Number(code);
  if (name !== expectedPackage || !code || !Number.isSafeInteger(versionCode) || versionCode < 1 || versionCode > 2100000000 ||
      !versionName || versionName.length > 128) throw new Error("APK package or version does not match the selected channel");
  return { signer: certs[0], versionCode, versionName };
}
function readManifest(path, expectedChannel) {
  const m = JSON.parse(readFileSync(path, "utf8"));
  if (m?.available !== true || m.channel !== expectedChannel || m.packageName !== packages[expectedChannel] ||
      !/^[a-f0-9]{64}$/.test(m.sha256) || !Number.isSafeInteger(m.versionCode) || m.versionCode < 1 ||
      m.versionCode > 2100000000 || !Number.isSafeInteger(m.size) || m.size < 1 || m.size > 500 * 1024 * 1024 ||
      typeof m.versionName !== "string" || !m.versionName.trim() || m.versionName.length > 128) {
    throw new Error("Existing update manifest is invalid; refusing to replace it");
  }
  return m;
}

mkdirSync(channelDir, { recursive: true });
// An interrupted publisher leaves this lock for inspection rather than racing another publication.
const lockPath = join(root, ".publish.lock");
const lock = openSync(lockPath, "wx", 0o600);
let stage, legacyStage;
try {
  stage = mkdtempSync(join(channelDir, ".publish-"));
  // Inspect and publish the same private snapshot even if the source path is replaced meanwhile.
  const stagedApk = join(stage, "release.apk");
  copyFileSync(apk, stagedApk);
  const size = statSync(stagedApk).size;
  if (size < 1 || size > 500 * 1024 * 1024) throw new Error("APK size is invalid");
  const built = inspect(stagedApk);
  if (expectedVersion && built.versionCode !== Number(expectedVersion)) throw new Error("APK version does not match the requested commit");
  const digest = await sha256(stagedApk);
  const stagedBaseline = join(stage, "baseline.apk");
  copyFileSync(baseline, stagedBaseline);
  const trusted = inspect(stagedBaseline);
  const trustedDigest = await sha256(stagedBaseline);
  if (built.signer !== trusted.signer) throw new Error("APK signer differs from the trusted baseline");
  if (built.versionCode < trusted.versionCode || (built.versionCode === trusted.versionCode && digest !== trustedDigest)) {
    throw new Error("APK must be newer than the trusted baseline, or exactly the same APK");
  }
  let previousManifest;
  if (existsSync(manifestPath)) {
    previousManifest = readFileSync(manifestPath);
    const current = readManifest(manifestPath, channel);
    const currentPath = join(channelDir, `${current.sha256}.apk`);
    const old = inspect(currentPath);
    if (await sha256(currentPath) !== current.sha256 || statSync(currentPath).size !== current.size ||
        old.versionCode !== current.versionCode || old.versionName !== current.versionName) {
      throw new Error("Existing published APK does not match its manifest");
    }
    if (old.signer !== built.signer) throw new Error("APK signer differs from the current channel");
    if (built.versionCode < old.versionCode || (built.versionCode === old.versionCode && digest !== current.sha256)) {
      throw new Error("APK must be newer than the published channel, or exactly the same APK");
    }
  }
  const other = channel === "stable" ? "beta" : "stable";
  const otherManifest = join(root, other, "latest.json");
  if (existsSync(otherManifest)) {
    const manifest = readManifest(otherManifest, other);
    const otherApk = join(root, other, `${manifest.sha256}.apk`);
    if (await sha256(otherApk) !== manifest.sha256) throw new Error("Other channel's APK does not match its manifest");
    if (inspect(otherApk, packages[other]).signer === built.signer) throw new Error("Stable and beta must have different signers");
  }
  // Prepare both copies before publishing either pointer. The manifest is the authoritative pointer used by
  // both HTTP routes; the legacy file is a compatibility mirror and can be repaired by an identical retry.
  let stagedLegacy;
  if (legacyTarget) {
    legacyStage = mkdtempSync(join(dirname(legacyTarget), ".android-publish-"));
    stagedLegacy = join(legacyStage, "sonder-android.apk");
    copyFileSync(stagedApk, stagedLegacy);
    chmodSync(stagedLegacy, 0o644);
  }
  const destination = join(channelDir, `${digest}.apk`);
  chmodSync(stagedApk, 0o644);
  if (existsSync(destination)) {
    if (await sha256(destination) !== digest) throw new Error("Existing content-addressed APK is corrupt");
  } else {
    renameSync(stagedApk, destination);
  }
  const manifest = { available: true, channel, packageName, versionCode: built.versionCode,
    versionName: built.versionName, size, sha256: digest };
  const stagedManifest = join(stage, "latest.json");
  writeFileSync(stagedManifest, `${JSON.stringify(manifest)}\n`, { mode: 0o644 });
  renameSync(stagedManifest, manifestPath);
  if (stagedLegacy) {
    try {
      renameSync(stagedLegacy, legacyTarget);
    } catch (error) {
      // An ordinary mirror failure must leave both publications at the old release. If the process is killed
      // between these renames, HTTP still resolves through the manifest and an identical retry repairs the mirror.
      if (previousManifest) {
        writeFileSync(stagedManifest, previousManifest, { mode: 0o644 });
        renameSync(stagedManifest, manifestPath);
      } else rmSync(manifestPath, { force: true });
      throw error;
    }
  }
  console.log(`Published ${channel} ${built.versionName} (${built.versionCode}), SHA-256 ${digest}`);
} finally {
  if (stage) rmSync(stage, { recursive: true, force: true });
  if (legacyStage) rmSync(legacyStage, { recursive: true, force: true });
  closeSync(lock);
  rmSync(lockPath, { force: true });
}
