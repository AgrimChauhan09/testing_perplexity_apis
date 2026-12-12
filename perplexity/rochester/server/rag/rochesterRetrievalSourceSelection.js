/**
 * Conversation-intelligence layer: which evidence backend should answer this turn,
 * and whether retrieved rows actually satisfy that need before synthesis.
 */
import { extractPartCandidates, extractRequestedCatalogPart } from "../shared/partNumbers.js";
import { isRochesterPolicyOnlyTurn } from "./rochesterPolicyEvidence.js";
import { isSourcingDocumentationFollowUp } from "../intent/rochesterClaimContext.js";
import { buildMergedParametricUserQuery } from "../intent/rochesterQueryConstraints.js";
import { isRochesterParametricEngineeringQuery } from "../prompts/rochesterPrompt.js";
import { classifyRetrievalQuery } from "../../pipeline/src/rag/retrieval/queryRouter.js";
import { maskEngineeringHowMuch } from "../intent/rochesterEngineeringSignals.js";

export const ROCHESTER_EVIDENCE_NEED = {
  COMMERCE: "commerce",
  DATASHEET_TECH: "datasheet_tech",
  EXTERNAL_SOURCING: "external_sourcing",
  EXTERNAL_LIFECYCLE: "external_lifecycle",
  EXTERNAL_MANUFACTURER: "external_manufacturer",
  EXTERNAL_ALTERNATIVES: "external_alternatives",
  EXTERNAL_GENERAL: "external_general",
  PARAMETRIC: "parametric",
};

const LIVE_COMMERCE_RE =
  /\b(stock|inventory|in[- ]?stock|availability|unit price|pricing|priced|how much|\bcost\b|moq|quote|lead time)\b/i;

const TECHNICAL_DOCUMENT_RE =
  /\b(datasheet|data sheet|\bpdf\b|pinout|package|operating voltage|supply voltage|electrical characteristics|timing|specification)\b/i;

const SOURCING_RE =
  /\b(not a broker|broker[- ]sourced|authorized(?:\s+source|\s+sourcing|\s+distribution)?|original manufacturer|oem(?:\s+part)?|traceab(?:le|ility)|authentic(?:ity)?|counterfeit|grey market|gray market|franchised|direct from (?:the )?manufacturer)\b/i;

const LIFECYCLE_RE =
  /\b(obsolete|obsolescence|discontinued|eol|end[- ]of[- ]life|lifecycle|nrnd|last time buy|ltb|active status|production status)\b/i;

const MANUFACTURER_ID_RE =
  /\b(who makes|who manufactures|which manufacturer|manufacturer of|made by|brand (?:is|for)|original equipment)\b/i;

const ALTERNATIVES_RE =
  /\b(alternative|substitute|replacement|cross[- ]ref|pin[- ]compatible|drop[- ]in|equivalent part|similar part)\b/i;

const PRONOUN_RE = /\b(this|that|it|these|those|the same)\b/i;

function activePart(userQuery = "", topicHint = "", messages = []) {
  const q = String(userQuery || "").trim();
  return (
    String(topicHint || "").trim() ||
    extractRequestedCatalogPart(q) ||
    extractPartCandidates(q, { max: 1 })[0] ||
    ""
  );
}

function mergedQuery(userQuery = "", messages = []) {
  return buildMergedParametricUserQuery(messages, userQuery) || String(userQuery || "");
}

/**
 * @returns {{ need: string, kind: string, reason: string } | null}
 */
export function classifyRochesterEvidenceNeed(userQuery = "", topicHint = "", messages = []) {
  const q = String(userQuery || "").trim();
  if (!q) return null;

  if (LIVE_COMMERCE_RE.test(maskEngineeringHowMuch(q)) && !/\bhow does\b/i.test(q)) {
    const part = activePart(q, topicHint, messages);
    if (part || PRONOUN_RE.test(q)) {
      return { need: ROCHESTER_EVIDENCE_NEED.COMMERCE, kind: "commercial", reason: "live_pricing_inventory" };
    }
  }

  if (isRochesterParametricEngineeringQuery(q) || isRochesterParametricEngineeringQuery(mergedQuery(q, messages))) {
    return { need: ROCHESTER_EVIDENCE_NEED.PARAMETRIC, kind: "parametric", reason: "parametric_engineering" };
  }

  if (TECHNICAL_DOCUMENT_RE.test(q) && !SOURCING_RE.test(q) && !LIFECYCLE_RE.test(q)) {
    return { need: ROCHESTER_EVIDENCE_NEED.DATASHEET_TECH, kind: "product", reason: "technical_documentation" };
  }

  const part = activePart(q, topicHint, messages);
  const sourcingFollowUp = isSourcingDocumentationFollowUp(q, messages);
  const productDocumentationFollowUp =
    part &&
    /\b(document(?:ation|s)?|proof|evidence|certificate|coc|traceability|lot(?:\s+code)?|date code|packing|reel)\b/i.test(
      q
    ) &&
    /\b(that|this|it|part|previous|above)\b/i.test(q) &&
    !SOURCING_RE.test(q) &&
    !sourcingFollowUp;

  if (productDocumentationFollowUp) {
    return {
      need: ROCHESTER_EVIDENCE_NEED.DATASHEET_TECH,
      kind: "product_documentation",
      reason: "active_part_documentation_follow_up",
    };
  }

  if (
    (isRochesterPolicyOnlyTurn(q, topicHint, messages) && !productDocumentationFollowUp) ||
    SOURCING_RE.test(q) ||
    (SOURCING_RE.test(mergedQuery(q, messages)) && part) ||
    (sourcingFollowUp && part)
  ) {
    return {
      need: ROCHESTER_EVIDENCE_NEED.EXTERNAL_SOURCING,
      kind: sourcingFollowUp ? "sourcing_documentation" : "service_policy",
      reason: "authorized_vs_broker_or_sourcing",
    };
  }

  if (LIFECYCLE_RE.test(q) || (LIFECYCLE_RE.test(mergedQuery(q, messages)) && part)) {
    return {
      need: ROCHESTER_EVIDENCE_NEED.EXTERNAL_LIFECYCLE,
      kind: "service_policy",
      reason: "lifecycle_status",
    };
  }

  if (MANUFACTURER_ID_RE.test(q) && (part || PRONOUN_RE.test(q))) {
    return {
      need: ROCHESTER_EVIDENCE_NEED.EXTERNAL_MANUFACTURER,
      kind: "product_identity",
      reason: "manufacturer_identification",
    };
  }

  if (ALTERNATIVES_RE.test(q)) {
    return {
      need: ROCHESTER_EVIDENCE_NEED.EXTERNAL_ALTERNATIVES,
      kind: "product_research",
      reason: "alternatives_research",
    };
  }

  const routing = classifyRetrievalQuery(q);
  if (routing.route === "theory" && !part && !TECHNICAL_DOCUMENT_RE.test(q)) {
    return { need: ROCHESTER_EVIDENCE_NEED.DATASHEET_TECH, kind: "general_theory", reason: "general_theory" };
  }

  if (part && (PRONOUN_RE.test(q) || q.length < 80)) {
    if (/\b(sourc|broker|authorized|lifecycle|obsolete|manufacturer)\b/i.test(q)) {
      return {
        need: ROCHESTER_EVIDENCE_NEED.EXTERNAL_GENERAL,
        kind: "service_policy",
        reason: "short_part_follow_up_research",
      };
    }
  }

  return null;
}

