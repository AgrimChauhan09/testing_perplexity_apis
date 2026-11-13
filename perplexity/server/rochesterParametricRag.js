/**
 * Parametric product discovery in datasheet RAG mode:
 * discover (indexed PDFs first) → gather evidence → validate → rank.
 */
import { categoryEvidence, evidenceIsOtherCategory, identityIsOtherCategory as identityTextIsOtherCategory, identityIsInconclusive as identityTextIsInconclusive, isMeasurementOrDocToken } from "../../rochester-product-discovery/src/rag/retrieval/categoryEvidence.js";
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
  partNumberFailsMinOutputCurrent,
  resolveFixedVoltageSku,
} from "../../rochester-product-discovery/src/rag/retrieval/partRatingInference.js";

const MAX_VALIDATE_PARTS = Number(process.env.RAG_PARAMETRIC_MAX_VALIDATE || 6);

function parametricValidationConcurrency() {
  const n = Number(process.env.RAG_PARAMETRIC_VALIDATE_CONCURRENCY || 2);
  return Number.isFinite(n) ? Math.min(4, Math.max(1, Math.floor(n))) : 2;
}

/**
 * Part-like tokens that are not parts: measurements ("M400ns", "500MA"),
 * literature / document numbers ("SLVS123", "DocID022799"). Generic — the
 * previous manufacturer prefix lists (and "only STM32/MSP are MCUs") are gone;
 * device class is checked from datasheet evidence instead.
 */
export function isParametricNoisePart(part, _structured = {}) {
  const raw = String(part || "").trim();
  if (!raw || !isPartLikeToken(raw)) return true;
  return isMeasurementOrDocToken(raw);
}

/** The candidate's best datasheet hit: a table chunk of its own document first. */
function bestEvidenceHit(hits = [], part = "") {
  const key = partKey(part);
  const own = hits.filter((h) => {
    const md = h.metadata || {};
    const ids = [md.productName, md.productGeneric, ...String(md.documentParts || "").split(",")].map((x) => partKey(x || ""));
    return ids.some((k) => k && (k === key || key.startsWith(k) || k.startsWith(key)));
  });
  const pool = own.length ? own : hits;
  return pool.find((h) => h.metadata?.isTable) || pool[0] || null;
}

function resolveParametricEntryUrl(part, ragHits = [], catalogRow = null) {
  // 1) The candidate's OWN datasheet (index metadata) — generic for any vendor.
  const own = bestEvidenceHit(ragHits || [], part);
  const ownUrl = own?.datasheet || own?.metadata?.datasheetUrl;
  if (ownUrl) return sanitizeCitationUrl(ownUrl);
  // 2) Catalogue row, 3) legacy test-pack registry. Never another part's PDF.
  return sanitizeCitationUrl(catalogRow?.datasheet || lookupTestpackDatasheetUrl(part) || catalogRow?.url || "");
}

function filterParametricSearchResults(rows = []) {
  return (rows || []).filter((r) => {
    const title = String(r.title || "").trim();
    if (/parametric search note|parametric datasheet match/i.test(title)) return true;
    const mpn = sanitizeDisplayMpn(title);
    return mpn && isPartLikeToken(mpn);
  });
}

/**
 * Skip a discovery candidate whose retrieved datasheet text describes a
 * different device class than the one requested (e.g. an ADC datasheet in an
 * LDO search). Generic — replaces MPN prefix lists.
 */
function skipParametricCandidate(entry = {}, structured = {}) {
  if (!partKey(entry.part)) return true;
  const text = (entry.hits || []).map((h) => h.text || "").join("\n").slice(0, 6000);
  return evidenceIsOtherCategory(text, structured);
}
/**
 * Rochester sellable stock for each entry (live commerce API, bounded time).
 * Sets entry.liveStockUnits (number, or null when the code is not listed /
 * lookup failed) and appends the stock line to the snippet the LLM reads.
 */
