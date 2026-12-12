/**
 * Structured validation: sources, cross-part integrity, comparisons, and phrasing.
 */
import { extractPartCandidates, normalizePartKey, partPrefixKey } from "../shared/partNumbers.js";
import {
  datasheetUrlMatchesPart,
  isDirectDatasheetPdfUrl,
  isRochesterProductPageUrl,
  sanitizeCitationUrl,
} from "./rochesterDatasheetUrl.js";
import { snippetField } from "../catalog/rochesterCatalogFilters.js";

export const NOT_VERIFIED_IN_SOURCES = "not verified in retrieved sources";

const DATASHEET_DENIAL_RE =
  /\b(?:the )?datasheet (?:does not|doesn't|did not) specify\b/gi;
const UNSUPPORTED_COMPARE_RE =
  /\b(drop[- ]in|pin[- ]compatible|equivalent|same as|identical to|direct replacement for|interchangeable with)\b/i;

/** Classify citation targets for labelling (product page vs PDF). */
export function classifyRochesterSourceKind(url = "", item = {}) {
  const u = sanitizeCitationUrl(String(url || item.url || item.link || "").trim());
  if (!u) return "unknown";
  if (isDirectDatasheetPdfUrl(u)) return "datasheet_pdf";
  if (isRochesterProductPageUrl(u) || item.officialCatalogRecord || item.sourceType === "catalog") {
    return "product_page";
  }
  if (/\.pdf(\?|$)/i.test(u)) return "datasheet_pdf";
  return "external";
}

/** Malformed or empty markdown links must not ship. */
export function findMalformedMarkdownLinks(text = "") {
  const issues = [];
  const t = String(text || "");
  for (const m of t.matchAll(/\[[^\]]*\]\(([^)]*)\)/g)) {
    const href = String(m[1] || "").trim();
    if (!href || !/^https?:\/\//i.test(href)) {
      issues.push({ href, reason: "empty_or_non_http" });
    }
    if (/[<>"\s]/.test(href)) {
      issues.push({ href, reason: "invalid_characters" });
    }
  }
  return issues;
}

export function stripMalformedMarkdownLinks(text = "") {
  let out = String(text || "");
  out = out.replace(/\[[^\]]*\]\(\s*\)/g, (m) => m.replace(/\(\s*\)/, ""));
  out = out.replace(/\[[^\]]*\]\(([^)]*)\)/g, (full, href) => {
    const u = String(href || "").trim();
    if (!u || !/^https?:\/\//i.test(u) || /[<>"\s]/.test(u)) {
      return full.replace(/\]\([^)]*\)/, "]");
    }
    return full;
  });
  return out;
}

/** Distinguish retrieval gaps from parameters absent in a vendor PDF. */
export function enforceRetrievalGapPhrasing(text = "") {
  let out = String(text || "");
  out = out.replace(DATASHEET_DENIAL_RE, NOT_VERIFIED_IN_SOURCES);
  out = out.replace(
    /\bnot stated in the datasheet\.?/gi,
    `${NOT_VERIFIED_IN_SOURCES}.`
  );
  out = out.replace(
    /\bnot specified in (?:the )?(?:available )?(?:data|documentation|records)\.?/gi,
    `${NOT_VERIFIED_IN_SOURCES}.`
  );
  return out;
}

function mpnFromResultRow(row = {}) {
  return (
    String(row.listProductMpn || "").trim() ||
    snippetField(row.snippet, "Manufacturer OPN") ||
    extractPartCandidates(String(row.title || ""), { max: 1 })[0] ||
    ""
  );
}

/** Search rows must not attach another part's PDF URL as the primary citation. */
export function validateSearchResultSourceIntegrity(results = []) {
  const issues = [];
  for (const row of Array.isArray(results) ? results : []) {
    const mpn = mpnFromResultRow(row);
    const url = sanitizeCitationUrl(row.url || row.link || "");
    if (!mpn || !url) continue;
    if (isDirectDatasheetPdfUrl(url) && !datasheetUrlMatchesPart(url, mpn)) {
      issues.push({ mpn, url, reason: "datasheet_url_part_mismatch" });
    }
    if (row.sourceType === "datasheet" && isRochesterProductPageUrl(url)) {
      issues.push({ mpn, url, reason: "product_page_marked_as_datasheet" });
    }
  }
  return { ok: issues.length === 0, issues };
}

