import type { Download } from "./types";

type Chunk = { offset: number; blob: Blob };
type Index = { count(): Promise<number>; toArray(): Promise<Chunk[]> };

/** IndexedDB returns the rows of a track in [trackId, offset] order. */
export function completeChunks(chunks: Chunk[], expectedBytes: number) {
  let offset = 0;
  for (const chunk of chunks) {
    if (offset !== chunk.offset || !chunk.blob?.size) return false;
    offset += chunk.blob.size;
  }
  return offset > 0 && offset === expectedBytes;
}

/** Validate the immutable bytes once per generation. Count on every read to catch missing chunks. */
export function chunkValidator() {
  const known = new Map<string, number>();
  const pending = new Map<string, Promise<boolean>>();
  return (item: Download, index: Index): Promise<boolean> => {
    const key = JSON.stringify([item.trackId, item.generation, item.completedAt, item.size]);
    const running = pending.get(key);
    if (running) return running;
    const check = async () => {
      const count = known.get(key);
      if (count && await index.count() === count) return true;
      known.delete(key);
      const chunks = await index.toArray();
      if (!completeChunks(chunks, item.size)) return false;
      if (known.size >= 2048) known.delete(known.keys().next().value!);
      known.set(key, chunks.length);
      return true;
    };
    const result = check().finally(() => pending.delete(key));
    pending.set(key, result);
    return result;
  };
}
