/**
 * Reciprocal Rank Fusion — merge vector + BM25 ranked lists.
 * @param {{ id: string, rank: number, source: string, hit: object }[]} lists
 */
export function reciprocalRankFusion(lists, { k = 60, topK = 30 } = {}) {
  /** @type {Map<string, { score: number, hit: object, sources: Set<string> }>} */
  const fused = new Map();

  for (const list of lists) {
    for (const item of list) {
      const id = item.id || item.hit?.chunkId;
      if (!id) continue;
      const rrf = 1 / (k + item.rank);
      const prev = fused.get(id) || { score: 0, hit: item.hit, sources: new Set() };
      prev.score += rrf;
      prev.hit = prev.hit || item.hit;
      prev.sources.add(item.source);
      fused.set(id, prev);
    }
  }

  return [...fused.entries()]
    .map(([id, v]) => ({
      chunkId: id,
      rrfScore: v.score,
      sources: [...v.sources],
      ...v.hit,
    }))
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .slice(0, topK)
    .map((h, i) => ({ ...h, rrfRank: i + 1 }));
}
