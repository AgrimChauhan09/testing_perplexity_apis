import fs from "node:fs/promises";

/** @typedef {{ chunk_id: string, text: string, metadata: Record<string, unknown> }} ChunkRow */

let corpusPromise = null;

/**
 * Load chunks.jsonl once (7826 rows) — no re-chunking.
 * @param {string} chunksPath
 * @returns {Promise<{ rows: ChunkRow[], byId: Map<string, ChunkRow> }>}
 */
export async function loadChunkCorpus(chunksPath) {
  if (corpusPromise) return corpusPromise;
  corpusPromise = (async () => {
    const raw = await fs.readFile(chunksPath, "utf8");
    const rows = raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const byId = new Map(rows.map((r) => [r.chunk_id, r]));
    return { rows, byId, count: rows.length };
  })();
  return corpusPromise;
}

export function resetCorpusCache() {
  corpusPromise = null;
}

export function rowToHit(row, extra = {}) {
  const md = row.metadata || {};
  return {
    chunkId: row.chunk_id,
    text: row.text,
    product: md.productName || null,
    series: md.series || md.productGeneric || null,
    section: md.section || null,
    page: md.page ?? null,
    datasheet: md.datasheetUrl || null,
    documentId: md.documentId || null,
    metadata: md,
    ...extra,
  };
}
