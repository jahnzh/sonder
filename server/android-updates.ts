import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { dataDir } from "./db.ts";
import { parseAndroidUpdate, type AndroidUpdateChannel } from "../src/android-update-contract.ts";

/** Each channel has an atomic manifest and immutable, content-addressed APKs. */
function updateDir(): string {
  return process.env.SONDER_ANDROID_UPDATES_DIR?.trim() || join(dataDir, "android-updates");
}
function channelOf(value: string): AndroidUpdateChannel | null {
  return value === "stable" || value === "beta" ? value : null;
}
async function published(channel: AndroidUpdateChannel) {
  try {
    const text = await readFile(join(updateDir(), channel, "latest.json"), "utf8");
    if (text.length > 4096) return null;
    return parseAndroidUpdate(JSON.parse(text), channel);
  } catch (error) {
    if (error instanceof SyntaxError || ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

/** Both legacy download and channel update resolve through the same atomic stable manifest when present.
 * Undefined means a server that has not published a channel yet; null means an invalid manifest (fail closed).
 */
export async function stableApkForLegacy(): Promise<{ path: string; size: number } | null | undefined> {
  let text: string;
  try {
    text = await readFile(join(updateDir(), "stable", "latest.json"), "utf8");
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
  try {
    const update = text.length <= 4096 ? parseAndroidUpdate(JSON.parse(text), "stable") : null;
    return update ? { path: join(updateDir(), "stable", `${update.sha256}.apk`), size: update.size } : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function registerAndroidUpdates(app: FastifyInstance) {
  app.get<{ Params: { channel: string } }>("/api/app/android/updates/:channel", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (req.authSource !== "bearer" && req.authSource !== "cookie")
      return reply.code(401).send({ error: "Sign in to download Android updates." });
    const channel = channelOf(req.params.channel);
    if (!channel) return reply.code(404).send({ error: "Unknown Android update channel." });
    return (await published(channel)) ?? { available: false };
  });
  app.route<{ Params: { channel: string; digest: string } }>({
    method: ["GET", "HEAD"],
    url: "/api/app/android/updates/:channel/:digest.apk",
    handler: async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      if (req.authSource !== "bearer" && req.authSource !== "cookie")
        return reply.code(401).send({ error: "Sign in to download Android updates." });
      const channel = channelOf(req.params.channel);
      if (!channel || !/^[a-f0-9]{64}$/.test(req.params.digest)) return reply.code(404).send({ error: "Update not found." });
      const update = await published(channel);
      if (!update || update.sha256 !== req.params.digest) return reply.code(404).send({ error: "Update not found." });
      let file;
      try {
        file = await open(join(updateDir(), channel, `${update.sha256}.apk`), "r");
        const stat = await file.stat();
        if (!stat.isFile() || stat.size !== update.size) {
          await file.close();
          return reply.code(503).send({ error: "Update package is unavailable." });
        }
        if (req.raw.aborted || reply.raw.destroyed) { await file.close(); return; }
        reply.header("Content-Type", "application/vnd.android.package-archive")
          .header("Content-Disposition", `attachment; filename="sonder-${channel}.apk"`)
          .header("Content-Length", String(stat.size));
        if (req.method === "HEAD") { await file.close(); return reply.send(); }
        const stream = file.createReadStream();
        file = undefined;
        return reply.send(stream);
      } catch (error) {
        if (file) await file.close().catch(() => {});
        if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          return reply.code(404).send({ error: "Update package is unavailable." });
        }
        throw error;
      }
    },
  });
}
