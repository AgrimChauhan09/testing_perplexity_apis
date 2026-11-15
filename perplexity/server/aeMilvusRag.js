/**
 * Advanced Energy datasheet RAG on Milvus (separate Zilliz cluster + collection
 * `ae_datasheet_chunks_v2`, filled by rochester-product-discovery `npm run ae:*`).
 *
 * Mode per request: payload.ae_retrieval_mode / retrieval_mode
 * ("milvus_rag" | "web"), else env AE_RETRIEVAL_MODE, default "milvus_rag".
 * "milvus_rag" = datasheet chunks from Milvus FIRST, then the usual
 * advancedenergy.com web search results; "web" = web search only (old path).
 */
import fs from "node:fs";

import { extractPartCandidates } from "./partNumbers.js";

const RAG_MILVUS_URL = new URL("../../rochester-product-discovery/src/rag/milvus/searchMilvus.js", import.meta.url).href;

let modPromise = null;
function milvusModule() {
  if (!modPromise) modPromise = import(RAG_MILVUS_URL);
  return modPromise;
}

export const AE_RETRIEVAL_MODES = ["milvus_rag", "web"];

export function resolveAeRetrievalMode(requestPayload = {}, env = process.env) {
  const raw = String(
    requestPayload.ae_retrieval_mode ?? requestPayload.retrieval_mode ?? requestPayload.rochester_retrieval_mode ?? env.AE_RETRIEVAL_MODE ?? "milvus_rag"
  )
    .trim()
    .toLowerCase();
  if (["web", "off", "none", "perplexity", "search"].includes(raw)) return "web";
  return "milvus_rag";
}

/**
 * AE model names are often typed with a space ("LCM 300", "NCF 425"); the
 * datasheets print them joined. Join letter-prefix + number pairs so BM25 and
 * the MPN filter see the real token.
 */
export function normalizeAeQuery(query = "") {
  const original = String(query).replace(/\s+/g, " ").trim();
  const joined = joinAeModelNames(original);
  if (joined === original) return original;
  // Keep the user's wording (datasheets print "Trek 610E" spaced too) and add
  // the joined model tokens so BM25 / the MPN filter can match either form.
  const have = new Set(original.toUpperCase().split(/\s+/));
  const extra = joined
    .split(/\s+/)
    .map((t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""))
    .filter((t) => /[A-Z]{2,}\d/.test(t) && !have.has(t.toUpperCase()));
  return extra.length ? `${original} ${[...new Set(extra)].join(" ")}` : original;
}

function joinAeModelNames(query = "") {
  return String(query)
    // Not when the number continues ("Trek 20/20C-HS", "IGA 6/23", "5.2").
    .replace(/\b([A-Za-z]{2,6})[\s-]+(\d{2,5}[A-Za-z]{0,3})\b(?![/.\d-])/g, (m, a, b) => {
      // Keep ordinary words + numbers ("over 300", "class 2") untouched.
      if (/^(over|under|than|class|type|ip|iec|en|ul|mil|std|vita|at|to|of|for|and|with|up|from|watt|watts|volt|volts|series|model|page)$/i.test(a)) return m;
      return `${a.toUpperCase()}${b.toUpperCase()}`;
    })
    .replace(/\s+/g, " ")
    .trim();
}

// Series names of the ingested AE datasheets (crawler mapping) → exact match
// against the query's words: "TREK 20/20C-HS" → "Trek 20/20C-HS".
const AE_MAPPING_PATH = new URL("../datasheets_AE/ae_datasheet_mapping.json", import.meta.url);
const BRANDS = /^(trek|ultravolt|impac|mikron|luxtron|thyro)\s+/i;
const keyOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
let seriesIndex = null;
function aeSeriesIndex() {
  if (seriesIndex) return seriesIndex;
  seriesIndex = new Map();
  try {
    const rows = JSON.parse(fs.readFileSync(AE_MAPPING_PATH, "utf8")).mapping || [];
    for (const r of rows) {
      const name = String(r.series || r.productName || "").trim();
      if (!name) continue;
      // Short or digit-less keys ("a", "hva", "omni") would match ordinary words.
      const add = (k) => {
        if (k.length >= 4 && /\d/.test(k) && !seriesIndex.has(k)) seriesIndex.set(k, name);
      };
      add(keyOf(name));
      add(keyOf(name.replace(BRANDS, ""))); // "610E" for "Trek 610E"
      add(keyOf(name.replace(/\s+series\b.*$/i, ""))); // "Impac IGA 6/23"
      add(keyOf(name.replace(BRANDS, "").replace(/\s+series\b.*$/i, ""))); // "IGA 6/23"
    }
  } catch (err) {
    console.warn("[AE RAG] series index unavailable:", err?.message || err);
  }
  return seriesIndex;
}

