import {
  extractPartCandidates,
  extractRequestedCatalogPart,
  normalizePartKey,
  partsSameCatalogVariant,
  textMentionsPart,
} from "./partNumbers.js";

/** Parenthetical device lists: (ADSP-2101/2105/2111) or ADSP-2103/2162/2164 */
const PAREN_DEVICE_LIST =
  /\(([A-Za-z]{1,6}[\-/][A-Za-z0-9]+(?:\s*[\/,]\s*[A-Za-z0-9\-\/]+)+)\)/gi;
const SLASH_DEVICE_LIST = /\b([A-Za-z]{2,}[\-/][A-Za-z0-9]+(?:\/[A-Za-z0-9\-]+){1,8})\b/g;

export function resolveQueryPart(query = "") {
  return extractRequestedCatalogPart(query) || extractPartCandidates(query, { max: 1 })[0] || "";
}

export function expandGroupedPartList(raw = "") {
  const base = String(raw || "").trim();
  if (!base.includes("/")) return [base];
  const m = base.match(/^([A-Za-z]{2,}[\-/])(.+)$/);
  if (!m) return [base];
  const prefix = m[1];
  return m[2]
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((suffix) => (suffix.includes("-") ? suffix : `${prefix}${suffix}`));
}

export function extractNamedPartsFromHeader(text = "") {
  const source = String(text || "").slice(0, 800);
  const found = new Set();
  for (const m of source.matchAll(PAREN_DEVICE_LIST)) {
    for (const p of expandGroupedPartList(m[1].replace(/\s+/g, ""))) {
      found.add(normalizePartKey(p));
    }
  }
  for (const m of source.matchAll(SLASH_DEVICE_LIST)) {
    for (const p of expandGroupedPartList(m[1])) {
      if (p.split(/[-/]/).length >= 2) found.add(normalizePartKey(p));
    }
  }
  for (const p of extractPartCandidates(source, { max: 12 })) {
    found.add(normalizePartKey(p));
  }
  return [...found];
}

/**
 * Reject chunks whose leading header scopes timing/spec tables to sibling parts only
 * (e.g. ADSP-2103/2162/2164 when query is ADSP-2101).
 */
export function chunkHeaderConflictsWithPart(chunkText = "", section = "", requested = "") {
  if (!requested) return false;
  const head = `${section}\n${String(chunkText || "").slice(0, 600)}`;
  const exclusivityCue =
    /\b(?:SPECIFICATIONS|TIMING PARAMETERS|Clock Signals)\b/i.test(head) ||
    /\([A-Za-z0-9\-\/]{8,}\)/.test(head);

  for (const m of head.matchAll(PAREN_DEVICE_LIST)) {
    const expanded = expandGroupedPartList(m[1].replace(/\s+/g, ""));
    if (expanded.length < 2) continue;
    const includesRequested = expanded.some((p) => partsSameCatalogVariant(p, requested));
    if (includesRequested) continue;
    const sameFamily = expanded.every((p) =>
      partFamilyKey(p).startsWith(partFamilyKey(requested).slice(0, 4))
    );
    if (sameFamily && exclusivityCue) return true;
  }
  return false;
}

function partFamilyKey(token = "") {
  const key = normalizePartKey(token);
  const m = key.match(/^([a-z]{2,}\d{3,4})/);
  return m ? m[1] : key.slice(0, 8);
}

export function parseScopePartsMetadata(meta = {}) {
  const raw = meta.scopeParts || meta.scope_parts || "";
  if (!raw) return [];
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function chunkScopeIncludesPart(meta = {}, chunkText = "", requested = "") {
  if (!requested) return true;
  const scoped = parseScopePartsMetadata(meta);
  if (scoped.length) {
    return scoped.some((p) => textMentionsPart(p, requested));
  }
  if (meta.sectionDeviceHeader && textMentionsPart(meta.sectionDeviceHeader, requested)) {
    return true;
  }
  if (chunkHeaderConflictsWithPart(chunkText, meta.section || "", requested)) {
    return false;
  }
  return true;
}
