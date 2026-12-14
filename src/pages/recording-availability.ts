import type { Acquisition, AudiobookRelease } from "../types";
import { rowEdge, type RecordingRow } from "./get-audiobook-rows";

export type Availability = "checking" | "cached" | "uncached" | "link" | "expired" | "unknown";

/** Apply a check to the exact row being acquired, after merging sources. Never promote a merely resolved link. */
export function checkedRecording(row: RecordingRow, status?: Availability): RecordingRow {
  if (row.disabled) return row;
  if (status === "cached" || status === "uncached") {
    const release = { ...row.release, cached: status === "cached" };
    return { ...row, release, edge: rowEdge(release) };
  }
  if (status === "expired") return { ...row, edge: { text: "Expired", now: false } };
  if (status === "checking") return { ...row, edge: { text: "Checking…", now: false } };
  if (status && !row.edge) return { ...row, edge: { text: "Unconfirmed", now: false } };
  return row;
}

export function cachedOrSeeded(row: RecordingRow, status?: Availability): boolean {
  return !row.disabled && status !== "expired" && (!!row.release.cached || (row.release.seeders ?? 0) > 0);
}

export function availabilityNote(release: AudiobookRelease, status?: Availability): string {
  if (status === "checking") return "Checking availability without starting a download…";
  if (status === "expired") return "This result has expired. Search again for a fresh link.";
  if (release.cached) return status === "cached" ? "TorBox confirmed a cached copy." : "";
  const evidence = status === "uncached" ? "No cached copy." : status === "link" ? "Link found." :
    status === "unknown" ? "Couldn’t verify this copy." : "";
  const peers = release.seeders;
  const chance = peers == null ? "Availability unknown." :
    peers > 0 ? "Seeders reported. The download may still stall." :
    "No seeders reported. Try another recording.";
  return [evidence, chance].filter(Boolean).join(" ");
}

export function recordingOutcome(job: Acquisition): string {
  switch (job.status) {
    case "ready": return "Audiobook ready.";
    case "paused": return "Audiobook download paused.";
    case "downloading": return "Downloading the audiobook.";
    case "preparing": return "Preparing the audiobook.";
    default: return "Checking the recording.";
  }
}
