/**
 * Rochester datasheet retrieval from the Milvus / Zilliz v2 collection
 * (ROCHESTER_RETRIEVAL_MODE=milvus_rag, or the widget's "RAG Milvus" picker).
 *
 * Returns the SAME pack shape as the Chroma path
 * ({ query, requestedPart, results: hits[] }) so everything downstream —
 * ragHitsToSearchResults, the validator, MPN relationship / PIN LOOKUP notes,
 * datasheet links — works unchanged.
 */
import { extractPartCandidates, normalizePartKey } from "../shared/partNumbers.js";

const RAG_MILVUS_URL = new URL("../../pipeline/src/rag/milvus/searchMilvus.js", import.meta.url).href;

let modPromise = null;
function milvusModule() {
  if (!modPromise) modPromise = import(RAG_MILVUS_URL);
  return modPromise;
}

/** Milvus row → hit object (same fields the Chroma vector path produces). */
export function milvusRowToHit(r) {
  const leafSection = String(r.section || r.section_path || "").trim();
  return {
    chunkId: r.chunk_id,
    text: r.text || "",
    similarity: typeof r.distance === "number" ? r.distance : null,
    distance: null,
    product: r.product_name || r.product_generic || null,
    series: r.product_generic || null,
    section: leafSection || null,
    page: r.page ?? null,
    datasheet: r.datasheet_url || null,
    documentId: r.document_id || null,
    metadata: {
      documentId: r.document_id || null,
      productName: r.product_name || null,
      productGeneric: r.product_generic || null,
      series: r.product_generic || null,
      manufacturer: r.manufacturer || null,
      manufacturerKey: r.manufacturer_key || null,
      section: leafSection || null,
      sectionPath: r.section_path || null,
      page: r.page ?? null,
      pageEnd: r.page_end ?? null,
      chunkIndex: r.chunk_index ?? null,
      isTable: Boolean(r.is_table),
      contentType: r.content_type || null,
      pipelineVersion: r.pipeline_version || null,
      datasheetUrl: r.datasheet_url || null,
      documentParts: r.document_parts || null,
      retrievalBackend: "milvus",
    },
  };
}

/**
 * The exact orderable part is not in any chunk's MPN list (CA3130T: the index maps
 * the datasheet to CA3130 / CA3130E / CA3130AT), so the unfiltered fallback returned
 * other products' chunks and the answer said "not found". Scope through the part's
 * catalogue record instead: its Milvus documents, then its generic part, then the
 * catalogue datasheet PDF. Documents of a different part are never used.
 */
async function catalogueScopedChunks(query, part, topK) {
  const { getPartProfile } = await import("./rochesterPartSource.js");
  const profile = await getPartProfile(part);
  const key = normalizePartKey(part);
  if (!profile || ![profile.mpn, profile.sku].some((v) => v && normalizePartKey(v) === key)) return null;
  const { searchDatasheetChunks } = await milvusModule();
  const k = Math.min(Math.max(1, topK), 20);
  if (profile.documentIds?.length) {
    const out = await searchDatasheetChunks({ query, documentIds: profile.documentIds, mpn: null, topK: k });
    if (out.mpnFiltered) return { results: out.results, scopedBy: "catalogue_documents" };
  }
  const generic = String(profile.generic || "").trim();
  if (generic && normalizePartKey(generic) !== key && normalizePartKey(generic).length >= 4) {
    const out = await searchDatasheetChunks({ query, mpn: generic, topK: k });
    if (out.mpnFiltered) return { results: out.results, scopedBy: `generic:${generic}` };
  }
  let filename = "";
  try {
    filename = decodeURIComponent(new URL(profile.datasheetUrl).pathname.split("/").at(-1));
  } catch {
    /* no catalogue datasheet */
  }
  if (/\.pdf$/i.test(filename)) {
    const out = await searchDatasheetChunks({ query, pdf: { filename, url: "" }, topK: k });
    if (out.results.length) return { results: out.results, scopedBy: "catalogue_pdf" };
  }
  return null;
}

