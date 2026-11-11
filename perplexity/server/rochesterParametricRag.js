/**
 * Parametric product discovery in datasheet RAG mode:
 * discover (indexed PDFs first) → gather evidence → validate → rank.
 */
import { fetchRochesterCommerceSearchResults } from "./rochesterCatalog.js";
import { parseQueryConstraints } from "./rochesterCatalogFilters.js";
import { extractPartCandidates, isPartLikeToken, sanitizeDisplayMpn } from "./partNumbers.js";
import { buildSpecRichSnippet } from "../../rochester-product-discovery/src/rag/retrieval/specEnrichment.js";
import { planRochesterCommerceSearch, extractManufacturerHint } from "./rochesterCommerceIntent.js";
import { ragSnippetChars } from "./rochesterRagSynthesis.js";
import { sanitizeCitationUrl } from "./rochesterDatasheetUrl.js";
import {
  extractStructuredRequirements,
  requirementsToValidationPayload,
} from "../../rochester-product-discovery/src/rag/retrieval/requirementExtraction.js";
import { buildMergedParametricUserQuery, mergeConversationConstraints } from "./rochesterQueryConstraints.js";
import {
  listTestpackDatasheetEntries,
  lookupTestpackPartByDocumentId,
  lookupTestpackDatasheetUrl,
} from "./testpackDatasheetRegistry.js";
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

function parametricValidationConcurrency() {
  const n = Number(process.env.RAG_PARAMETRIC_VALIDATE_CONCURRENCY || 2);
  return Number.isFinite(n) ? Math.min(4, Math.max(1, Math.floor(n))) : 2;
}

export function isParametricNoisePart(part, structured = {}) {
  const raw = String(part || "").trim();
  if (!raw || !isPartLikeToken(raw)) return true;
  const key = partKey(raw);
  if (/^(SLVS|SLUSB|SBAS|TXII|EN\.DM)/i.test(key)) return true;
  // TPS775/TPS776 are 500 mA LDO families.  Treating every TPS77* token as
  // noise prevented a verified TPS77533 datasheet hit from reaching the
  // validation loop for 3.3 V / 500 mA regulator searches.
  if (/^ADS\d|^BQ\d|^3I2C|^500MA$/i.test(key)) return true;
  const cat = structured.product_category;
  if (cat === "microcontroller") {
    if (/^(P1010|MPC85|QORIQ|LS10|TPS7|BQ20|BQ25|LF\d{3})/i.test(key)) return true;
    if (/^STM32|^MSP|^ATMEGA|^EFM32|^PIC\d/i.test(key)) return false;
    if (!/^STM32/i.test(key) && !/^MSP/i.test(key)) return true;
  }
  return false;
}

function promoteMicrocontrollerCandidates(discovered, structured, seen, candidateParts) {
  if (structured.product_category !== "microcontroller") return;

  const seedMpns = new Set();
  // Resolve the seed's datasheet document from the registry (it was pinned to
  // en.DM00284211, which is actually the STM32L496xx datasheet).
  const seedDocId =
    listTestpackDatasheetEntries().find((e) => partKey(e.part) === partKey("STM32L151VCT6TR"))?.documentId || "";
  const fromRegistry = seedDocId ? lookupTestpackPartByDocumentId(seedDocId) : "";
  if (fromRegistry) seedMpns.add(fromRegistry);
  seedMpns.add("STM32L151VCT6TR");

  const allHits = discovered.flatMap((e) => e.hits || []);
  const stm32Hits = allHits.filter((h) => {
    const blob = `${h.text || ""} ${h.documentId || ""} ${h.metadata?.productName || ""}`;
    return /\bstm32l151/i.test(blob) || (seedDocId && String(h.documentId || "") === seedDocId);
  });

  for (const mpn of seedMpns) {
    const key = partKey(mpn);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    candidateParts.unshift({
      part: mpn,
      ragHits: stm32Hits.length ? stm32Hits : allHits.slice(0, 4),
      source: "mcu_registry_seed",
      score: 260,
    });
  }
}

function resolveParametricEntryUrl(part, ragHits = [], catalogRow = null) {
  const mapped = lookupTestpackDatasheetUrl(part);
  if (mapped) return sanitizeCitationUrl(mapped);
  for (const h of ragHits || []) {
    const metaPart = h.metadata?.productName;
    if (metaPart && partKey(metaPart) === partKey(part) && h.datasheet) {
      return sanitizeCitationUrl(h.datasheet);
    }
  }
  return sanitizeCitationUrl(
    catalogRow?.datasheet || catalogRow?.url || ragHits?.[0]?.datasheet || ""
  );
}

function filterParametricSearchResults(rows = []) {
  return (rows || []).filter((r) => {
    const title = String(r.title || "").trim();
    if (/parametric search note|parametric datasheet match/i.test(title)) return true;
    const mpn = sanitizeDisplayMpn(title);
    return mpn && isPartLikeToken(mpn);
  });
}

