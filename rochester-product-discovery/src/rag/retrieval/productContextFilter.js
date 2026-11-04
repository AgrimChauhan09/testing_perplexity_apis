import {
  corePartKey,
  metadataMatchesPart,
  textMentionsPart,
} from "../partNumbers.js";
import {
  chunkHeaderConflictsWithPart,
  chunkScopeIncludesPart,
  extractNamedPartsFromHeader,
} from "../productScope.js";

/**
 * True when chunk text/metadata clearly belongs to a different catalog part than requested.
 */
export function chunkConflictsWithRequestedPart(hit = {}, requested = "") {
  if (!requested) return false;
  const text = hit.text || "";
  const section = hit.section || hit.metadata?.section || "";
  const md = hit.metadata || {};

  // An unscoped table-of-contents/electrical-characteristics chunk is not
  // evidence for an exact user-supplied MPN.  Previously scopeParts being
  // absent was treated as an implicit match, so a made-up part could receive
  // unrelated generic chunks and suppress the Perplexity fallback.
  const hasDirectPartEvidence =
    metadataMatchesPart(md, requested) ||
    textMentionsPart(text, requested) ||
    textMentionsPart(md.productName || hit.product || "", requested) ||
    textMentionsPart(md.sectionDeviceHeader || "", requested) ||
    textMentionsPart(md.scopeParts || md.scope_parts || "", requested);
  if (!hasDirectPartEvidence && !md.productName && !hit.product) return true;

  if (chunkHeaderConflictsWithPart(text, section, requested)) return true;

  if (!chunkScopeIncludesPart(md, text, requested)) {
    if (metadataMatchesPart(md, requested)) return false;
    if (textMentionsPart(text, requested)) return false;
    return true;
  }

  const headerParts = extractNamedPartsFromHeader(`${section}\n${text.slice(0, 700)}`);
  if (headerParts.length >= 1) {
    const reqKey = corePartKey(requested);
    const scopedToSiblings = headerParts.every((p) => corePartKey(p).slice(0, 4) === reqKey.slice(0, 4));
    if (scopedToSiblings && headerParts.length <= 6) {
      const includesReq = headerParts.some((p) => textMentionsPart(p, requested));
      if (!includesReq && /\b(?:SPECIFICATION|TIMING|ELECTRICAL|CHARACTERISTIC)\b/i.test(section + text.slice(0, 400))) {
        return true;
      }
    }
  }

  const productField = md.productName || hit.product || "";
  if (productField && !textMentionsPart(productField, requested) && !metadataMatchesPart(md, requested)) {
    const fieldKey = corePartKey(productField);
    const reqKey = corePartKey(requested);
    if (fieldKey.length >= 5 && reqKey.length >= 5 && fieldKey !== reqKey) {
      if (!textMentionsPart(text, requested)) return true;
    }
  }

  if (!metadataMatchesPart(md, requested) && !textMentionsPart(text, requested)) {
    const reqKey = corePartKey(requested);
    const blobKey = corePartKey(md.productName || hit.product || "");
    if (blobKey.length >= 5 && reqKey.length >= 5 && blobKey !== reqKey) {
      const header = `${section}\n${text.slice(0, 500)}`;
      if (!textMentionsPart(header, requested)) return true;
    }
  }

  return false;
}

export function scoreProductScopeFit(hit = {}, requested = "") {
  if (!requested) return 0;
  const md = hit.metadata || {};
  let score = 0;
  if (metadataMatchesPart(md, requested)) score += 3;
  if (textMentionsPart(hit.text, requested)) score += 2;
  if (textMentionsPart(md.productName, requested)) score += 2;
  if (chunkScopeIncludesPart(md, hit.text, requested)) score += 1;
  if (chunkConflictsWithRequestedPart(hit, requested)) score -= 8;
  return score;
}

/**
 * Drop cross-product chunks for exact part-number queries; keep best-effort scoped set.
 */
export function filterResultsForProductScope(results = [], requestedPart = "", options = {}) {
  const requested = String(requestedPart || "").trim();
  if (!requested || options.strict === false) return results;

  const kept = [];
  const dropped = [];
  for (const hit of results) {
    if (chunkConflictsWithRequestedPart(hit, requested)) {
      dropped.push(hit);
    } else {
      kept.push(hit);
    }
  }

  if (kept.length) {
    return kept.sort(
      (a, b) => scoreProductScopeFit(b, requested) - scoreProductScopeFit(a, requested)
    );
  }

  const rescored = [...results]
    .map((h) => ({ hit: h, fit: scoreProductScopeFit(h, requested) }))
    .filter((r) => r.fit > 0)
    .sort((a, b) => b.fit - a.fit)
    .map((r) => r.hit);

  const metaMatched = results
    .filter((h) => metadataMatchesPart(h.metadata || {}, requested))
    .sort((a, b) => scoreProductScopeFit(b, requested) - scoreProductScopeFit(a, requested));
  if (metaMatched.length) return metaMatched;

  return rescored.length ? rescored : [];
}

export function validateRetrievalProductScope(results = [], requestedPart = "") {
  const requested = String(requestedPart || "").trim();
  if (!requested) return { pass: true, reason: "no_part_filter" };
  const conflicts = (results || []).filter((h) => chunkConflictsWithRequestedPart(h, requested));
  return {
    pass: conflicts.length === 0,
    reason: conflicts.length ? "cross_product_chunks_in_final_context" : "scoped_ok",
    conflictCount: conflicts.length,
    conflictSamples: conflicts.slice(0, 3).map((h) => ({
      chunkId: h.chunkId,
      product: h.product || h.metadata?.productName,
      section: h.section,
      page: h.page,
    })),
  };
}
