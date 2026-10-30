/**
 * Parametric product discovery in datasheet RAG mode:
 * discover (indexed PDFs first) → gather evidence → validate → rank.
 */
import { fetchRochesterCommerceSearchResults } from "./rochesterCatalog.js";
import { parseQueryConstraints } from "./rochesterCatalogFilters.js";
import { extractPartCandidates } from "./partNumbers.js";
import { buildSpecRichSnippet } from "../../rochester-product-discovery/src/rag/retrieval/specEnrichment.js";
import { planRochesterCommerceSearch, extractManufacturerHint } from "./rochesterCommerceIntent.js";
import { ragSnippetChars } from "./rochesterRagSynthesis.js";
import { sanitizeCitationUrl } from "./rochesterDatasheetUrl.js";
import {
  extractStructuredRequirements,
  requirementsToValidationPayload,
} from "../../rochester-product-discovery/src/rag/retrieval/requirementExtraction.js";
import {
  formatValidationForSnippet,
  qualificationTier,
  validateRequirementsAgainstEvidence,
} from "../../rochester-product-discovery/src/rag/retrieval/parametricValidation.js";
import {
  discoverCandidatesFromRag,
  gatherValidatedEvidenceForPart,
  rankDiscoveredCandidates,
  scoreParametricCandidate,
} from "../../rochester-product-discovery/src/rag/retrieval/constrainedDiscovery.js";
import {
  isAmbiguousFamilyToken,
  partNumberFailsMinOutputCurrent,
  resolveFixedVoltageSku,
} from "../../rochester-product-discovery/src/rag/retrieval/partRatingInference.js";

const MAX_VALIDATE_PARTS = Number(process.env.RAG_PARAMETRIC_MAX_VALIDATE || 6);

function skipParametricCandidate(part, structured = {}) {
  const key = partKey(part);
  if (!key) return true;
  const cat = structured.product_category;
  if (cat === "linear_ldo" || structured.require_ldo) {
    if (/^(AMC|OPA|ISO|ADS|DAC|HMC|MSP|TMS|STM32|INA|PCM|LTC|LTM|MAX\d{4}|2177|5962)/i.test(key)) {
      return true;
    }
  }
  if (cat === "discrete_mosfet") {
    if (/^(TPS7|TLV7|LM1117|AMS1117|UA78|MIC52|LP59)/i.test(key)) return true;
  }
  return false;
}
const CATALOG_TIMEOUT_MS = Number(process.env.RAG_PARAMETRIC_CATALOG_MS || 8000);

async function createPerplexityRagEmbedder() {
  const { getEmbedding } = await import("./index.js");
  const model = process.env.RAG_EMBEDDING_MODEL || "Xenova/all-MiniLM-L6-v2";
  return {
    provider: "perplexity-server",
    model,
    dimension: 384,
    embedQuery: (text) => getEmbedding(text),
    embedDocuments: async (texts) => {
      const vectors = [];
      for (const t of texts) {
        vectors.push(await getEmbedding(t));
      }
      return vectors;
    },
  };
}

export function extractParametricRequirements(query = "") {
  const structured = extractStructuredRequirements(query);
  const plan = planRochesterCommerceSearch(query, { maxResults: 8 });
  const constraints = parseQueryConstraints(query, plan);
  const isMosfet = structured.product_category === "discrete_mosfet";

  const shared = {
    productCategory: structured.product_category,
    productType:
      structured.product_type ||
      (structured.require_ldo ? "linear regulator / LDO" : constraints.productType || null),
    manufacturerHint: structured.manufacturer_hint,
    requireLdo: Boolean(structured.require_ldo || (!isMosfet && constraints.requireLdo)),
    requireSwitching: constraints.requireSwitching,
    tempMinC: constraints.tempMinC,
    requireLogicLevel: structured.require_logic_level,
    loadVoltageV: structured.load_voltage_v,
    gateDriveV: structured.gate_drive_v,
    minLoadCurrentMa: structured.minimum_load_current_ma,
  };

  if (isMosfet) {
    return shared;
  }

  return {
    ...shared,
    outputVoltageV: structured.output_voltage_v ?? constraints.outputVoltageV,
    minOutputCurrentMa: structured.minimum_output_current_ma,
    inputVoltageV: structured.input_voltage_v,
  };
}

export function validateCandidateAgainstRequirements(part, evidenceText = "", requirements = {}) {
  const structured = {
    ...requirementsToValidationPayload({
      product_category: requirements.productCategory,
      output_voltage_v: requirements.outputVoltageV,
      minimum_output_current_ma: requirements.minOutputCurrentMa,
      input_voltage_v: requirements.inputVoltageV,
      load_voltage_v: requirements.loadVoltageV,
      gate_drive_v: requirements.gateDriveV,
      minimum_load_current_ma: requirements.minLoadCurrentMa,
      require_ldo: requirements.requireLdo,
      require_logic_level: requirements.requireLogicLevel,
      product_type: requirements.productType,
    }),
    tempMinC: requirements.tempMinC,
    temperature_min_c: requirements.tempMinC,
  };
  const v = validateRequirementsAgainstEvidence(structured, evidenceText, part);
  return {
    part: v.part,
    match: v.match,
    tier: qualificationTier(v),
    passes: v.passes,
    failures: v.failures,
    unknowns: v.unknowns,
    validationRows: v.rows,
  };
}

