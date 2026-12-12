

const FIELD_LIMITS = {
  text: 12000,
  mpns: { capacity: 256, length: 64 },
  chunk_mpns: { capacity: 64, length: 64 },
  source_file_ids: { capacity: 16, length: 128 },
};

/** Escape a value for a Milvus boolean-expression string literal. */
export function exprString(v) {
  return `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
