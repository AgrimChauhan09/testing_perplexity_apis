import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const RAG_ROOT = path.join(__dirname, "..", "..");

const DEFAULT_PDF_DIR = path.join(RAG_ROOT, "rochester_datasheets");
const DEFAULT_OUTPUT_DIR = path.join(RAG_ROOT, "output", "rag");

const MAPPING_PATHS = {
  reiMapping: path.join(RAG_ROOT, "output", "rochester-manufacturer", "rochester_manufacturer_datasheet_mapping.json"),
  reiProducts: path.join(RAG_ROOT, "output", "rochester-manufacturer", "rochester_manufacturer_products.json"),
  fullMapping: path.join(RAG_ROOT, "output", "full-catalog", "product_datasheet_mapping.json"),
  fullProducts: path.join(RAG_ROOT, "output", "full-catalog", "products.json"),
  uniqueDatasheets: path.join(RAG_ROOT, "output", "full-catalog", "unique_datasheets.json"),
};