function partKey(part = "") {
  return String(part || "")
    .replace(/[^a-z0-9]/gi, "")
    .toUpperCase();
}

function expandPartVariants(part, requirements = {}) {
  if (requirements.productCategory === "discrete_mosfet") {
    const p = String(part || "").trim();
    return p ? [p] : [];
  }

  const needMa = requirements.minOutputCurrentMa;
  const outV = requirements.outputVoltageV;
  let p = resolveFixedVoltageSku(String(part || "").trim(), outV);
  const variants = new Set();

  const add = (candidate) => {
    const c = resolveFixedVoltageSku(candidate, outV);
    if (!c || partNumberFailsMinOutputCurrent(c, needMa)) return;
    variants.add(c);
  };

  add(p);

  if (isAmbiguousFamilyToken(p) || /^TPS77$/i.test(partKey(p))) {
    add("TPS775");
    add("TPS776");
    add("TLV775");
  }

  if (/^TPS775$/i.test(partKey(p)) && outV === 3.3) add("TPS77533");
  if (/^TPS776$/i.test(partKey(p)) && outV === 3.3) add("TPS77633");

  return [...variants];
}

async function validatePartWithDiscovery(part, userQuery, requirements, embedder, hint) {
  const structuredReq = extractStructuredRequirements(userQuery);
  let best = null;
  for (const variant of expandPartVariants(part, requirements)) {
    const gathered = await gatherValidatedEvidenceForPart(variant, userQuery, {
      embedder,
      skipHfReranker: true,
      requirements: structuredReq,
      manufacturerHint: hint,
      parametricDiscovery: true,
    });
    if (!best || tierRank(gathered.tier) > tierRank(best.check.tier)) {
      best = {
        part: variant,
        snippet: gathered.evidenceText,
        check: {
          part: gathered.part,
          match: gathered.validation.match,
          tier: gathered.tier,
          passes: gathered.validation.passes,
          failures: gathered.validation.failures,
          unknowns: gathered.validation.unknowns,
          validationRows: gathered.validation.rows,
        },
      };
    }
    if (best.check.tier === "verified") break;
  }
  return best || { part, snippet: "", check: { part, tier: "unknown", match: false, passes: [], failures: [], unknowns: [] } };
}

function tierRank(tier) {
  if (tier === "verified") return 4;
  if (tier === "partial") return 3;
  if (tier === "unknown") return 2;
  return 1;
}

async function fetchCatalogWithTimeout(userQuery, clientConfig) {
  try {
    return await Promise.race([
      fetchRochesterCommerceSearchResults({
        query: userQuery,
        maxResults: 6,
        clientConfig,
      }),
      new Promise((resolve) => setTimeout(() => resolve([]), CATALOG_TIMEOUT_MS)),
    ]);
  } catch {
    return [];
  }
}

/**
 * @returns {{ searchResults: object[], requirements: object, validationSummary: object }}
 */
