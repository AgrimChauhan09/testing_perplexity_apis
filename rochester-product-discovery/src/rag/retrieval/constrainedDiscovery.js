/**
 * Parametric discovery: decompose query → retrieve candidates → gather evidence (bounded retries).
 */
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
      multiManufacturerRetrieveFormatted(sq, {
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

/** Rank discovery candidates for regulator/LDO parametric queries (generic heuristics). */
export function scoreParametricCandidate(part, requirements = {}, hitPreview = "") {
  let score = 0;
  const p = normalizePartKey(part);
  const blob = `${part} ${hitPreview}`.toLowerCase();
  const req = {
    require_ldo: requirements.require_ldo ?? requirements.requireLdo,
    output_voltage_v: requirements.output_voltage_v ?? requirements.outputVoltageV,
    minimum_output_current_ma:
      requirements.minimum_output_current_ma ?? requirements.minOutputCurrentMa,
    manufacturer_hint: requirements.manufacturer_hint ?? requirements.manufacturerHint,
  };

  if (req.require_ldo) {
    if (/^(TPS|TLV|LP\d|LM1117|UA78|MIC52|MIC29|TPS7)/i.test(p)) score += 45;
    if (/\b(ldo|low dropout|linear regulator)\b/i.test(blob)) score += 12;
    if (/^BQ/i.test(p)) score -= 35;
    if (/^(AMC|OPA|ISO|ADS|DAC|HMC|MSP|TMS|STM32|INA|PCM|LTC|LTM|MAX\d{4}|2177|5962)/i.test(p)) {
      score -= 150;
    }
  }

  const cat = requirements.product_category;
  if (cat === "discrete_mosfet") {
    if (/^(PSMN|BSC|IRF|SI|NDS|DMN|2N7002)/i.test(p)) score += 40;
    if (/\b(mosfet|n-channel|logic level|rds|vds)\b/i.test(blob)) score += 15;
    if (/^LFPAK|^DPAK|^SOT/i.test(p) && !/\b(mosfet|psmn|irf)\b/i.test(blob)) score -= 25;
  }

  if (cat === "op_amp") {
    // Prefer application-relevant operational amplifiers over documents that
    // merely mention a precision parameter.  This keeps zero-drift parts such
    // as OPA333 ahead of regulators, PWM controllers, and comparators.
    if (/^(OPA|AD\d|LM\d|TLC|TLV|LMP|MAX\d|LT\d)/i.test(p)) score += 28;
    if (/\b(?:operational amplifier|op[- ]?amp|zero[- ]?drift|auto[- ]?zero)\b/i.test(blob)) {
      score += 48;
    }
    if (/\b(?:precision|low[- ]?offset|rail[- ]?to[- ]?rail|sensor interface)\b/i.test(blob)) {
      score += 28;
    }
    if (/\b(?:ldo|linear regulator|voltage regulator|pwm comparator|battery charger)\b/i.test(blob)) {
      score -= 160;
    }
    if (/^(TPS|UC\d{3}|MC145|BQ\d|ADS\d|DAC\d|STM32|MSP|TMS|5962)/i.test(p)) score -= 220;
  }

  if (req.output_voltage_v != null) {
    const v = String(req.output_voltage_v);
    if (new RegExp(`\\b${v.replace(".", "\\.")}\\s*v`, "i").test(blob)) score += 18;
    if (p.includes(v.replace(".", "")) || /77533|1117|33/i.test(p)) score += 8;
  }

  if (req.minimum_output_current_ma != null && req.minimum_output_current_ma >= 400) {
    const need = req.minimum_output_current_ma;
    if (partNumberFailsMinOutputCurrent(part, need)) score -= 100;
    if (isAmbiguousFamilyToken(part)) score -= 70;
    const rated = inferRatedOutputCurrentMa(part);
    if (rated != null && rated >= need) score += 40;
    if (/^TPS775|^TPS776/.test(p)) score += 35;
    if (/^TLV775/.test(p)) score += 38;
    if (/^TPS773|^TPS774/.test(p)) score -= 50;
    if (/\b500\s*ma\b|\b0\.5\s*a\b/i.test(blob)) score += 12;
  } else if (req.minimum_output_current_ma != null) {
    if (/\b500\s*ma\b/i.test(blob)) score += 8;
  }

  if (req.manufacturer_hint === "ti") {
    if (/^(TPS|TLV|TMS)/i.test(p)) score += 22;
    if (/^BQ/i.test(p)) score -= 20;
  }

  if (cat === "microcontroller") {
    if (/^STM32L/i.test(p)) score += 55;
    if (/^STM32/i.test(p)) score += 40;
    if (/\b(cortex-m0|cortex-m3|cortex-m4|stm32|microcontroller|mcu)\b/i.test(blob)) score += 18;
    if (req.manufacturer_hint === "st" && /^STM/i.test(p)) score += 25;
    if (/^P1010|^MPC85|^QorIQ|^LS10/i.test(p)) score -= 130;
    if (/\b(communications processor|cortex-a5|gigabit ethernet|sata)\b/i.test(blob)) score -= 90;
    if (/^BQ|^TPS7|^TPS77|^LF\d{3}/i.test(p)) score -= 70;
    const minFlash = requirements.flash_kb ?? requirements.minFlashKb;
    if (minFlash != null && minFlash >= 128) {
      if (/\b256\s*k(?:b|bytes?)?\b/i.test(blob) || /256/.test(p)) score += 20;
      if (/\b128\s*k(?:b|bytes?)?\b/i.test(blob)) score += 12;
    }
  }

  return score;
}

export function rankDiscoveredCandidates(discovered = [], requirements = {}) {
  const needMa =
    requirements.minimum_output_current_ma ?? requirements.minOutputCurrentMa ?? null;
  const cat = requirements.product_category;
  return [...discovered]
    .filter((entry) => {
      if (cat === "microcontroller") {
        const pk = normalizePartKey(entry.part);
        if (/^P1010|^MPC85|^QorIQ|^LS10|^TPS7|^BQ/i.test(pk)) return false;
      }
      if (needMa == null) return true;
      if (partNumberFailsMinOutputCurrent(entry.part, needMa)) return false;
      if (needMa >= 400 && isAmbiguousFamilyToken(entry.part)) return false;
      return true;
    })
    .map((entry) => {
      const preview = (entry.hits || []).map((h) => h.text || "").join(" ").slice(0, 4000);
      return {
        ...entry,
        parametricScore: scoreParametricCandidate(entry.part, requirements, preview),
      };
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
    const pack = await multiManufacturerRetrieveFormatted(q, {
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
