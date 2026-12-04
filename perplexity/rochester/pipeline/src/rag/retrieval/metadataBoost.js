import { extractPartCandidates, extractRequestedCatalogPart, metadataMatchesPart, textMentionsPart } from "../partNumbers.js";
import { chunkHeaderConflictsWithPart, chunkScopeIncludesPart } from "../productScope.js";
import { hitMatchesManufacturerFilter } from "./manufacturerIsolation.js";

export function detectQueryProduct(query = "") {
  return extractRequestedCatalogPart(query) || extractPartCandidates(query, { max: 1 })[0] || null;
}

/**
 * Boost RRF scores using product metadata (never hard-drop all semantic hits).
 */
export function applyMetadataBoost(candidates = [], query = "", options = {}) {
  const part = detectQueryProduct(query);
  const mfrFilter = options.manufacturerFilter || null;
  if (!part && !mfrFilter) {
    return candidates.map((c) => ({ ...c, metadataBoost: 0, finalScore: c.rrfScore ?? c.similarity ?? 0 }));
  }

  return candidates
    .map((c) => {
      let boost = 0;
      const md = c.metadata || {};
      if (part) {
        if (metadataMatchesPart(md, part)) boost += 0.12;
        if (textMentionsPart(md.productName, part)) boost += 0.08;
        if (textMentionsPart(md.productGeneric, part) || textMentionsPart(md.series, part)) boost += 0.05;
        if (textMentionsPart(c.text, part)) boost += 0.06;
        if (chunkHeaderConflictsWithPart(c.text, c.section || "", part)) boost -= 0.25;
        if (!chunkScopeIncludesPart(md, c.text, part)) boost -= 0.08;
      }
      if (mfrFilter) {
        boost += hitMatchesManufacturerFilter(c, mfrFilter) ? 0.15 : -0.35;
      }
      const base = c.rrfScore ?? c.hybridScore ?? c.similarity ?? 0;
      return { ...c, requestedPart: part, metadataBoost: boost, finalScore: base + boost };
    })
    .sort((a, b) => (b.finalScore ?? 0) - (a.finalScore ?? 0));
}
