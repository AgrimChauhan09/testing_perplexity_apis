/**
 * Load all chunks of given datasheet documents from the vector stores, for the
 * whole-datasheet pass when chunks.jsonl is not on disk (deployed server: the
 * output/ folder is git-ignored and never shipped).
 *
 * Order: Chroma (per-profile collection, where documentId $in …) → OpenSearch
 * (term document_id). No result caching: every call reads the store fresh.
 */
import { createVectorStore } from "../vector/vectorStore.js";

/** Store connections only (one client per collection) — not a data cache. */
const storeByCollection = new Map();

async function chromaStore(collection) {
  if (!storeByCollection.has(collection)) {
    storeByCollection.set(
      collection,
      createVectorStore({ ...process.env, RAG_CHROMA_COLLECTION: collection }).catch((err) => {
        storeByCollection.delete(collection);
        throw err;
      })
    );
  }
  return storeByCollection.get(collection);
}

// Chroma Cloud caps a single `get` (quota "Limit value" = 300 on the current plan).
const CHROMA_PAGE = Number(process.env.RAG_CHROMA_GET_PAGE) || 300;
const MAX_ROWS_PER_DOC_SET = 6000;

async function fromChroma(documentIds, profiles) {
  const where = documentIds.length === 1 ? { documentId: documentIds[0] } : { documentId: { $in: documentIds } };
  for (const profile of profiles) {
    if (!profile?.chromaCollection) continue;
    const rows = [];
    try {
      const store = await chromaStore(profile.chromaCollection);
      if (!store.collection?.get) continue;
      for (let offset = 0; offset < MAX_ROWS_PER_DOC_SET; offset += CHROMA_PAGE) {
        const res = await store.collection.get({
          where,
          include: ["documents", "metadatas"],
          limit: CHROMA_PAGE,
          offset,
        });
        const ids = res.ids || [];
        for (let i = 0; i < ids.length; i++) {
          const md = res.metadatas?.[i] || {};
          rows.push({
            chunk_id: ids[i],
            text: res.documents?.[i] || "",
            metadata: {
              ...md,
              page: md.page != null ? Number(md.page) : null,
              pageEnd: md.pageEnd != null ? Number(md.pageEnd) : null,
            },
          });
        }
        if (ids.length < CHROMA_PAGE) break;
      }
    } catch (err) {
      console.warn(`[rag:doc-loader] chroma ${profile.chromaCollection}: ${err?.message || err}`);
    }
    // A datasheet lives in one profile collection — stop at the first that has it.
    if (rows.length) return rows;
  }
  return [];
}

async function fromOpenSearch(documentIds) {
  try {
    const { getOpenSearchClient } = await import("../opensearch/client.js");
    const { INDEX_CHUNKS } = await import("../opensearch/indices.js");
    const client = await getOpenSearchClient();
    const res = await client.search({
      index: INDEX_CHUNKS,
      body: { size: 5000, query: { terms: { document_id: documentIds } } },
    });
    return (res.body?.hits?.hits || []).map((h) => {
      const s = h._source || {};
      return {
        chunk_id: s.chunk_id || h._id,
        text: s.chunk_text || "",
        metadata: {
          documentId: s.document_id,
          productName: s.mpn || null,
          productGeneric: s.product_family || null,
          series: s.product_family || null,
          manufacturer: s.manufacturer || null,
          section: s.section_title || null,
          page: s.page_number ?? null,
          datasheetUrl: s.datasheet_url || null,
          documentParts: Array.isArray(s.mpn_list) ? s.mpn_list.join(", ") : null,
        },
      };
    });
  } catch (err) {
    console.warn(`[rag:doc-loader] opensearch: ${err?.message || err}`);
    return [];
  }
}

/**
 * Documents whose chunk TEXT contains a token (e.g. a family designation such as
 * "STM32L152xC" that is not stored as part metadata). Chroma full-text
 * `$contains`, first profile collection that has hits; ranked by mention count.
 */
export async function findDocumentIdsMentioningInStores(token = "", profiles = [], { maxDocs = 2 } = {}) {
  const needle = String(token || "").trim();
  if (needle.length < 5) return [];
  for (const profile of profiles) {
    if (!profile?.chromaCollection) continue;
    try {
      const store = await chromaStore(profile.chromaCollection);
      if (!store.collection?.get) continue;
      const res = await store.collection.get({
        whereDocument: { $contains: needle },
        include: ["metadatas"],
        limit: CHROMA_PAGE,
      });
      const counts = new Map();
      for (const md of res.metadatas || []) {
        const id = md?.documentId;
        if (id) counts.set(id, (counts.get(id) || 0) + 1);
      }
      if (counts.size) {
        return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxDocs).map(([id]) => id);
      }
    } catch (err) {
      console.warn(`[rag:doc-loader] chroma contains ${profile.chromaCollection}: ${err?.message || err}`);
    }
  }
  return [];
}

/**
 * @param {string[]} documentIds
 * @param {object[]} profiles manufacturer profiles (chromaCollection)
 * @returns {Promise<object[]>} chunk rows ({ chunk_id, text, metadata })
 */
export async function loadDocumentRowsFromStores(documentIds = [], profiles = []) {
  const wanted = [...new Set(documentIds.filter(Boolean))];
  if (!wanted.length) return [];
  let rows = await fromChroma(wanted, profiles);
  if (!rows.length) rows = await fromOpenSearch(wanted);
  return rows.filter((r) => wanted.includes(r.metadata?.documentId));
}
