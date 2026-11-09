/**
 * OpenSearch index definitions — Product + Datasheet Chunk (BM25, no vectors).
 */
import { getOpenSearchClient } from "./client.js";

export const INDEX_PRODUCTS = "rochester_products";
export const INDEX_CHUNKS = "rochester_datasheet_chunks";

const SETTINGS = {
  analysis: {
    normalizer: {
      mpn_lower: {
        type: "custom",
        filter: ["lowercase"],
      },
    },
    analyzer: {
      mpn_exact: {
        tokenizer: "keyword",
        filter: ["lowercase"],
      },
      technical_text: {
        tokenizer: "standard",
        filter: ["lowercase", "asciifolding"],
      },
    },
  },
  number_of_shards: 1,
  number_of_replicas: 0,
};

const PRODUCT_MAPPINGS = {
  properties: {
    mpn: { type: "keyword", normalizer: "mpn_lower" },
    mpn_raw: { type: "keyword" },
    manufacturer: { type: "keyword" },
    manufacturer_key: { type: "keyword" },
    product_family: { type: "keyword" },
    product_category: { type: "keyword" },
    description: { type: "text", analyzer: "technical_text" },
    package: { type: "keyword" },
    temperature_range: { type: "keyword" },
    voltage_min: { type: "float", ignore_malformed: true },
    voltage_max: { type: "float", ignore_malformed: true },
    current_rating: { type: "float", ignore_malformed: true },
    lifecycle_status: { type: "keyword" },
    datasheet_id: { type: "keyword" },
    datasheet_filename: { type: "keyword" },
    ingestion_timestamp: { type: "date" },
    content_hash: { type: "keyword" },
  },
};

const CHUNK_MAPPINGS = {
  properties: {
    chunk_id: { type: "keyword" },
    document_id: { type: "keyword" },
    filename: { type: "keyword" },
    mpn: { type: "keyword", normalizer: "mpn_lower" },
    mpn_list: { type: "keyword", normalizer: "mpn_lower" },
    manufacturer: { type: "keyword" },
    manufacturer_key: { type: "keyword" },
    product_family: { type: "keyword" },
    section_title: { type: "keyword" },
    page_number: { type: "integer" },
    chunk_text: { type: "text", analyzer: "technical_text" },
    searchable_text: { type: "text", analyzer: "technical_text" },
    datasheet_url: { type: "keyword", index: false },
    ingestion_timestamp: { type: "date" },
    content_hash: { type: "keyword" },
    rag_profile: { type: "keyword" },
  },
};

async function ensureIndex(client, index, mappings) {
  const exists = await client.indices.exists({ index });
  if (exists.body) return { created: false, index };

  await client.indices.create({
    index,
    body: {
      settings: SETTINGS,
      mappings,
    },
  });
  return { created: true, index };
}

export async function ensureVectorlessIndices(env = process.env) {
  const client = await getOpenSearchClient(env);
  const products = await ensureIndex(client, INDEX_PRODUCTS, PRODUCT_MAPPINGS);
  const chunks = await ensureIndex(client, INDEX_CHUNKS, CHUNK_MAPPINGS);
  return { products, chunks };
}

export async function deleteDocumentChunks(client, documentId) {
  await client.deleteByQuery({
    index: INDEX_CHUNKS,
    body: {
      query: { term: { document_id: documentId } },
    },
    refresh: true,
  });
}

export async function deleteProductsForDocument(client, documentId) {
  await client.deleteByQuery({
    index: INDEX_PRODUCTS,
    body: {
      query: { term: { datasheet_id: documentId } },
    },
    refresh: true,
  });
}
