import fs from "node:fs/promises";

/** @typedef {{ chunk_id: string, text: string, metadata: Record<string, unknown> }} ChunkRow */

let corpusPromise = null;
/** @type {Map<string, Promise<{ rows: ChunkRow[], byId: Map<string, ChunkRow>, count: number }>>} */
const corpusByPath = new Map();
/** @type {Map<string, boolean>} */
const availabilityByPath = new Map();

/** Hybrid BM25 needs chunks.jsonl on disk; the vector index alone is enough for vector retrieval. */
export async function isChunkCorpusAvailable(chunksPath) {
  const key = String(chunksPath || "").trim();
  if (!key) return false;
  if (availabilityByPath.has(key)) return availabilityByPath.get(key);
  let ok = false;
  try {
    await fs.access(key);
    ok = true;
  } catch {
    ok = false;
  }
  availabilityByPath.set(key, ok);
  return ok;
}

/**
 * Load chunks.jsonl once per path — no re-chunking.
 * @param {string} chunksPath
 * @returns {Promise<{ rows: ChunkRow[], byId: Map<string, ChunkRow>, count: number }>}
 */
export async function loadChunkCorpus(chunksPath) {
  const key = String(chunksPath || "").trim();
  if (!key) throw new Error("chunksPath required");
  if (!(await isChunkCorpusAvailable(key))) {
    throw new Error(`Chunk corpus not found: ${key}`);
  }
  if (!corpusByPath.has(key)) {
    corpusByPath.set(
      key,
      (async () => {
        const raw = await fs.readFile(key, "utf8");
        const rows = raw
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        const byId = new Map(rows.map((r) => [r.chunk_id, r]));
        return { rows, byId, count: rows.length };
      })()
    );
  }
  return corpusByPath.get(key);
}

export function resetCorpusCache() {
  corpusByPath.clear();
  availabilityByPath.clear();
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
