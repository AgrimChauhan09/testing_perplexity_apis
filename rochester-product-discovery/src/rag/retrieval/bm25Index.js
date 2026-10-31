import { tokenizeForSearch } from "./tokenize.js";
import { loadChunkCorpus, rowToHit } from "./chunkCorpus.js";

const K1 = 1.5;
const B = 0.75;

/** @type {Map<string, Promise<Bm25Index>>} */
const indexByPath = new Map();

export async function getBm25Index(chunksPath) {
  const key = String(chunksPath || "").trim();
  if (!key) throw new Error("chunksPath required");
  if (!indexByPath.has(key)) {
    indexByPath.set(
      key,
      (async () => {
        const { rows } = await loadChunkCorpus(key);
        return new Bm25Index(rows);
      })()
    );
  }
  return indexByPath.get(key);
}

class Bm25Index {
  /** @param {import('./chunkCorpus.js').ChunkRow[]} rows */
  constructor(rows) {
    this.rows = rows;
    this.docCount = rows.length;
    this.avgDl = 0;
    /** @type {Map<string, number>} */
    this.docLen = new Map();
    /** @type {Map<string, Map<string, number>>} */
    this.tf = new Map();
    /** @type {Map<string, number>} */
    this.df = new Map();
    this.build();
  }

  build() {
    let totalLen = 0;
    for (const row of this.rows) {
      const id = row.chunk_id;
      const md = row.metadata || {};
      const body = [
        row.text,
        md.productName,
        md.productGeneric,
        md.series,
        md.manufacturer,
        md.section,
        md.scopeParts,
        md.sectionDeviceHeader,
      ]
        .filter(Boolean)
        .join(" ");
      const tokens = tokenizeForSearch(body);
      this.docLen.set(id, tokens.length);
      totalLen += tokens.length;
      const termFreq = new Map();
      for (const t of tokens) {
        termFreq.set(t, (termFreq.get(t) || 0) + 1);
        this.df.set(t, (this.df.get(t) || 0) + 1);
      }
      this.tf.set(id, termFreq);
    }
    this.avgDl = totalLen / Math.max(this.docCount, 1);
  }

  idf(term) {
    const df = this.df.get(term) || 0;
    return Math.log(1 + (this.docCount - df + 0.5) / (df + 0.5));
  }

  scoreDoc(id, queryTerms) {
    const tfMap = this.tf.get(id);
    if (!tfMap) return 0;
    const dl = this.docLen.get(id) || 0;
    let score = 0;
    for (const term of queryTerms) {
      const tf = tfMap.get(term) || 0;
      if (!tf) continue;
      const idf = this.idf(term);
      const num = tf * (K1 + 1);
      const den = tf + K1 * (1 - B + (B * dl) / this.avgDl);
      score += idf * (num / den);
    }
    return score;
  }

  search(query, topK = 20) {
    const terms = [...new Set(tokenizeForSearch(query))];
    if (!terms.length) return [];
    const scored = [];
    for (const row of this.rows) {
      const s = this.scoreDoc(row.chunk_id, terms);
      if (s > 0) scored.push({ id: row.chunk_id, score: s, row });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }
}

export async function bm25Search(query, topK, chunksPath) {
  const index = await getBm25Index(chunksPath);
  const hits = index.search(query, topK);
  return hits.map((h, rank) =>
    rowToHit(h.row, { bm25Score: h.score, bm25Rank: rank + 1, id: h.id })
  );
}

export function resetBm25Cache() {
  indexByPath.clear();
}
