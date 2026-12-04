/**
 * Typed Milvus schema for datasheet chunks (v2).
 *
 * vs the Chroma metadata (everything flattened to strings):
 *  - page / page_end / chunk_index / token_count are Int32 → range filters, ordering,
 *    neighbour-chunk expansion (chunk_index ± 1)
 *  - mpns / chunk_mpns are Array<VarChar> of NORMALISED part keys → exact
 *    filter `array_contains(mpns, "stm32l151vc")` instead of substring search
 *  - related_products is JSON (every catalogue line of the datasheet, not only
 *    the first one)
 *  - content_type lets retrieval drop TOC / legal / revision history
 *  - content_hash + pipeline_version + embedding_model make re-ingest safe
 *  - sparse is filled server-side by a BM25 function over `text` → dense +
 *    keyword hybrid search in one collection
 */
export const SCHEMA_VERSION = 1;

const varchar = (fieldName, max_length, extra = {}) => ({ fieldName, dataType: "VarChar", elementTypeParams: { max_length, ...extra } });
const int32 = (fieldName) => ({ fieldName, dataType: "Int32" });
const varcharArray = (fieldName, max_capacity, max_length) => ({
  fieldName,
  dataType: "Array",
  elementDataType: "VarChar",
  elementTypeParams: { max_capacity, max_length },
});

export const FIELD_LIMITS = {
  text: 12000,
  mpns: { capacity: 256, length: 64 },
  chunk_mpns: { capacity: 64, length: 64 },
  source_file_ids: { capacity: 16, length: 128 },
};

export function collectionSchema(dim) {
  return {
    autoId: false,
    enableDynamicField: false,
    fields: [
      { fieldName: "chunk_id", dataType: "VarChar", isPrimary: true, elementTypeParams: { max_length: 64 } },
      varchar("document_id", 64),
      varcharArray("source_file_ids", FIELD_LIMITS.source_file_ids.capacity, FIELD_LIMITS.source_file_ids.length),
      varchar("profile", 32),
      varchar("manufacturer", 128),
      varchar("manufacturer_key", 64),
      varchar("product_name", 128),
      varchar("product_generic", 128),
      { fieldName: "related_products", dataType: "JSON" },
      varcharArray("mpns", FIELD_LIMITS.mpns.capacity, FIELD_LIMITS.mpns.length),
      varcharArray("chunk_mpns", FIELD_LIMITS.chunk_mpns.capacity, FIELD_LIMITS.chunk_mpns.length),
      // Original-case part list ("STM32L151VC, STM32L151VCT6, …") for display / answer layer.
      varchar("document_parts", 4096),
      varchar("section", 512),
      varchar("section_path", 1024),
      varchar("content_type", 32),
      int32("page"),
      int32("page_end"),
      int32("chunk_index"),
      int32("page_count"),
      { fieldName: "is_table", dataType: "Bool" },
      varchar("extraction_method", 32),
      varchar("datasheet_url", 2048),
      varchar("product_url", 2048),
      int32("token_count"),
      varchar("content_hash", 64),
      varchar("pipeline_version", 32),
      varchar("embedding_model", 128),
      varchar("text", FIELD_LIMITS.text, { enable_analyzer: true, enable_match: true }),
      { fieldName: "dense", dataType: "FloatVector", elementTypeParams: { dim } },
      { fieldName: "sparse", dataType: "SparseFloatVector" },
    ],
    functions: [{ name: "text_bm25", type: "BM25", inputFieldNames: ["text"], outputFieldNames: ["sparse"], params: {} }],
  };
}

export function indexParams() {
  return [
    { fieldName: "dense", indexName: "dense_idx", metricType: "COSINE", params: { index_type: "AUTOINDEX" } },
    { fieldName: "sparse", indexName: "sparse_idx", metricType: "BM25", params: { index_type: "AUTOINDEX" } },
    { fieldName: "document_id", indexName: "document_id_idx", params: { index_type: "AUTOINDEX" } },
    { fieldName: "mpns", indexName: "mpns_idx", params: { index_type: "AUTOINDEX" } },
    { fieldName: "manufacturer_key", indexName: "manufacturer_key_idx", params: { index_type: "AUTOINDEX" } },
    { fieldName: "content_type", indexName: "content_type_idx", params: { index_type: "AUTOINDEX" } },
  ];
}

const clip = (s, n) => {
  const v = String(s ?? "");
  // VarChar max_length is in bytes (UTF-8); keep a safety margin for multibyte text.
  let out = v.length > n ? v.slice(0, n) : v;
  while (Buffer.byteLength(out, "utf8") > n) out = out.slice(0, Math.floor(out.length * 0.95));
  return out;
};
const clipArray = (arr, cap, len) => [...new Set((arr || []).map((x) => clip(x, len)).filter(Boolean))].slice(0, cap);

/** Shard chunk + vector → Milvus row (every field typed and size-clipped). */
export function chunkToRow(c, dense, embeddingModel) {
  return {
    chunk_id: c.chunk_id,
    document_id: c.document_id,
    source_file_ids: clipArray(c.source_file_ids, FIELD_LIMITS.source_file_ids.capacity, FIELD_LIMITS.source_file_ids.length),
    profile: clip(c.profile, 32),
    manufacturer: clip(c.manufacturer, 128),
    manufacturer_key: clip(c.manufacturer_key, 64),
    product_name: clip(c.product_name, 128),
    product_generic: clip(c.product_generic, 128),
    related_products: Array.isArray(c.related_products) ? c.related_products.slice(0, 200) : [],
    mpns: clipArray(c.mpns, FIELD_LIMITS.mpns.capacity, FIELD_LIMITS.mpns.length),
    chunk_mpns: clipArray(c.chunk_mpns, FIELD_LIMITS.chunk_mpns.capacity, FIELD_LIMITS.chunk_mpns.length),
    document_parts: clip(c.document_parts, 4096),
    section: clip(c.section, 512),
    section_path: clip(c.section_path, 1024),
    content_type: clip(c.content_type, 32),
    page: c.page | 0,
    page_end: c.page_end | 0,
    chunk_index: c.chunk_index | 0,
    page_count: c.page_count | 0,
    is_table: Boolean(c.is_table),
    extraction_method: clip(c.extraction_method, 32),
    datasheet_url: clip(c.datasheet_url, 2048),
    product_url: clip(c.product_url, 2048),
    token_count: c.token_count | 0,
    content_hash: c.content_hash,
    pipeline_version: clip(c.pipeline_version, 32),
    embedding_model: clip(embeddingModel, 128),
    text: clip(c.text, FIELD_LIMITS.text),
    dense,
  };
}

/** Escape a value for a Milvus boolean-expression string literal. */
export function exprString(v) {
  return `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
