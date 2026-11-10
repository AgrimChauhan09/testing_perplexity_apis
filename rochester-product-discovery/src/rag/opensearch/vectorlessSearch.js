/**
 * Vectorless retrieval — BM25 + exact MPN + structured filters (OpenSearch only).
 */
import { extractPartCandidates } from "../partNumbers.js";
import { expandQueryForSpecs } from "../retrieval/specEnrichment.js";
import { INDEX_CHUNKS, INDEX_PRODUCTS } from "./indices.js";
import { getOpenSearchClient } from "./client.js";

const SECTION_BOOST = new Map([
  ["Electrical Characteristics", 1.25],
  ["Recommended Operating Conditions", 1.2],
  ["Absolute Maximum Ratings", 1.15],
  ["Ordering Information", 1.1],
  ["Pin Configuration", 1.05],
  ["Package Information", 1.05],
  ["Thermal Characteristics", 1.05],
  ["Features", 1.02],
  ["Description", 1.0],
]);

function normalizeMpnKey(mpn = "") {
  return String(mpn || "")
    .trim()
    .toLowerCase()
    .replace(/[^\w\-+/_.]/g, "");
}

function hitFromOpenSearchChunk(hit, rank) {
  const src = hit._source || {};
  return {
    chunkId: src.chunk_id || hit._id,
    text: src.chunk_text || "",
    product: src.mpn || src.mpn_list?.[0] || null,
    series: src.product_family || null,
    section: src.section_title || null,
    page: src.page_number ?? null,
    datasheet: src.datasheet_url || null,
    documentId: src.document_id || null,
    similarity: hit._score ?? null,
    bm25Score: hit._score ?? null,
    bm25Rank: rank,
    metadata: {
      productName: src.mpn,
      manufacturer: src.manufacturer,
      manufacturerKey: src.manufacturer_key,
      section: src.section_title,
      page: src.page_number,
      documentId: src.document_id,
      fileName: src.filename,
      datasheetUrl: src.datasheet_url,
      ragProfile: src.rag_profile,
      scopeParts: src.mpn_list?.join(", ") || null,
    },
    ragProfile: src.rag_profile || null,
    id: src.chunk_id || hit._id,
  };
}

export async function exactMpnChunkSearch(mpn, options = {}) {
  const client = await getOpenSearchClient();
  const key = normalizeMpnKey(mpn);
  if (!key) return [];

  const must = [
    {
      bool: {
        should: [
          { term: { mpn: key } },
          { term: { mpn_list: key } },
          { term: { chunk_id: { value: key, boost: 0.1 } } },
        ],
        minimum_should_match: 1,
      },
    },
  ];

  if (options.manufacturerKey) {
    must.push({ term: { manufacturer_key: String(options.manufacturerKey).toLowerCase() } });
  }
  if (options.ragProfile) {
    must.push({ term: { rag_profile: options.ragProfile } });
  }

  const size = Math.min(options.topK || 12, 40);
  const res = await client.search({
    index: INDEX_CHUNKS,
    body: {
      size,
      query: { bool: { must } },
      sort: [{ page_number: { order: "asc" } }],
    },
  });

  let hits = (res.body.hits?.hits || []).map((h, i) => hitFromOpenSearchChunk(h, i + 1));
  if (hits.length) return hits;

  const phrase = String(mpn || "").trim();
  if (!phrase || phrase.length < 4) return [];

  const phraseMust = [];
  if (options.manufacturerKey) {
    phraseMust.push({ term: { manufacturer_key: String(options.manufacturerKey).toLowerCase() } });
  }
  if (options.ragProfile) {
    phraseMust.push({ term: { rag_profile: options.ragProfile } });
  }
  phraseMust.push({
    bool: {
      should: [
        { match_phrase: { chunk_text: { query: phrase, slop: 1 } } },
        { match_phrase: { searchable_text: { query: phrase, slop: 1 } } },
      ],
      minimum_should_match: 1,
    },
  });

  const phraseRes = await client.search({
    index: INDEX_CHUNKS,
    body: {
      size,
      query: { bool: { must: phraseMust } },
      sort: [{ page_number: { order: "asc" } }],
    },
  });

  hits = (phraseRes.body.hits?.hits || []).map((h, i) => hitFromOpenSearchChunk(h, i + 1));
  return hits;
}