function rowText(row = {}) {
  return `${row.title || ""} ${row.snippet || ""} ${row.url || ""}`.toLowerCase();
}

function rowsHaveCatalogManufacturer(rows = []) {
  return rows.some((r) => {
    if (!r.officialCatalogRecord && r.sourceType !== "catalog") return false;
    const t = rowText(r);
    return /\bmanufacturer\b/i.test(t) && t.length > 40;
  });
}

function rowsHaveSourcingSignals(rows = []) {
  return rows.some((r) => {
    const t = rowText(r);
    return (
      /\bauthorized|not a broker|broker|franchised|traceab|original manufacturer|lifecycle|discontinu|obsolete|eol\b/i.test(
        t
      ) && t.length > 30
    );
  });
}

function rowsHaveTechnicalSignals(rows = [], part = "") {
  const ds = rows.filter((r) => r.sourceType === "datasheet" || r.officialTechnicalPdf);
  if (!ds.length) return false;
  const pk = String(part || "").toLowerCase();
  if (pk) {
    return ds.some((r) => rowText(r).includes(pk.slice(0, Math.min(pk.length, 8))));
  }
  return ds.some((r) => {
    const t = rowText(r);
    return (
      /\bvoltage|package|mhz|ma\b|operating|temperature|pin|specification\b/i.test(t) &&
      !/^amplifiers amplifier\.ti\.com/i.test(t.trim())
    );
  });
}

/**
 * True when existing searchResults cannot ground the classified need (trigger Perplexity).
 */
export function evidenceInsufficientForNeed({
  evidenceNeed = null,
  searchResults = [],
  userQuery = "",
  topicHint = "",
} = {}) {
  if (!evidenceNeed?.need) return false;
  const rows = Array.isArray(searchResults) ? searchResults : [];
  const part = activePart(userQuery, topicHint);

  switch (evidenceNeed.need) {
    case ROCHESTER_EVIDENCE_NEED.COMMERCE:
      return !rows.some((r) => r.officialCatalogRecord || r.sourceType === "catalog");
    case ROCHESTER_EVIDENCE_NEED.DATASHEET_TECH:
    case ROCHESTER_EVIDENCE_NEED.PARAMETRIC:
      return !rowsHaveTechnicalSignals(rows, part);
    case ROCHESTER_EVIDENCE_NEED.EXTERNAL_MANUFACTURER:
      return !rowsHaveCatalogManufacturer(rows) && !rowsHaveSourcingSignals(rows);
    case ROCHESTER_EVIDENCE_NEED.EXTERNAL_SOURCING:
    case ROCHESTER_EVIDENCE_NEED.EXTERNAL_LIFECYCLE:
    case ROCHESTER_EVIDENCE_NEED.EXTERNAL_ALTERNATIVES:
    case ROCHESTER_EVIDENCE_NEED.EXTERNAL_GENERAL:
      if (rows.some((r) => r.ragPerplexityFallback || r.sourceType === "site_search")) return false;
      return !rowsHaveSourcingSignals(rows) && !rows.some((r) => r.sourceType === "policy");
    default:
      return false;
  }
}

/** Primary source before retrieval runs (for logging + route hints). */
export function resolvePreferredRetrievalSource(evidenceNeed = null) {
  if (!evidenceNeed?.need) return "datasheet_rag";
  if (evidenceNeed.need === ROCHESTER_EVIDENCE_NEED.COMMERCE) return "commerce";
  if (evidenceNeed.need === ROCHESTER_EVIDENCE_NEED.PARAMETRIC) return "datasheet_rag";
  if (evidenceNeed.need === ROCHESTER_EVIDENCE_NEED.DATASHEET_TECH) return "datasheet_rag";
  if (evidenceNeed.need === ROCHESTER_EVIDENCE_NEED.EXTERNAL_MANUFACTURER) return "datasheet_rag";
  return "perplexity_research";
}
