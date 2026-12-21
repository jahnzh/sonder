import type { Transaction } from "dexie";

// Bundles were shared, state was personal. Older lookups also prefixed the state key with the account.
export function retiredGuideKey(key: string) {
  return /^(?:sonder-user-\d+:)?guide-(?:bundle|state):/.test(key);
}

export function removeGuideSummaries(work: { ebooks?: { guide?: unknown }[] }) {
  let changed = false;
  if (Array.isArray(work.ebooks)) {
    for (const ebook of work.ebooks) {
      if (ebook && Object.hasOwn(ebook, "guide")) {
        delete ebook.guide;
        changed = true;
      }
    }
  }
  return changed;
}

export async function retireGuide(tx: Transaction) {
  const preferences = tx.table("preferences");
  // Read keys only. Other preferences can hold whole books.
  const keys: string[] = await preferences.toCollection().primaryKeys();
  await preferences.bulkDelete(keys.filter(retiredGuideKey));
  await tx.table("works").toCollection().modify(removeGuideSummaries);
}

export function cleanReaderAppearance(storage: Pick<Storage, "length" | "key" | "getItem" | "setItem">) {
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key || !/^(?:sonder-user-\d+:)?sonder-appearance$/.test(key)) continue;
    try {
      const value = JSON.parse(storage.getItem(key) ?? "null");
      if (!value?.reader || !Object.hasOwn(value.reader, "termHighlights")) continue;
      delete value.reader.termHighlights;
      storage.setItem(key, JSON.stringify(value));
    } catch {
      // Leave unreadable preferences intact and continue with the next account.
    }
  }
}