export async function searchDatasheetRagMilvus(query, topK = 5, options = {}) {
  const q = String(query || "").trim();
  if (!q) throw new Error("query is required");
  const requestedPart =
    String(options.requestedPart || "").trim() || extractPartCandidates(q, { max: 1 })[0] || "";
  const { searchDatasheetChunks } = await milvusModule();
  const t0 = Date.now();
  let { results, mpnKey, mpnFiltered } = await searchDatasheetChunks({
    query: q,
    mpn: requestedPart || undefined,
    topK: Math.min(Math.max(1, topK), 20),
  });
  let scopedBy = "";
  if (requestedPart && !mpnFiltered) {
    const scoped = await catalogueScopedChunks(q, requestedPart, topK).catch(() => null);
    if (scoped) {
      scopedBy = scoped.scopedBy;
      // The catalogue record links the part to this datasheet: record it as a documented
      // member so the answer is not replaced by a "did you mean CA3130AMZ" near-miss.
      results = scoped.results.map((r) => {
        const parts = [r.document_parts].flat().join(",").split(",").map((s) => s.trim()).filter(Boolean);
        return { ...r, document_parts: [...new Set([...parts, requestedPart])].join(", ") };
      });
    }
  }
  console.info(
    "[Rochester RAG] milvus retrieve",
    JSON.stringify({ query: q.slice(0, 160), topK, mpn: mpnKey, mpnFiltered, scopedBy, hits: results.length, ms: Date.now() - t0 })
  );
  return {
    query: q,
    topK: results.length,
    route: "milvus_rag",
    intent: "datasheet",
    productionIntent: null,
    requestedPart: requestedPart || null,
    comparisonParts: null,
    extractedRequirements: null,
    numericClock: null,
    ragProfiles: ["milvus"],
    retrievalBackend: "milvus",
    results: results.map(milvusRowToHit),
  };
}

export async function searchSelectedRochesterPdfs(query, documents, topK) {
  const { searchDatasheetChunks } = await milvusModule();
  const packs = await Promise.all(documents.map((pdf) => searchDatasheetChunks({
    query,
    pdf,
    topK: Math.min(12, Math.max(1, Number(topK) || 5)),
  })));
  return {
    // Interleave evidence so each selected document appears early in the prompt.
    results: Array.from({ length: Math.max(0, ...packs.map(({ results }) => results.length)) }, (_, i) =>
      packs.flatMap(({ results }) => results[i] ? [milvusRowToHit(results[i])] : [])).flat(),
    missing: documents.filter((_, i) => !packs[i].results.length).map((pdf) => pdf.filename),
  };
}

export async function searchRochesterSpecTables(query, part, topK) {
  const { searchDatasheetChunks } = await milvusModule();
  const { results } = await searchDatasheetChunks({
    query,
    mpn: part,
    specTableOnly: true,
    topK: Math.min(16, Math.max(8, Number(topK) || 8)),
  });
  return results.map(milvusRowToHit);
}

/**
 * Drop-in for the v1 `multiManufacturerRetrieveFormatted(query, options)` used
 * by parametric discovery / per-part evidence gathering: same `{ results }`
 * pack, served from Milvus (hybrid dense + BM25, MPN filter on requestedPart).
 */
export async function milvusRetrieveFormatted(query, options = {}) {
  const { searchDatasheetChunks } = await milvusModule();
  const { results } = await searchDatasheetChunks({
    query: String(query || ""),
    mpn: options.requestedPart || undefined,
    topK: Math.min(Math.max(1, Number(options.topK) || 8), 20),
    // Parametric discovery / validation issue many retrievals per turn and
    // validate on extracted values — no cross-encoder pass for each of them.
    rerank: false,
  });
  return { query, results: results.map(milvusRowToHit), route: "milvus_rag" };
}

/** Whole-datasheet pass hooks backed by Milvus (instead of Chroma). */
export async function milvusDocumentStoreHooks() {
  const { loadDocumentRowsMilvus, findDocumentIdsByMpnMilvus } = await milvusModule();
  return {
    loadRows: (ids) => loadDocumentRowsMilvus(ids),
    findDocumentsMentioning: (token) => findDocumentIdsByMpnMilvus(token),
  };
}