export async function searchParametricDatasheetRag(userQuery, clientConfig) {
  const t0 = Date.now();
  const requirements = extractParametricRequirements(userQuery);
  const structured = extractStructuredRequirements(userQuery);
  const hint =
    extractManufacturerHint(userQuery) ||
    (requirements.manufacturerHint ? { key: requirements.manufacturerHint } : null);
  const embedder = await createPerplexityRagEmbedder();
  const maxSnip = Math.max(ragSnippetChars(), 3200);

  const [ragDiscoveredRaw, catalog] = await Promise.all([
    discoverCandidatesFromRag(userQuery, {
      embedder,
      skipHfReranker: true,
      requirements: structured,
      manufacturerHint: hint,
      discoveryTopK: 10,
      parametricDiscovery: true,
    }),
    fetchCatalogWithTimeout(userQuery, clientConfig),
  ]);

  const ragDiscovered = rankDiscoveredCandidates(ragDiscoveredRaw, structured);
  console.log(
    `[parametric_rag] discovery+catalog ${Date.now() - t0}ms ragCandidates=${ragDiscovered.length} catalog=${catalog.length}`
  );

  const seen = new Set();
  const candidateParts = [];

  for (const entry of ragDiscovered.slice(0, 20)) {
    const key = partKey(entry.part);
    if (!key || seen.has(key)) continue;
    if (skipParametricCandidate(entry.part, structured)) continue;
    seen.add(key);
    candidateParts.push({
      part: entry.part,
      ragHits: entry.hits,
      source: "rag_discovery",
      score: entry.parametricScore ?? scoreParametricCandidate(entry.part, structured, ""),
    });
  }

  for (const row of catalog.slice(0, 6)) {
    const part =
      extractPartCandidates(String(row.title || row.snippet || ""), { max: 1 })[0] ||
      String(row.title || "").split(/[—–-]/)[0].trim();
    const key = partKey(part);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    candidateParts.push({
      part,
      catalogRow: row,
      source: "catalog",
      score: scoreParametricCandidate(part, structured, row.snippet || ""),
    });
  }

  candidateParts.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  const verified = [];
  const partial = [];
  const rejected = [];

  for (const cand of candidateParts.slice(0, MAX_VALIDATE_PARTS)) {
    const tValidate = Date.now();
    const validated = await validatePartWithDiscovery(
      cand.part,
      userQuery,
      requirements,
      embedder,
      hint
    );
    console.log(
      `[parametric_rag] validate ${cand.part} ${Date.now() - tValidate}ms tier=${validated.check?.tier}`
    );
    const row = cand.catalogRow;
    const snippet = buildSpecRichSnippet(validated.snippet || row?.snippet || "", maxSnip);
    const check = validated.check;

    const entry = {
      title: validated.part || cand.part,
      url: sanitizeCitationUrl(
        row?.datasheet ||
          row?.url ||
          cand.ragHits?.[0]?.datasheet ||
          ""
      ),
      snippet: `${snippet}\n\n${formatValidationForSnippet(check)}`,
      sourceType: "datasheet",
      officialTechnicalPdf: true,
      parametricValidation: check,
      discoverySource: cand.source,
      parametricScore: cand.score,
    };

    if (check.tier === "verified") {
      verified.push(entry);
      break;
    } else if (check.tier === "partial") partial.push(entry);
    else if (check.tier === "rejected") rejected.push(entry);
    else partial.push(entry);
  }

  verified.sort(
    (a, b) =>
      (b.parametricValidation?.passes?.length || 0) - (a.parametricValidation?.passes?.length || 0)
  );

  let searchResults = [...verified, ...partial.filter((p) => !verified.some((v) => v.title === p.title))].slice(
    0,
    8
  );

  const validationSummary = {
    exactMatches: verified.length,
    partialMatches: partial.length,
    rejected: rejected.length,
    ragDiscoveredCandidates: ragDiscovered.length,
    catalogCandidates: catalog.length,
    validatedParts: Math.min(candidateParts.length, MAX_VALIDATE_PARTS),
    requirements,
    noExactMatch: verified.length === 0,
  };

  if (verified.length) {
    const lead = verified.find((v) => v.title && !/note/i.test(v.title)) || verified[0];
    const mpn = lead.title;
    const reqLine =
      requirements.productCategory === "discrete_mosfet"
        ? `${requirements.loadVoltageV ?? "?"} V load, ${requirements.gateDriveV ?? "?"} V gate, ` +
          `≥${requirements.minLoadCurrentMa ?? "?"} mA load current`
        : `${requirements.outputVoltageV ?? "?"} V fixed output, ≥${requirements.minOutputCurrentMa ?? "?"} mA, ` +
          `${requirements.inputVoltageV != null ? `${requirements.inputVoltageV} V input.` : ""}`;
    searchResults.unshift({
      title: "Parametric datasheet match (verified)",
      url: lead.url || "",
      snippet:
        `Recommended orderable MPN from indexed datasheet evidence: **${mpn}**. ` +
        `Parsed requirements: ${reqLine} ` +
        `Validation: ${(lead.parametricValidation?.passes || []).join("; ")}. ` +
        (requirements.productCategory === "discrete_mosfet"
          ? `Confirm Vds, logic-level gate, and continuous current in the full datasheet before final BOM lock.`
          : `Do not substitute a lower current-class sibling (e.g. 250 mA vs 500 mA) from the same family.`),
      sourceType: "datasheet",
      officialTechnicalPdf: Boolean(lead.url),
      parametricValidation: lead.parametricValidation,
    });
  } else if (searchResults.length) {
    searchResults.unshift({
      title: "Parametric search note",
      url: "",
      snippet:
        `Requirements parsed: ${JSON.stringify(requirements)}. ` +
        `No candidate reached full VERIFIED status in indexed excerpts. ` +
        `Partial matches may still be useful — mark unverified constraints as "not verified in indexed sources," not as proof the part does not exist.`,
      sourceType: "datasheet",
      officialTechnicalPdf: false,
    });
  } else {
    searchResults = [
      {
        title: "Parametric search note",
        url: "",
        snippet:
          `Requirements were parsed but no candidates could be validated from indexed datasheets within the validation budget. ` +
          `State "not verified in indexed sources" — do not claim TI has no suitable LDO.`,
        sourceType: "datasheet",
        officialTechnicalPdf: false,
      },
    ];
  }

  console.log(
    `[parametric_rag] total ${Date.now() - t0}ms verified=${verified.length} partial=${partial.length}`
  );

  return { searchResults, requirements, validationSummary };
}
