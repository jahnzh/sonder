// What both Get sheets' rules share: the link out of a sheet to the chosen candidate's own page (#889), and the edge
// of a row that cannot be got (#973). Pure: no React, no window.

/** The edge of a MyAnonamouse torrent for VIP members only, which the saved account is not: the row is off. */
export const VIP_ONLY = "VIP only";

/** A link out of the sheet: the words it says and where it leads. */
export type SourceLink = { text: string; href: string };

/**
 * Whether an address is one a link may lead to: an `http:` or `https:` address with a host and no credentials in it
 * (`https://user:pass@host` would put them in the owner's history and the other site's logs).
 */
export function isWebAddress(url: string | null | undefined): url is string {
  if (typeof url !== "string") return false;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  return (parsed.protocol === "http:" || parsed.protocol === "https:") && !!parsed.hostname && !parsed.username && !parsed.password;
}