async function attachLiveStock(entries = [], clientConfig = {}) {
  const { loadRochesterCommerceRecord } = await import("./rochesterCommerceRecord.js");
  await Promise.all(
    entries.map(async (entry) => {
      const part = entry.listProductMpn || entry.title;
      let record = null;
      try {
        record = await Promise.race([
          loadRochesterCommerceRecord({ partNumber: part, clientConfig }),
          new Promise((resolve) => setTimeout(() => resolve(null), CATALOG_TIMEOUT_MS)),
        ]);
      } catch {
        record = null;
      }
      const exact = record && partKey(record.partNumber) === partKey(part);
      entry.liveStockUnits = exact && Number.isFinite(record.sellableUnits) ? record.sellableUnits : null;
      const line = exact
        ? `Rochester stock (live): ${record.availability}${record.unitPriceUsd != null ? `; unit price $${record.unitPriceUsd}` : ""}`
        : "Rochester stock (live): this orderable code was not found in the Rochester catalogue";
      entry.snippet = `${entry.snippet}\n${line}`;
    })
  );
}

function entryDocumentIds(entry = {}) {
  return [
    ...new Set(
      (entry.hits || [])
        .map((h) => h?.documentId || h?.metadata?.documentId)
        .filter(Boolean)
    ),
  ];
}

async function loadCandidateIdentityText(entries = []) {
  const ids = [...new Set(entries.flatMap(entryDocumentIds))];
  if (!ids.length) return new Map();
  try {
    const { loadDocumentIdentityTextMilvus } = await import(
      "../../rochester-product-discovery/src/rag/milvus/searchMilvus.js"
    );
    return await loadDocumentIdentityTextMilvus(ids);
  } catch (err) {
    console.warn("[parametric_rag] identity text unavailable:", err?.message || err);
    return new Map();
  }
}

/** True when every candidate datasheet's own opening pages describe a different device class. */
function identityIsOtherCategory(entry = {}, identityByDoc = new Map(), structured = {}) {
  const texts = entryDocumentIds(entry)
    .map((id) => identityByDoc.get(id))
    .filter(Boolean);
  const hitsNeverNameClass = () => {
    const hitText = (entry.hits || []).map((h) => h.text || "").join(" ").slice(0, 6000);
    return hitText.trim().length > 0 && categoryEvidence(hitText, structured).own === 0;
  };
  // No identity text loaded for this document: decide from the retrieved chunks.
  if (!texts.length) return Boolean(categoryEvidence("", structured).category) && hitsNeverNameClass();
  if (texts.every((t) => identityTextIsOtherCategory(t, structured))) return true;
  // First page names no class at all (logic / interface device, or a manual
  // cover page): fall back to the retrieved chunks — reject only when they
  // never mention the requested class either.
  if (texts.every((t) => identityTextIsInconclusive(t, structured))) {
    const hitText = (entry.hits || []).map((h) => h.text || "").join(" ").slice(0, 6000);
    return categoryEvidence(hitText, structured).own === 0;
  }
  return false;
}

const CATALOG_TIMEOUT_MS =Number(process.env.RAG_PARAMETRIC_CATALOG_MS || 8000);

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

/**
 * Orderable variants to validate for a candidate: the part itself, and — for a
 * family / base token — the documented orderable that encodes the requested
 * fixed output voltage (from the datasheet's own part list). Generic; replaces
 * "TPS775 + 3.3 V → TPS77533" style rules.
 */
function expandPartVariants(part, requirements = {}, hits = []) {
  const p = String(part || "").trim();
  if (!p) return [];
  if (requirements.productCategory === "discrete_mosfet") return [p];
  const documented = [
    ...new Set(
      (hits || []).flatMap((h) =>
        String(h.metadata?.documentParts || "")
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
      )
    ),
  ];
  const variants = new Set([resolveFixedVoltageSku(p, requirements.outputVoltageV, documented)]);
  variants.add(p);
  return [...variants].filter(Boolean);
}

