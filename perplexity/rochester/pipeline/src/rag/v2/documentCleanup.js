/**
 * Document-level cleanup and content typing (generic across manufacturers).
 *
 * 1. Running headers / footers: cleanPageText only de-duplicated lines WITHIN a
 *    page, so "DocID022799 Rev 13 | 11/136", "Copyright © 2016, Texas
 *    Instruments", "Submit Documentation Feedback" stayed in 8–46% of chunks.
 *    Here a line in the top/bottom zone of a page is removed when the same
 *    line (digits normalised) appears in that zone on a large share of pages.
 *
 * 2. Content type per chunk: table of contents, legal notice, revision history
 *    and ordering pages are tagged so retrieval can drop them for technical
 *    questions instead of letting dotted-leader TOC lines outrank specs.
 */

const EDGE_LINES = 4;

function normalizeRepeatKey(line = "") {
  return String(line)
    .toLowerCase()
    .replace(/\d+/g, "#")
    .replace(/[\s|]+/g, " ")
    .trim();
}

/** A reconstructed data-table row (≥2 cell separators) is never boilerplate. */
function isDataTableRow(line = "") {
  return (String(line).match(/ \| /g) || []).length >= 2;
}

/**
 * @param {{ page: number, text: string }[]} pages cleaned pages
 * @returns {{ pages: { page: number, text: string }[], removed: string[] }}
 */
export function removeRunningHeadersFooters(pages = []) {
  const usable = pages.filter((p) => String(p.text || "").trim());
  if (usable.length < 3) return { pages, removed: [] };
  const zoneKeys = new Map();
  const zoneIdx = pages.map((p) => {
    const lines = String(p.text || "").split("\n");
    const nonEmpty = lines.map((l, i) => (l.trim() ? i : -1)).filter((i) => i >= 0);
    // Short pages: the edge zone never covers more than a third of the page per side.
    const k = Math.max(1, Math.min(EDGE_LINES, Math.floor(nonEmpty.length / 3)));
    const zone = new Set([...nonEmpty.slice(0, k), ...nonEmpty.slice(-k)]);
    const keys = new Set();
    for (const i of zone) {
      const line = lines[i];
      if (isDataTableRow(line)) continue;
      const k = normalizeRepeatKey(line);
      if (k.length >= 3) keys.add(k);
    }
    for (const k of keys) zoneKeys.set(k, (zoneKeys.get(k) || 0) + 1);
    return { lines, zone };
  });
  const threshold = Math.max(3, Math.ceil(usable.length * 0.3));
  const boiler = new Set([...zoneKeys].filter(([, n]) => n >= threshold).map(([k]) => k));
  if (!boiler.size) return { pages, removed: [] };
  const out = pages.map((p, pi) => {
    const { lines, zone } = zoneIdx[pi];
    const kept = lines.filter((l, i) => !(zone.has(i) && !isDataTableRow(l) && boiler.has(normalizeRepeatKey(l))));
    return { ...p, text: kept.join("\n").replace(/\n{3,}/g, "\n\n").trim(), charCount: undefined };
  });
  for (const p of out) p.charCount = p.text.length;
  return { pages: out, removed: [...boiler] };
}

const DOTTED_LEADER = /(?:\.\s?){5,}\s*\|?\s*\d{1,4}\s*$/;
const TOC_HEADING = /^(?:table of contents|contents|list of (?:tables|figures))\s*$/im;
const LEGAL_CUE =
  /\b(?:important notice|legal (?:information|disclaimer)|disclaimer|all rights reserved|without notice|warrant(?:y|ies)|liabilit(?:y|ies)|indemnif|trademarks? of|export control)\b/gi;
const SPEC_UNIT = /\b\d+(?:\.\d+)?\s*(?:[mµunpk]?[AVWΩ]|[kM]?Hz|°C|ns|µs|ms|pF|nF|mV|dB|%)\b/g;
const REVISION_CUE = /\b(?:revision history|document revision history|changes from (?:revision|original))\b/i;
const REVISION_LINE = /^(?:•\s*)?(?:changed|added|updated|deleted|removed|corrected|replaced|modified)\b/i;
const ORDERING_CUE = /\b(?:ordering information|order(?:ing)? (?:code|number)s?|device marking|tape (?:and|&) reel)\b/i;

/**
 * @param {string} body chunk text WITHOUT the identity header
 * @param {{ section?: string, sectionPath?: string }} meta
 * @returns {"toc"|"legal"|"revision_history"|"ordering"|"body"}
 */
export function classifyChunkContent(body = "", meta = {}) {
  const text = String(body || "");
  const lines = text.split("\n").filter((l) => l.trim());
  const sectionLabel = `${meta.sectionPath || ""} ${meta.section || ""}`;
  const leaders = lines.filter((l) => DOTTED_LEADER.test(l)).length;
  if (leaders >= 3 && leaders >= lines.length * 0.3) return "toc";
  if (TOC_HEADING.test(text) && leaders >= 2) return "toc";
  const legalHits = (text.match(LEGAL_CUE) || []).length;
  const specHits = (text.match(SPEC_UNIT) || []).length;
  if ((legalHits >= 3 || /legal|disclaimer|important notice/i.test(sectionLabel)) && specHits < 3) return "legal";
  const revLines = lines.filter((l) => REVISION_LINE.test(l.trim())).length;
  // A "Revision History" section label alone is not enough: a missed heading after it would
  // turn every later page (pin tables, specs) into non-evidence. Need revision cues in the text.
  if (revLines >= 2 && (REVISION_CUE.test(sectionLabel) || REVISION_CUE.test(text))) return "revision_history";
  if (REVISION_CUE.test(sectionLabel) && REVISION_CUE.test(text) && specHits < 3) return "revision_history";
  if (ORDERING_CUE.test(sectionLabel) || (ORDERING_CUE.test(text) && /\|/.test(text))) return "ordering";
  return "body";
}