export async function bm25ChunkSearch(query, options = {}) {
  const client = await getOpenSearchClient();
  const q = String(query || "").trim();
  if (!q) return [];

  const expanded = expandQueryForSpecs(q);
  const size = Math.min(options.topK || 20, 50);
  const must = [];
  const should = [
    {
      multi_match: {
        query: expanded,
        fields: ["searchable_text^2", "chunk_text", "section_title^1.5", "product_family"],
        type: "best_fields",
        tie_breaker: 0.3,
      },
    },
    {
      match_phrase: {
        chunk_text: { query: expanded, slop: 2, boost: 1.4 },
      },
    },
  ];

  if (options.manufacturerKey) {
    must.push({ term: { manufacturer_key: String(options.manufacturerKey).toLowerCase() } });
  }
  if (options.ragProfile) {
    must.push({ term: { rag_profile: options.ragProfile } });
  }
  if (options.sectionTitles?.length) {
    should.push({
      terms: { section_title: options.sectionTitles, boost: 1.5 },
    });
  }

  const res = await client.search({
    index: INDEX_CHUNKS,
    body: {
      size,
      query: {
        bool: {
          must: must.length ? must : [{ match_all: {} }],
          should,
          minimum_should_match: 1,
        },
      },
    },
  });

  const hits = (res.body.hits?.hits || []).map((h, i) => {
    const mapped = hitFromOpenSearchChunk(h, i + 1);
    const boost = SECTION_BOOST.get(mapped.section) || 1;
    mapped.bm25Score = (mapped.bm25Score || 0) * boost;
    mapped.hybridScore = mapped.bm25Score;
    return mapped;
  });
  hits.sort((a, b) => (b.hybridScore ?? 0) - (a.hybridScore ?? 0));
  return hits;
}

export async function searchProducts(query, options = {}) {
  const client = await getOpenSearchClient();
  const q = String(query || "").trim();
  if (!q) return [];

  const filters = [];
  if (options.manufacturerKey) {
    filters.push({ term: { manufacturer_key: String(options.manufacturerKey).toLowerCase() } });
  }
  if (options.voltageMin != null) {
    filters.push({ range: { voltage_max: { gte: Number(options.voltageMin) } } });
  }
  if (options.voltageMax != null) {
    filters.push({ range: { voltage_min: { lte: Number(options.voltageMax) } } });
  }

  const res = await client.search({
    index: INDEX_PRODUCTS,
    body: {
      size: Math.min(options.topK || 10, 30),
      query: {
        bool: {
          must: [
            {
              multi_match: {
                query: q,
                fields: ["description^2", "mpn^3", "product_family", "product_category"],
              },
            },
          ],
          filter: filters,
        },
      },
    },
  });

  return (res.body.hits?.hits || []).map((h) => ({
    mpn: h._source?.mpn,
    score: h._score,
    ...h._source,
  }));
}

export async function vectorlessRetrieve(query, options = {}) {
  const q = String(query || "").trim();
  const topK = Math.min(Math.max(1, options.topK || 8), 30);
  const mpn =
    options.requestedPart ||
    options.namedPart ||
    extractPartCandidates(q, { max: 1 })[0] ||
    null;

  let hits = [];
  if (mpn) {
    const exact = await exactMpnChunkSearch(mpn, {
      topK: Math.max(topK, 10),
      manufacturerKey: options.manufacturerKey,
      ragProfile: options.ragProfile,
    });
    hits = exact;
  }

  if (hits.length < topK) {
    const bm25 = await bm25ChunkSearch(q, {
      topK: topK * 2,
      manufacturerKey: options.manufacturerKey,
      ragProfile: options.ragProfile,
      sectionTitles: options.preferredSections,
    });
    const seen = new Set(hits.map((h) => h.chunkId));
    for (const h of bm25) {
      if (seen.has(h.chunkId)) continue;
      seen.add(h.chunkId);
      hits.push(h);
      if (hits.length >= topK) break;
    }
  }

  hits = hits.slice(0, topK);
  return {
    query: q,
    requestedPart: mpn,
    results: hits,
    backend: "opensearch_bm25",
  };
}
