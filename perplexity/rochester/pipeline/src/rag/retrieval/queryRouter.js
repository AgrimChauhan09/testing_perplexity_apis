import { extractPartCandidates } from "../partNumbers.js";

const THEORY_PATTERNS = [
  /\bwhat is an?\s+[a-z0-9][a-z0-9\s-/]{2,48}\??\s*$/i,
  /\bwhat are\s+[a-z0-9][a-z0-9\s-/]{2,48}\??\s*$/i,
  /\bexplain\s+(?:what\s+)?(?:an?\s+)?[a-z][a-z\s-]{3,40}\b/i,
  /\bhow does an?\s+[a-z][a-z\s-/]{3,40}\s+work\b/i,
  /\bhow do\s+[a-z][a-z\s-/]{3,40}\s+work\b/i,
  /\bdifference between\s+.+\s+and\s+.+\b/i,
  /\b(?:compared to|versus|vs\.?)\s+.+\s+(?:and|vs\.?)\s+.+\b/i,
];

const PARAMETRIC_PRODUCT_RE =
  /\b(find|recommend|suggest|need|looking for|search for)\b[\s\S]{0,120}\b(regulator|ldo|linear|mosfet|memory|mcu|microcontroller|op[- ]?amp|diode|zener|transistor)\b/i;

const DATASHEET_CUES =
  /\b(datasheet|part number|mpn|opn|rocelec|rochester|maximum|minimum|operating|supply voltage|package|access time|temperature|specification|AM\d|ADSP|MC\d|54LS|74ACT|1N\d|LM\d)/i;

/**
 * @returns {{ route: 'rag'|'theory'|'mixed'|'parametric', detectedPart: string|null, theorySpan: string|null }}
 */
export function classifyRetrievalQuery(query = "") {
  const q = String(query || "").trim();
  const parts = extractPartCandidates(q, { max: 3 });
  const detectedPart = parts[0] || null;

  const theoryMatch = THEORY_PATTERNS.some((re) => re.test(q));
  const hasDatasheetCue = DATASHEET_CUES.test(q) || parts.length > 0;
  const parametricMatch =
    PARAMETRIC_PRODUCT_RE.test(q) &&
    (/\b(\d+(?:\.\d+)?)\s*v\b/i.test(q) ||
      /\b(at least|minimum|>=|rated for)\s*\d+\s*(ma|a)\b/i.test(q) ||
      /\b\d+\s*mA\b/i.test(q));

  if (parametricMatch && !detectedPart) {
    return { route: "parametric", detectedPart: null, theorySpan: null };
  }

  if (theoryMatch && detectedPart) {
    return { route: "mixed", detectedPart, theorySpan: q };
  }
  if (
    /\bwhat is an?\s+.+\s+and\s+(?:which|what)\b/i.test(q) ||
    (theoryMatch && /\brochester\b/i.test(q) && /\b(which|what)\s+(parts?|products?)\b/i.test(q))
  ) {
    return { route: "mixed", detectedPart, theorySpan: q };
  }
  if (theoryMatch && !hasDatasheetCue) {
    return { route: "theory", detectedPart: null, theorySpan: q };
  }
  return { route: "rag", detectedPart, theorySpan: null };
}