/** Catalogue series named in the query (1-4 consecutive words joined), longest match. */
export function aeCatalogSeries(query = "") {
  const index = aeSeriesIndex();
  if (!index.size) return "";
  const words = String(query).split(/\s+/).map(keyOf).filter(Boolean);
  let best = "";
  let bestLen = 0;
  for (let i = 0; i < words.length; i++) {
    let joined = "";
    for (let n = 0; n < 4 && i + n < words.length; n++) {
      joined += words[i + n];
      const hit = index.get(joined);
      if (hit && joined.length > bestLen) {
        best = hit;
        bestLen = joined.length;
      }
    }
  }
  return best;
}

/** A series name from the query ("LCM300", "MINT1275", "NCF425"), if any. */
export function aeRequestedSeries(query = "") {
  const fromCatalog = aeCatalogSeries(query);
  if (fromCatalog) return fromCatalog;
  const q = normalizeAeQuery(query);
  // Standards / ratings look like model names ("IP67", "EN55032", "UL60950").
  const notSeries = /^(IP|IEC|EN|UL|CSA|MIL|VITA|ISO|CISPR|FCC|CE|RS|USB|PMBUS|DC|AC|AWG|TUV|CB|SEMI|STD|DO|RTCA|IPC|ROHS|REACH|ANSI|ETSI|NEMA)[-\s]?(STD)?[-\s]?\d/i;
  for (const m of q.matchAll(/\b([A-Z]{2,6}\d{2,5}[A-Z]{0,3})\b/g)) {
    if (!notSeries.test(m[1])) return m[1];
  }
  const cand = extractPartCandidates(q, { max: 3 }).find((c) => !notSeries.test(String(c).toUpperCase()));
  return cand || "";
}

function pageLabel(r) {
  const p = Number(r.page);
  const e = Number(r.page_end);
  if (!Number.isFinite(p) || p <= 0) return "";
  return Number.isFinite(e) && e > p ? `pp. ${p}-${e}` : `p. ${p}`;
}

/** Milvus row → search-result row (formatSearchResultsBlock / citations shape). */
export function aeMilvusRowToSearchResult(r) {
  const series = r.product_generic || r.product_name || "Advanced Energy";
  const where = [r.section_path || r.section, pageLabel(r)].filter(Boolean).join(", ");
  return {
    title: `${series} datasheet${where ? ` — ${where}` : ""}`,
    url: r.datasheet_url || "",
    snippet: String(r.text || "").trim(),
    sourceType: "datasheet",
    officialTechnicalPdf: true,
    aeMilvus: true,
    retrievalBackend: "milvus",
    documentId: r.document_id || null,
    chunkId: r.chunk_id || null,
    page: r.page ?? null,
    series,
    isTable: Boolean(r.is_table),
    score: typeof r.distance === "number" ? r.distance : null,
  };
}

/**
 * Top datasheet chunks for an AE question. Never throws — a Milvus outage
 * falls back to the web-search evidence path.
 */
export async function searchAeDatasheetsMilvus(query, { topK = Number(process.env.AE_MILVUS_TOP_K || 6), timeoutMs = 25_000 } = {}) {
  const q = normalizeAeQuery(query);
  if (!q) return { rows: [], ms: 0, error: null };
  const t0 = Date.now();
  try {
    const { searchDatasheetChunks } = await milvusModule();
    const series = aeRequestedSeries(q);
    const work = searchDatasheetChunks({ query: q, mpn: series || null, topK: Math.min(Math.max(1, topK), 12), target: "ae" });
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`AE Milvus timeout after ${timeoutMs} ms`)), timeoutMs));
    const { results, mpnKey, mpnFiltered } = await Promise.race([work, timeout]);
    const rows = results.map(aeMilvusRowToSearchResult).filter((r) => r.snippet);
    console.info(
      "[AE RAG] milvus retrieve",
      JSON.stringify({ query: q.slice(0, 160), series: mpnKey, mpnFiltered, hits: rows.length, ms: Date.now() - t0 })
    );
    return { rows, ms: Date.now() - t0, series: mpnKey, mpnFiltered, error: null };
  } catch (err) {
    console.warn("[AE RAG] milvus retrieve failed:", err?.message || err);
    return { rows: [], ms: Date.now() - t0, error: err?.message || String(err) };
  }
}