/** Detect comparison / equivalence claims without explicit evidence in results. */
export function detectUnsupportedRelationshipClaims(text = "", results = []) {
  const t = String(text || "");
  if (!UNSUPPORTED_COMPARE_RE.test(t)) return { flagged: false, reason: "" };

  const blob = (Array.isArray(results) ? results : [])
    .map((r) => `${r.title || ""} ${r.snippet || ""}`)
    .join("\n")
    .toLowerCase();
  const explicit =
    /\b(equivalent|alternate|replacement|substitute|same part|drop-in|pin compatible)\b/i.test(blob) ||
    /\bManufacturer OPN:.*\b(same|alternate|equivalent)\b/i.test(blob);

  if (explicit) return { flagged: false, reason: "" };
  return {
    flagged: true,
    reason: "equivalence_or_compatibility_claim_without_record_evidence",
  };
}

/** Soften unsupported relationship claims in post-processing. */
// Only a line that relates parts / devices is a relationship claim: "= same as typical max =
// 0.6 mV" is arithmetic and got "(compatibility must be verified …)" spliced into it.
const RELATIONSHIP_SUBJECT_RE = /\b(?:parts?|devices?|chips?|ics?|replacements?|alternatives?|substitutes?|footprints?|pinouts?|packages?|sockets?|second[- ]source|cross[- ]reference)\b/i;
export function softenUnsupportedRelationshipClaims(text = "") {
  return String(text || "")
    .split("\n")
    .map((line) => {
      if (!UNSUPPORTED_COMPARE_RE.test(line)) return line;
      if (!extractPartCandidates(line, { max: 1 }).length && !RELATIONSHIP_SUBJECT_RE.test(line)) return line;
      return line.replace(
        UNSUPPORTED_COMPARE_RE,
        (m) => `${m} (compatibility must be verified from official documentation)`
      );
    })
    .join("\n");
}

/**
 * If the answer mentions multiple MPNs, flag lines that attribute a field value
 * only present under a different part's catalogue snippet.
 */
export function detectCrossPartFieldLeakage(answerText = "", results = []) {
  const text = String(answerText || "");
  const rows = Array.isArray(results) ? results : [];
  const fieldByMpn = new Map();

  for (const row of rows) {
    const mpn = mpnFromResultRow(row);
    if (!mpn) continue;
    const key = normalizePartKey(mpn);
    fieldByMpn.set(key, {
      mpn,
      package: snippetField(row.snippet, "Package"),
      manufacturer: snippetField(row.snippet, "Manufacturer"),
      description: snippetField(row.snippet, "Description"),
    });
  }

  const mentioned = extractPartCandidates(text, { max: 8 });
  if (mentioned.length < 2) return { ok: true, issues: [] };

  const issues = [];
  for (const mpn of mentioned) {
    const rec = fieldByMpn.get(normalizePartKey(mpn));
    if (!rec?.package) continue;
    const pkg = rec.package.trim();
    if (pkg.length < 3) continue;
    const other = mentioned.find((p) => normalizePartKey(p) !== normalizePartKey(mpn));
    if (!other) continue;
    const otherRec = fieldByMpn.get(normalizePartKey(other));
    if (!otherRec?.package || normalizePartKey(otherRec.package) === normalizePartKey(pkg)) continue;
    const re = new RegExp(
      `${partPrefixKey(mpn)}[\\s\\S]{0,120}\\*\\*Package:\\*\\*\\s*${pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
      "i"
    );
    if (re.test(text)) {
      issues.push({ mpn, other, field: "Package", reason: "possible_cross_part_attribute" });
    }
  }
  return { ok: issues.length === 0, issues };
}

/** Apply structured post-validation to assistant text before display. */
export function applyRochesterEvidenceSafeguards(text = "", options = {}) {
  let out = String(text || "");
  const results = options.searchResults || [];

  out = enforceRetrievalGapPhrasing(out);
  out = stripMalformedMarkdownLinks(out);

  const rel = detectUnsupportedRelationshipClaims(out, results);
  // Cross-reference answers carry the server's own classification (match status / class
  // columns from catalogue data); softening there turned the verdict into "drop-in
  // (compatibility must be verified …)". Their verification warnings are part of the answer.
  const serverClassified = /\|\s*(?:Rochester match status|Match class|Field\s*\|\s*Value)\s*\|/i.test(out);
  if (rel.flagged && !serverClassified) {
    out = softenUnsupportedRelationshipClaims(out);
  }

  return out.trim();
}

export function validateRetrievalPayload(results = []) {
  return validateSearchResultSourceIntegrity(results);
}
