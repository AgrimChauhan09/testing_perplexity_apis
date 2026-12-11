/**
 * Parametric discovery: decompose query → retrieve candidates → gather evidence (bounded retries).
 */
import { categoryEvidence, isMeasurementOrDocToken } from "./categoryEvidence.js";
import {
  inferRatedOutputCurrentMa,
  isAmbiguousFamilyToken,
  partNumberFailsMinOutputCurrent,
} from "./partRatingInference.js";
import { extractPartCandidates } from "../partNumbers.js";
import { multiManufacturerRetrieveFormatted } from "../multiManufacturerRetrieve.js";
import {
  buildParametricSearchQueries,
  buildTargetedEvidenceQueries,
  evidenceBaseQuery,
  extractStructuredRequirements,
  requirementsToValidationPayload,
} from "./requirementExtraction.js";
import {
  validateRequirementsAgainstEvidence,
  qualificationTier,
} from "./parametricValidation.js";
import {
  filterProfilesByManufacturerHint,
  listDatasheetRagProfiles,
  listParametricDiscoveryProfiles,
} from "../manufacturerProfiles.js";

function normalizePartKey(part = "") {
  return String(part || "")
    .trim()
    .replace(/[^a-z0-9]/gi, "")
    .toUpperCase();
}

function partsFromHit(hit = {}, options = {}) {
  const found = new Set();
  const meta = hit.metadata || {};
  if (meta.productName) found.add(String(meta.productName).trim());
  if (meta.series) found.add(String(meta.series).trim());
  const docId = hit.documentId || meta.documentId;
  if (docId) {
    const resolved = options.resolvePartFromDocumentId?.(String(docId).trim());
    if (resolved) found.add(resolved);
  }
  for (const c of extractPartCandidates(hit.text || "", { max: 4 })) {
    found.add(c);
  }
  return [...found].filter((p) => p.length >= 3);
}

/**
 * Discover candidate part numbers from indexed datasheets (not catalogue-only).
 */
export async function discoverCandidatesFromRag(query, options = {}) {
  const requirements = options.requirements || extractStructuredRequirements(query);
  const hint = requirements.manufacturer_hint
    ? { key: requirements.manufacturer_hint }
    : options.manufacturerHint || null;
  const profiles =
    options.profiles ||
    (options.parametricDiscovery
      ? listParametricDiscoveryProfiles()
      : filterProfilesByManufacturerHint(listDatasheetRagProfiles(), hint));

  const discoveryTopK = Math.min(options.discoveryTopK || 10, 12);
  const searches = buildParametricSearchQueries(query, requirements);
  const byKey = new Map();

  // These alternate formulations are independent. Running them serially made
  // a two-query discovery pass pay the full remote-vector/BM25/rerank latency
  // twice before validation could even begin.
  const packs = await Promise.all(
    searches.map((sq) =>
      // options.retrieve: pluggable retrieval backend (Milvus in milvus_rag
      // mode); defaults to the v1 multi-profile vector/BM25 retrieval.
      (options.retrieve || multiManufacturerRetrieveFormatted)(sq, {
        ...options,
        profiles,
        topK: discoveryTopK,
        forceRag: true,
        extractedRequirements: requirementsToValidationPayload(requirements),
        manufacturerFilter: hint ? { key: hint.key } : options.manufacturerFilter,
      })
    )
  );
  for (const pack of packs) {
    for (const h of pack.results || []) {
      for (const part of partsFromHit(h, options)) {
        const key = normalizePartKey(part);
        if (key.length < 3) continue;
        if (!byKey.has(key)) {
          byKey.set(key, { part, key, hits: [], source: "rag_discovery" });
        }
        byKey.get(key).hits.push(h);
      }
    }
  }

  return [...byKey.values()].sort((a, b) => b.hits.length - a.hits.length);
}

/**
 * Rank a discovery candidate from EVIDENCE (generic across manufacturers):
 *  - device class stated in the datasheet text (categoryEvidence), not MPN prefixes
 *  - requested numbers present in the text (output voltage, current, flash)
 *  - output-current inference from the orderable MPN where it is printed
 * The previous version boosted / penalised hard-coded prefix lists
 * (TPS|TLV|LP|MIC → LDO, OPA → op amp, STM32 → MCU, ADS|BQ|AMC → never LDO,
 * "TPS775 +35"), tuned to a 13-PDF test pack.
 */
