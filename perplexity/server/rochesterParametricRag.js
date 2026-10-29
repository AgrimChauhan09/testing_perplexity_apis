/**
 * Parametric product discovery in datasheet RAG mode: commerce candidates + per-part spec validation.
 */
import { fetchRochesterCommerceSearchResults } from "./rochesterCatalog.js";
import {
  extractMinOutputCurrentMa,
  extractOutputVoltageHint,
  parseQueryConstraints,
} from "./rochesterCatalogFilters.js";
import { extractPartCandidates } from "./partNumbers.js";
import { buildSpecRichSnippet } from "../../rochester-product-discovery/src/rag/retrieval/specEnrichment.js";
import { planRochesterCommerceSearch } from "./rochesterCommerceIntent.js";
import { ragSnippetChars } from "./rochesterRagSynthesis.js";
import { sanitizeCitationUrl } from "./rochesterDatasheetUrl.js";

const RAG_HYBRID_URL = new URL(
  "../../rochester-product-discovery/src/rag/hybridRetrieve.js",
  import.meta.url
).href;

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
  const plan = planRochesterCommerceSearch(query, { maxResults: 8 });
  const constraints = parseQueryConstraints(query, plan);
  const inputMatch = String(query).match(
    /\b(?:from|input|vin|supply)\s*(?:of|at|:)?\s*(\d+(?:\.\d+)?)\s*v\b/i
  );
  const inputVoltageV = inputMatch ? Number(inputMatch[1]) : null;
  return {
    outputVoltageV: constraints.outputVoltageV ?? extractOutputVoltageHint(query),
    minOutputCurrentMa: extractMinOutputCurrentMa(query),
    inputVoltageV: Number.isFinite(inputVoltageV) ? inputVoltageV : null,
    requireLdo: constraints.requireLdo,
    requireSwitching: constraints.requireSwitching,
    productType: constraints.requireLdo
      ? "linear regulator / LDO"
      : constraints.requireSwitching
        ? "switching regulator"
        : "regulator",
  };
}

function parseOutputCurrentFromEvidence(text = "") {
  const blob = String(text || "");
  const ma = [...blob.matchAll(/\b(\d+(?:\.\d+)?)\s*ma\b/gi)].map((m) => Number(m[1]));
  const a = [...blob.matchAll(/\b(\d+(?:\.\d+)?)\s*a\b/gi)]
    .map((m) => Number(m[1]))
    .filter((n) => n > 0 && n < 50)
    .map((n) => n * 1000);
  const nums = [...ma, ...a].filter((n) => Number.isFinite(n) && n > 0);
  return nums.length ? Math.max(...nums) : null;
}

function parseOutputVoltageFromEvidence(text = "", targetV = null) {
  const blob = String(text || "");
  if (targetV != null) {
    const fixed = new RegExp(`\\b${String(targetV).replace(".", "\\.")}\\s*v\\b`, "i");
    if (fixed.test(blob)) return targetV;
    const tenths = String(targetV).replace(/\.0$/, "");
    if (new RegExp(`\\b${tenths}\\s*v\\b`, "i").test(blob)) return targetV;
  }
  const vpp = blob.match(/Vpp\s+Supply\s+Voltage[\s\S]{0,80}?(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)\s*v/i);
  if (vpp && targetV != null) {
    const lo = Number(vpp[1]);
    const hi = Number(vpp[2]);
    if (targetV >= lo && targetV <= hi) return targetV;
  }
  return null;
}

export function validateCandidateAgainstRequirements(part, evidenceText = "", requirements = {}) {
  const failures = [];
  const passes = [];

  if (requirements.outputVoltageV != null) {
    const v = parseOutputVoltageFromEvidence(evidenceText, requirements.outputVoltageV);
    if (v == null) failures.push(`output voltage ${requirements.outputVoltageV} V not evidenced`);
    else passes.push(`output voltage ~${v} V`);
  }

  if (requirements.minOutputCurrentMa != null) {
    const iMa = parseOutputCurrentFromEvidence(evidenceText);
    if (iMa == null) failures.push(`output current ≥${requirements.minOutputCurrentMa} mA not evidenced`);
    else if (iMa < requirements.minOutputCurrentMa) {
      failures.push(`evidence shows ~${iMa} mA (< ${requirements.minOutputCurrentMa} mA required)`);
    } else passes.push(`output current ≥${requirements.minOutputCurrentMa} mA (evidence ~${iMa} mA)`);
  }

  if (requirements.requireLdo && !/\b(ldo|linear|low.?dropout)\b/i.test(evidenceText)) {
    failures.push("linear/LDO type not evidenced in datasheet excerpt");
  }

  const match = failures.length === 0 && passes.length > 0;
  return { part, match, passes, failures };
}

/**
 * @returns {{ searchResults: object[], requirements: object, validationSummary: object }}
 */
export async function searchParametricDatasheetRag(userQuery, clientConfig) {
  const requirements = extractParametricRequirements(userQuery);
  const catalog = await fetchRochesterCommerceSearchResults({
    query: userQuery,
    maxResults: 12,
    clientConfig,
  });
  const catalogRows = catalog.slice(0, 10);
  const embedder = await createPerplexityRagEmbedder();
  const { hybridRetrieveFormatted } = await import(RAG_HYBRID_URL);
  const maxSnip = Math.max(ragSnippetChars(), 3200);

  const validated = [];
  const nearMiss = [];

  for (const row of catalogRows) {
    const part =
      extractPartCandidates(String(row.title || row.snippet || ""), { max: 1 })[0] ||
      String(row.title || "").split(/[—–-]/)[0].trim();
    if (!part) continue;

    const specQ = `${part} output voltage ${requirements.outputVoltageV ?? ""} V output current mA linear regulator recommended operating conditions`;
    const pack = await hybridRetrieveFormatted(specQ, {
      topK: 6,
      embedder,
      skipHfReranker: true,
      requestedPart: part,
    });
    const merged = pack.results.map((r) => r.text).filter(Boolean).join("\n\n");
    const snippet = buildSpecRichSnippet(merged || row.snippet || "", maxSnip);
    const check = validateCandidateAgainstRequirements(part, snippet, requirements);

    const entry = {
      title: part,
      url: sanitizeCitationUrl(row.datasheet || row.url || pack.results[0]?.datasheet || ""),
      snippet: `${snippet}\n\n[Parametric validation: ${check.match ? "MATCH" : "FAIL"} — ${[...check.passes, ...check.failures].join("; ")}]`,
      sourceType: "datasheet",
      officialTechnicalPdf: true,
      parametricValidation: check,
    };

    if (check.match) validated.push(entry);
    else nearMiss.push(entry);
  }

  const searchResults = validated.length ? validated : nearMiss.slice(0, 4);
  const validationSummary = {
    exactMatches: validated.length,
    nearMisses: nearMiss.length,
    requirements,
    noExactMatch: validated.length === 0,
  };

  if (validated.length === 0 && searchResults.length) {
    searchResults.unshift({
      title: "Parametric search note",
      url: "",
      snippet:
        `No exact match found for: ${JSON.stringify(requirements)}. ` +
        `Closest candidates below failed one or more hard requirements — do not present them as confirmed matches.`,
      sourceType: "datasheet",
      officialTechnicalPdf: false,
    });
  }

  return { searchResults, requirements, validationSummary };
}