async function validatePartWithDiscovery(part, userQuery, requirements, embedder, hint, retrieve = null, hits = []) {
  const structuredReq = extractStructuredRequirements(userQuery);
  let best = null;
  for (const variant of expandPartVariants(part, requirements, hits)) {
    const gathered = await gatherValidatedEvidenceForPart(variant, userQuery, {
      embedder,
      requirements: structuredReq,
      manufacturerHint: hint,
      parametricDiscovery: true,
      ...(retrieve ? { retrieve } : {}),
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
  let ragQuery = String(mergedQuery || userQuery || "").trim();
  // "Now include other manufacturers, but keep the other requirements" /
  // "remove the manufacturer restriction": drop the earlier vendor-only
  // restriction from the accumulated query, keep every other constraint.
  const releaseManufacturer =
    /\b(?:include|add|allow|open (?:it )?up to|consider)\b[^.?!]{0,30}\b(?:other|all|any|more|different)\s+(?:manufacturers?|vendors?|brands?|suppliers?)\b/i.test(userQuery) ||
    /\b(?:remove|drop|lift|ignore|no)\b[^.?!]{0,30}\b(?:manufacturer|vendor|brand)\b/i.test(userQuery) ||
    /\bany\s+(?:manufacturer|vendor|brand)\b/i.test(userQuery);
  if (releaseManufacturer) {
    ragQuery = ragQuery
      .replace(/\b(?:only|just|from)\s+(?:the\s+)?[A-Z][\w.&-]*(?:\s+[A-Z][\w.&-]*){0,2}\s*(?:parts?|devices?)?\s*[.!]?/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  const convConstraints = mergeConversationConstraints(options.messages || [], userQuery);
  const requirements = extractParametricRequirements(ragQuery, convConstraints);
  // Availability is a hard filter when the user asked for it anywhere in the
  // active search ("…that are currently in stock" stays on for "Only ST").
  requirements.requireInStock =
    /\b(?:in[- ]stock|currently available|available (?:now|today|to ship)|on hand|ready to ship|ships? (?:now|today|immediately))\b/i.test(ragQuery) &&
    !/\b(?:out of stock|regardless of stock|stock doesn'?t matter)\b/i.test(userQuery);
  let structured = extractStructuredRequirements(ragQuery);
  structured = applyConversationConstraintsToStructured(structured, convConstraints);
  const hint = releaseManufacturer
    ? null
    : extractManufacturerHint(ragQuery) ||
      (requirements.manufacturerHint ? { key: requirements.manufacturerHint } : null);
  if (releaseManufacturer) {
    requirements.manufacturerHint = null;
    if (structured && typeof structured === "object") structured.manufacturer_hint = null;
  }
  // milvus_rag mode: discovery AND per-part evidence come from the Milvus v2
  // collection (seconds) instead of the v1 Chroma/BM25 corpora (minutes).
  const { effectiveRochesterRetrievalMode } = await import("./rochesterVectorlessRag.js");
  const milvusMode = effectiveRochesterRetrievalMode(options) === "milvus_rag";
  const retrieve = milvusMode ? (await import("./rochesterMilvusRag.js")).milvusRetrieveFormatted : null;
  const embedder = milvusMode ? null : await createPerplexityRagEmbedder();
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
      ...(retrieve ? { retrieve } : {}),
    }),
    fetchCatalogWithTimeout(ragQuery, clientConfig),
  ]);

  const ragDiscovered = rankDiscoveredCandidates(ragDiscoveredRaw, structured);

  // Device class from each candidate datasheet's OWN opening pages (title /
  // features / description). Query-hit chunks alone mislead: a Li-ion charger
  // datasheet says "integrated MOSFET" in every section, an ADC front end lists
  // offset / bandwidth like an op amp.
  const identityByDoc = milvusMode
    ? await loadCandidateIdentityText(ragDiscovered.slice(0, 20))
    : new Map();

  const seen = new Set();
  // One candidate per datasheet: "5962-9453402MCA" (SMD number) and
  // "LMC6484QML" printed in the same datasheet are one device, so comparing
  // them is meaningless. Ranked order means the best-scored code is kept.
  const seenDocs = new Set();
  const candidateParts = [];

  for (const entry of ragDiscovered.slice(0, 20)) {
    const key = partKey(entry.part);
    if (!key || seen.has(key)) continue;
    if (skipParametricCandidate(entry, structured)) continue;
    if (identityIsOtherCategory(entry, identityByDoc, structured)) continue;
    if (isParametricNoisePart(entry.part, structured)) continue;
    const ownHit = bestEvidenceHit(entry.hits || [], entry.part);
    const ownDoc = ownHit?.documentId || ownHit?.metadata?.documentId || "";
    if (ownDoc && seenDocs.has(ownDoc)) continue;
    if (ownDoc) seenDocs.add(ownDoc);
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
    // Catalogue rows carry the store's own category / description, so when a
    // device class was requested the row must actually state it.
    const rowText = `${row.title || ""}\n${row.snippet || ""}`;
    if (evidenceIsOtherCategory(rowText, structured)) continue;
    const rowEv = categoryEvidence(rowText, structured);
    if (rowEv.category && rowEv.own === 0) continue;
    seen.add(key);
    candidateParts.push({
      part,
      catalogRow: row,
      source: "catalog",
      score: scoreParametricCandidate(part, structured, row.snippet || ""),
    });
  }


  candidateParts.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  console.log(
    `[parametric_rag] discovery+catalog ${Date.now() - t0}ms ragCandidates=${ragDiscovered.length} catalog=${catalog.length} candidates=${candidateParts.length} top=${candidateParts.slice(0, 3).map((c) => c.part).join(",")}`
  );

  const verified = [];
  const partial = [];
  const rejected = [];
  const wantVerified =
    requirements.requireInStock || /\b(compare|options|alternatives|matches|closest|several|two|three|\d+\s+(?:parts|options|candidates))\b/i.test(userQuery)
      ? 3
      : 1;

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
          hint,
          retrieve,
          cand.ragHits || []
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
      // Page-level provenance from the candidate's own datasheet hits, so the
      // answer can cite "<MPN> datasheet — <section>, page N".
      const evidenceHit = bestEvidenceHit(cand.ragHits || [], validated.part || cand.part);
      const entry = {
        title: sanitizeDisplayMpn(validated.part || cand.part) || validated.part || cand.part,
        listProductMpn: sanitizeDisplayMpn(validated.part || cand.part) || validated.part || cand.part,
        documentParts: evidenceHit?.metadata?.documentParts || null,
        documentId: evidenceHit?.documentId || evidenceHit?.metadata?.documentId || null,
        pdfPage: Number.isFinite(Number(evidenceHit?.page)) && evidenceHit?.page ? Number(evidenceHit.page) : null,
        pdfSection: evidenceHit?.section || evidenceHit?.metadata?.section || null,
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
    // Stop once enough candidates are verified: one for a plain "find me X",
    // several when the user wants options compared or a stock filter may still
    // remove some of them.
    if (verified.length >= wantVerified) break;
  }

  // Live stock for verified candidates (Rochester sellable units). With an
  // "in stock" requirement, out-of-stock parts are not presented as matches.
  // Partial candidates are presented too, so they need real stock as well —
  // otherwise the model fills the gap ("is in stock") with no evidence.
  if (requirements.requireInStock && partial.length) {
    await attachLiveStock(partial.slice(0, 6), clientConfig);
  }
  if (verified.length) {
    await attachLiveStock(verified, clientConfig);
    if (requirements.requireInStock) {
      for (let i = verified.length - 1; i >= 0; i--) {
        const units = verified[i].liveStockUnits;
        if (units === 0) {
          const [out] = verified.splice(i, 1);
          out.parametricValidation = {
            ...out.parametricValidation,
            tier: "rejected",
            failures: [...(out.parametricValidation?.failures || []), "out of stock at Rochester (0 sellable units)"],
          };
          rejected.push(out);
        } else if (units == null) {
          const [unk] = verified.splice(i, 1);
          unk.parametricValidation = {
            ...unk.parametricValidation,
            tier: "partial",
            unknowns: [...(unk.parametricValidation?.unknowns || []), "Rochester stock not confirmed for this orderable code"],
          };
          partial.push(unk);
        }
      }
    }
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
    // Only the requirements the user actually gave (no "? V fixed output" for
    // an op-amp search, no LDO-specific advice for an MCU).
    const reqLine = Object.entries(requirements)
      .filter(([, v]) => v != null && v !== false && v !== "")
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    searchResults.unshift({
      title: "Parametric datasheet match (verified)",
      url: lead.url || "",
      snippet:
        `Recommended orderable MPN from indexed datasheet evidence: **${mpn}**. ` +
        `Parsed requirements: ${reqLine}. ` +
        `Validation: ${(lead.parametricValidation?.passes || []).join("; ")}. ` +
        `Verified candidates in rank order: ${verified.map((v) => v.title).join(", ")}.`,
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