export function scoreParametricCandidate(part, requirements = {}, hitPreview = "") {
  let score = 0;
  const p = normalizePartKey(part);
  const blob = `${part} ${hitPreview}`;
  const lower = blob.toLowerCase();
  const outV = requirements.output_voltage_v ?? requirements.outputVoltageV;
  const needMa = requirements.minimum_output_current_ma ?? requirements.minOutputCurrentMa;
  const minFlash = requirements.flash_kb ?? requirements.minFlashKb;

  const ev = categoryEvidence(blob, requirements);
  if (ev.category) {
    score += Math.min(ev.own, 6) * 12;
    score -= Math.min(ev.other, 6) * 8;
    if (ev.own === 0) score -= ev.other >= 2 ? 120 : 40;
  }

  if (outV != null) {
    const v = String(outV).replace(".", "\\.");
    if (new RegExp(`\\b${v}\\s*v\\b`, "i").test(blob)) score += 18;
    // Fixed-voltage orderables usually encode the voltage (…-3.3, …33…).
    if (p.includes(String(outV).replace(".", ""))) score += 8;
  }

  if (needMa != null) {
    if (partNumberFailsMinOutputCurrent(part, needMa)) score -= 100;
    if (needMa >= 400 && isAmbiguousFamilyToken(part)) score -= 70;
    const rated = inferRatedOutputCurrentMa(part);
    if (rated != null && rated >= needMa) score += 40;
    // Any printed current rating at or above the requirement.
    for (const m of lower.matchAll(/\b(\d+(?:\.\d+)?)\s*(ma|a)\b/g)) {
      const ma = m[2] === "a" ? Number(m[1]) * 1000 : Number(m[1]);
      if (ma >= needMa && ma <= needMa * 20) {
        score += 12;
        break;
      }
    }
  }

  if (minFlash != null) {
    for (const m of lower.matchAll(/\b(\d+)\s*k(?:b|bytes?)\b[^.\n]{0,30}flash|flash[^.\n]{0,30}?\b(\d+)\s*k(?:b|bytes?)\b/g)) {
      const kb = Number(m[1] || m[2]);
      if (kb >= minFlash) {
        score += 20;
        break;
      }
    }
  }

  return score;
}

/** Part numbers that are the datasheet's own identity (catalogue line / documented parts). */
function identityKeysOfHits(hits = []) {
  const keys = new Set();
  for (const h of hits) {
    const md = h.metadata || {};
    for (const v of [md.productName, md.productGeneric, md.series, h.product]) if (v) keys.add(normalizePartKey(v));
    for (const v of String(md.documentParts || "").split(",")) if (v.trim()) keys.add(normalizePartKey(v.trim()));
  }
  return keys;
}

export function rankDiscoveredCandidates(discovered = [], requirements = {}) {
  const needMa =
    requirements.minimum_output_current_ma ?? requirements.minOutputCurrentMa ?? null;
  return [...discovered]
    .filter((entry) => {
      // Measurements / literature numbers that merely look like MPNs ("M400ns", "SLVS123").
      if (isMeasurementOrDocToken(entry.part)) return false;
      if (needMa == null) return true;
      if (partNumberFailsMinOutputCurrent(entry.part, needMa)) return false;
      if (needMa >= 400 && isAmbiguousFamilyToken(entry.part)) return false;
      return true;
    })
    .map((entry) => {
      const hits = entry.hits || [];
      const preview = hits.map((h) => h.text || "").join(" ").slice(0, 4000);
      let parametricScore = scoreParametricCandidate(entry.part, requirements, preview);
      // A datasheet's own part (catalogue line / documented orderable) beats a
      // token that merely appears in some text.
      parametricScore += identityKeysOfHits(hits).has(normalizePartKey(entry.part)) ? 25 : -15;
      parametricScore += Math.min(hits.length, 5) * 3;
      return { ...entry, parametricScore };
    })
    .filter((entry) => (entry.parametricScore ?? 0) > -40)
    .sort((a, b) => (b.parametricScore ?? 0) - (a.parametricScore ?? 0));
}

const MAX_EVIDENCE_QUERIES = Number(process.env.RAG_PARAMETRIC_EVIDENCE_ROUNDS || 2);

/**
 * Gather datasheet evidence for one candidate with bounded targeted retries.
 */
export async function gatherValidatedEvidenceForPart(part, query, options = {}) {
  const requirements = options.requirements || extractStructuredRequirements(query);
  const payload = requirementsToValidationPayload(requirements);
  const hint = requirements.manufacturer_hint
    ? { key: requirements.manufacturer_hint }
    : options.manufacturerHint || null;
  const profiles =
    options.profiles ||
    (options.parametricDiscovery
      ? listParametricDiscoveryProfiles()
      : filterProfilesByManufacturerHint(listDatasheetRagProfiles(), hint));

  const baseQ = evidenceBaseQuery(part, requirements);
  let evidenceParts = [];
  let validation = validateRequirementsAgainstEvidence(payload, "", part);

  const runRetrieve = async (q) => {
    const pack = await (options.retrieve || multiManufacturerRetrieveFormatted)(q, {
      ...options,
      profiles,
      topK: 8,
      forceRag: true,
      requestedPart: part,
      extractedRequirements: payload,
    });
    return (pack.results || []).map((r) => r.text).filter(Boolean);
  };

  evidenceParts.push(...(await runRetrieve(baseQ)));

  for (let round = 0; round < MAX_EVIDENCE_QUERIES; round++) {
    validation = validateRequirementsAgainstEvidence(payload, evidenceParts.join("\n\n"), part);
    if (validation.failures.length === 0 && validation.unknowns.length === 0) break;
    if (validation.failures.length > 0) break;

    const missing = validation.rows.filter((r) => r.status === "UNKNOWN").map((r) => r.requirement);
    const targeted = buildTargetedEvidenceQueries(part, requirements, missing);
    if (!targeted.length) break;
    const tq = targeted[round % targeted.length];
    evidenceParts.push(...(await runRetrieve(tq)));
  }

  validation = validateRequirementsAgainstEvidence(payload, evidenceParts.join("\n\n"), part);
  const tier = qualificationTier(validation);

  return {
    part,
    evidenceText: evidenceParts.join("\n\n"),
    validation,
    tier,
    requirements: payload,
  };
}
