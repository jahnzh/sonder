// Only an existing source page or search result and a cache read. In particular, don't follow an indexer's
// download URL (it may count a grab), add a torrent, request a download link, start a preview or write a work.
import { magnetHash } from "./acquisitions.ts";
import { abbMagnet, ExpiredReleaseError, getSecret, prowlarrRelease, torboxCachedHashes } from "./services.ts";

export async function recordingAvailability(candidate: { slug: string } | { id: string }) {
  try {
    let hash: string;
    if ("slug" in candidate) {
      hash = magnetHash(await abbMagnet(candidate.slug));
    } else {
      const link = prowlarrRelease(candidate.id);
      if (link.magnetUrl?.startsWith("magnet:")) hash = magnetHash(link.magnetUrl);
      else if (link.infoHash) hash = link.infoHash;
      else return { status: "unknown" };
    }
    if (!getSecret("torbox")) return { status: "link" };
    const cached = await torboxCachedHashes([hash]);
    return { status: cached.has(hash) ? "cached" : "uncached" };
  } catch (error) {
    // Never return source errors or tracker URLs to the account.
    return { status: error instanceof ExpiredReleaseError ? "expired" : "unknown" };
  }
}