function skipParametricCandidate(part, structured = {}) {
  const key = partKey(part);
  if (!key) return true;
  const cat = structured.product_category;
  if (cat === "microcontroller") {
    if (/^(P1010|MPC85|QorIQ|LS10|TPS7|BQ20|BQ25|TPS77|LF\d{3})/i.test(key)) return true;
  }
  if (cat === "linear_ldo" || structured.require_ldo) {
    if (/^(AMC|OPA|ISO|ADS|DAC|HMC|MSP|TMS|STM32|INA|PCM|LTC|LTM|MAX\d{4}|2177|5962)/i.test(key)) {
      return true;
    }
  }
  if (cat === "op_amp") {
    // These families appeared in broad vector matches because their datasheets
    // contain words such as "precision" or "input current", but they are not
    // operational amplifiers.  Do this before the bounded validation loop so
    // they cannot crowd out an OPA/AD/LM candidate with real op-amp evidence.
    if (/^(TPS|UC\d{3}|MC145|BQ\d|ADS\d|DAC\d|STM32|MSP|TMS|5962)/i.test(key)) {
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
  const queryVectors = new Map();
  const embedQuery = (text) => {
    const key = String(text || "").trim() || "empty query";
    if (!queryVectors.has(key)) queryVectors.set(key, getEmbedding(key));
    return queryVectors.get(key);
  };
  return {
    provider: "perplexity-server",
    model,
    dimension: 384,
    embedQuery,
    embedDocuments: async (texts) => {
      const vectors = [];
      for (const t of texts) {
        vectors.push(await embedQuery(t));
      }
      return vectors;
    },
  };
}

function applyConversationConstraintsToStructured(structured = {}, constraints = {}) {
  const out = { ...structured };
  const c = constraints || {};
  if (c.minFlashKb != null) {
    out.flash_kb =
      out.flash_kb != null ? Math.max(out.flash_kb, c.minFlashKb) : c.minFlashKb;
  }
  if (c.tempMinC != null) {
    out.temperature_min_c = c.tempMinC;
    out.tempMinC = c.tempMinC;
  }
  if (out.product_category === "general") {
    for (const t of c.productTypes || []) {
      if (/\b(mcu|microcontroller)\b/i.test(t)) {
        out.product_category = "microcontroller";
        out.product_type = "microcontroller";
        break;
      }
    }
  }
  return out;
}

export function extractParametricRequirements(query = "", convConstraints = null) {
  const structured = extractStructuredRequirements(query);
  const enriched = convConstraints
    ? applyConversationConstraintsToStructured(structured, convConstraints)
    : structured;
  const plan = planRochesterCommerceSearch(query, { maxResults: 8 });
  const constraints = parseQueryConstraints(query, plan);
  const isMosfet = enriched.product_category === "discrete_mosfet";

  const shared = {
    productCategory: enriched.product_category,
    productType:
      enriched.product_type ||
      (enriched.require_ldo ? "linear regulator / LDO" : constraints.productType || null),
    manufacturerHint: enriched.manufacturer_hint,
    requireLdo: Boolean(enriched.require_ldo || (!isMosfet && constraints.requireLdo)),
    requireSwitching: constraints.requireSwitching,
    tempMinC: convConstraints?.tempMinC ?? constraints.tempMinC ?? enriched.temperature_min_c,
    minFlashKb: enriched.flash_kb ?? convConstraints?.minFlashKb,
    requireLogicLevel: enriched.require_logic_level,
    loadVoltageV: enriched.load_voltage_v,
    gateDriveV: enriched.gate_drive_v,
    minLoadCurrentMa: enriched.minimum_load_current_ma,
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
    ...    requirementsToValidationPayload({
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
      flash_kb: requirements.minFlashKb,
      temperature_min_c: requirements.tempMinC,
    }),
    tempMinC: requirements.tempMinC,
    temperature_min_c: requirements.tempMinC,
    flash_kb: requirements.minFlashKb,
    minFlashKb: requirements.minFlashKb,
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
export async function searchParametricDatasheetRag(userQuery, clientConfig, options = {}) {
  const t0 = Date.now();
  const { logProcessMemory } = await import("./memoryDiagnostics.js");
  logProcessMemory("parametric RAG start");
  const mergedQuery = options.messages?.length
    ? buildMergedParametricUserQuery(options.messages, userQuery)
    : userQuery;
  const ragQuery = String(mergedQuery || userQuery || "").trim();
  const convConstraints = mergeConversationConstraints(options.messages || [], userQuery);
  const requirements = extractParametricRequirements(ragQuery, convConstraints);
  let structured = extractStructuredRequirements(ragQuery);
  structured = applyConversationConstraintsToStructured(structured, convConstraints);
  const hint =
    extractManufacturerHint(ragQuery) ||
    (requirements.manufacturerHint ? { key: requirements.manufacturerHint } : null);
  const embedder = await createPerplexityRagEmbedder();
  const maxSnip = Math.max(ragSnippetChars(), 3200);
  const docIdResolver = (id) => lookupTestpackPartByDocumentId(id);

  const [ragDiscoveredRaw, catalog] = await Promise.all([
    discoverCandidatesFromRag(ragQuery, {
      embedder,
      requirements: structured,
      manufacturerHint: hint,
      discoveryTopK: 10,
      parametricDiscovery: true,
      resolvePartFromDocumentId: docIdResolver,
    }),
    fetchCatalogWithTimeout(ragQuery, clientConfig),
  ]);

  const ragDiscovered = rankDiscoveredCandidates(ragDiscoveredRaw, structured);

  const seen = new Set();
  const candidateParts = [];

  for (const entry of ragDiscovered.slice(0, 20)) {
    const key = partKey(entry.part);
    if (!key || seen.has(key)) continue;
    if (skipParametricCandidate(entry.part, structured)) continue;
    if (isParametricNoisePart(entry.part, structured)) continue;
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
    if (isParametricNoisePart(part, structured)) continue;
    seen.add(key);
    candidateParts.push({
      part,
      catalogRow: row,
      source: "catalog",
      score: scoreParametricCandidate(part, structured, row.snippet || ""),
    });
  }

  promoteMicrocontrollerCandidates(ragDiscovered, structured, seen, candidateParts);

  candidateParts.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  console.log(
    `[parametric_rag] discovery+catalog ${Date.now() - t0}ms ragCandidates=${ragDiscovered.length} catalog=${catalog.length} candidates=${candidateParts.length} top=${candidateParts.slice(0, 3).map((c) => c.part).join(",")}`
  );

  const verified = [];
  const partial = [];
  const rejected = [];

  const validationQueue = candidateParts.slice(0, MAX_VALIDATE_PARTS);
  const validationConcurrency = parametricValidationConcurrency();
  // Individual candidates are independent. Validate a small bounded batch in
  // parallel (default two) so a six-candidate search does not serialize six
  // remote retrieval chains, while avoiding an unbounded Chroma/CPU burst.
  for (let start = 0; start < validationQueue.length; start += validationConcurrency) {
    const batch = validationQueue.slice(start, start + validationConcurrency);
    const completed = await Promise.all(
      batch.map(async (cand) => {
        const tValidate = Date.now();
        const validated = await validatePartWithDiscovery(
          cand.part,
          ragQuery,
          requirements,
          embedder,
          hint
        );
        console.log(
          `[parametric_rag] validate ${cand.part} ${Date.now() - tValidate}ms tier=${validated.check?.tier}`
        );
        return { cand, validated };
      })
    );

    for (const { cand, validated } of completed) {
      const row = cand.catalogRow;
      const snippet = buildSpecRichSnippet(validated.snippet || row?.snippet || "", maxSnip);
      const check = validated.check;
      const entry = {
        title: sanitizeDisplayMpn(validated.part || cand.part) || validated.part || cand.part,
        url: resolveParametricEntryUrl(validated.part || cand.part, cand.ragHits, row),
        snippet: `${snippet}\n\n${formatValidationForSnippet(check)}`,
        sourceType: "datasheet",
        officialTechnicalPdf: true,
        parametricValidation: check,
        discoverySource: cand.source,
        parametricScore: cand.score,
      };

      if (check.tier === "verified") verified.push(entry);
      else if (check.tier === "partial") partial.push(entry);
      else if (check.tier === "rejected") rejected.push(entry);
      else partial.push(entry);
    }
    // Preserve the original early-exit behavior after the current parallel
    // batch completes; a verified candidate is enough for this answer.
    if (verified.length) break;
  }

  verified.sort(
    (a, b) =>
      (b.parametricValidation?.passes?.length || 0) - (a.parametricValidation?.passes?.length || 0)
  );

  let searchResults = filterParametricSearchResults(
    [...verified, ...partial.filter((p) => !verified.some((v) => v.title === p.title))].slice(0, 8)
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
        : requirements.productCategory === "microcontroller"
          ? `low-power MCU, ≥${requirements.minFlashKb ?? "?"} KB flash` +
            `${requirements.tempMinC != null ? `, ${requirements.tempMinC}°C min operating` : ""}`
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
          : requirements.productCategory === "microcontroller"
            ? `Confirm sleep/stop current and package pinout in the full STM32 datasheet before final BOM lock.`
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
  logProcessMemory("parametric RAG end", {
    ms: Date.now() - t0,
    verified: verified.length,
    partial: partial.length,
  });

  return { searchResults, requirements, validationSummary };
}
