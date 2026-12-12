import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const RAG_ROOT = path.join(__dirname, "..", "..");

export const DEFAULT_PDF_DIR = path.join(RAG_ROOT, "rochester_datasheets");
export const DEFAULT_OUTPUT_DIR = path.join(RAG_ROOT, "output", "rag");

export const MAPPING_PATHS = {
  reiMapping: path.join(RAG_ROOT, "output", "rochester-manufacturer", "rochester_manufacturer_datasheet_mapping.json"),
  reiProducts: path.join(RAG_ROOT, "output", "rochester-manufacturer", "rochester_manufacturer_products.json"),
  fullMapping: path.join(RAG_ROOT, "output", "full-catalog", "product_datasheet_mapping.json"),
  fullProducts: path.join(RAG_ROOT, "output", "full-catalog", "products.json"),
  uniqueDatasheets: path.join(RAG_ROOT, "output", "full-catalog", "unique_datasheets.json"),
};

/** ~4 chars per token heuristic for English/technical text */
export const CHARS_PER_TOKEN = 4;
export const CHUNK_TARGET_TOKENS = 750;
export const CHUNK_MIN_TOKENS = 500;
export const CHUNK_MAX_TOKENS = 1000;
export const CHUNK_OVERLAP_RATIO = 0.15;

/** Below this avg chars/page → likely scanned/image PDF */
export const SCANNED_CHARS_PER_PAGE = 80;

export function tokenEstimate(text = "") {
  return Math.ceil(String(text).length / CHARS_PER_TOKEN);
}

export function chunkCharTargets() {
  return {
    target: CHUNK_TARGET_TOKENS * CHARS_PER_TOKEN,
    min: CHUNK_MIN_TOKENS * CHARS_PER_TOKEN,
    max: CHUNK_MAX_TOKENS * CHARS_PER_TOKEN,
    overlap: Math.floor(CHUNK_TARGET_TOKENS * CHARS_PER_TOKEN * CHUNK_OVERLAP_RATIO),
  };
}
