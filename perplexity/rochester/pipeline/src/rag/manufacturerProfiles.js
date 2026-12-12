import path from "node:path";

import { RAG_ROOT } from "./config.js";
import { EXCLUDED_DOCUMENT_IDS } from "./ocrSidecars.js";
import fs from "node:fs";

/** { stems: [...] } JSON → Set of file stems (missing file → empty). */
function readStemList(file) {
  try {
    return new Set(JSON.parse(fs.readFileSync(file, "utf8")).stems || []);
  } catch {
    return new Set();
  }
}

/**
 * PDF → extract → (OCR if scanned) → chunk → embed → vector index → retrieve → Groq
 * One profile per on-disk datasheet folder + commerce mapping JSON.
 */
export const MANUFACTURER_PROFILES = {
  rei: {
    id: "rei",
    label: "Rochester Electronics (REI)",
    pdfDir: path.join(RAG_ROOT, "rochester_datasheets"),
    outputDir: path.join(RAG_ROOT, "output", "rag"),
    mappingPath: path.join(
      RAG_ROOT,
      "output",
      "rochester-manufacturer",
      "rochester_manufacturer_datasheet_mapping.json"
    ),
    defaultManufacturer: "REI",
    vectorCollection: "rochester_datasheets_poc",
    materializeLegacyOcrSources: true,
    excludedDocumentIds: EXCLUDED_DOCUMENT_IDS,
  },
  ti: {
    id: "ti",
    label: "Texas Instruments (TIS)",
    pdfDir: path.join(RAG_ROOT, "Texus_datasheets"),
    outputDir: path.join(RAG_ROOT, "output", "rag", "ti"),
    mappingPath: path.join(
      RAG_ROOT,
      "output",
      "ti-manufacturer",
      "ti_manufacturer_datasheet_mapping.json"
    ),
    defaultManufacturer: "TIS",
    vectorCollection: "ti_datasheets_poc",
    materializeLegacyOcrSources: false,
    excludedDocumentIds: new Set(),
  },
  nsc: {
    id: "nsc",
    label: "National Semiconductor",
    pdfDir: path.join(RAG_ROOT, "National_Semiconductor"),
    outputDir: path.join(RAG_ROOT, "output", "rag", "nsc"),
    mappingPath: path.join(
      RAG_ROOT,
      "output",
      "nsc-manufacturer",
      "nsc_manufacturer_datasheet_mapping.json"
    ),
    defaultManufacturer: "NSC",
    vectorCollection: "nsc_datasheets_poc",
    materializeLegacyOcrSources: false,
    excludedDocumentIds: new Set(),
  },
  testpack: {
    id: "testpack",
    label: "25-test mixed manufacturer pack",
    pdfDir: path.join(RAG_ROOT, "other_product_datasheets"),
    outputDir: path.join(RAG_ROOT, "output", "rag", "testpack"),
    mappingPath: path.join(
      RAG_ROOT,
      "output",
      "testpack-manufacturer",
      "testpack_datasheet_mapping.json"
    ),
    defaultManufacturer: "MIXED",
    vectorCollection: "testpack_datasheets_poc",
    materializeLegacyOcrSources: false,
    // en.DM00284211.pdf is a byte-identical duplicate of the STM32L496xx datasheet
    // (DS11585, indexed as a80f94b9…). It was wrongly mapped to STM32L151VCT6TR,
    // whose real datasheet (DocID022799, stm32l151vc.pdf) is 20a905d0….
    excludedDocumentIds: new Set(["en.DM00284211"]),
  },
  // Full Rochester catalogue download (~17.4k unique PDFs, 115 manufacturers):
  // files are named sha256(datasheetUrl), mapped back to every catalogue
  // product via the full-catalog product → datasheet URL mapping.
  all: {
    id: "all",
    label: "All manufacturers (full catalogue datasheets)",
    pdfDir: path.join(RAG_ROOT, "datasheets"),
    outputDir: path.join(RAG_ROOT, "output", "rag", "all"),
    mappingPath: path.join(RAG_ROOT, "output", "full-catalog", "product_datasheet_mapping.json"),
    defaultManufacturer: "MIXED",
    vectorCollection: "all_datasheets_poc",
    materializeLegacyOcrSources: false,
    excludedDocumentIds: new Set(),
  },
  // Rochester datasheets added one at a time (not in the lost datasheets/ batch folder):
  // datasheets_extra/<sha256(datasheetUrl)>.pdf + datasheets_extra/datasheet_mapping.json
  // (one row per catalogue product). Ingest into rochester_datasheet_chunks_extra_v2 (AE serverless cluster):
  //   node src/rag/v2/runPipelineV2.js --profiles extra --out output/rag_v2_extra
  //   node src/rag/v2/auditV2.js --out output/rag_v2_extra --golden src/rag/v2/goldenChecks_none.json
  //   node src/rag/milvus/ingestMilvus.js --out output/rag_v2_extra --collection rochester_datasheet_chunks_extra_v2
  extra: {
    id: "extra",
    label: "Rochester datasheets added individually",
    pdfDir: path.join(RAG_ROOT, "datasheets_extra"),
    outputDir: path.join(RAG_ROOT, "output", "rag", "extra"),
    mappingPath: path.join(RAG_ROOT, "datasheets_extra", "datasheet_mapping.json"),
    defaultManufacturer: "MIXED",
    vectorCollection: "all_datasheets_poc",
    materializeLegacyOcrSources: false,
    excludedDocumentIds: new Set(),
  },
  // Rochester datasheets of docs/datasheet_urls_az.json that were NOT in Milvus (2026-11-25):
  // tools/downloadMissingDatasheets.mjs → datasheets_rest/, tools/buildRestMapping.mjs → mapping.
  // Indexed on the AE cluster (Rochester cluster is ~4.4/5 GB): collection
  // rochester_datasheet_chunks_extra_v2 (target rochester, the only Rochester collection). npm run rest:*
  rest: {
    id: "rest",
    label: "Rochester datasheets not in the Rochester cluster (AE cluster collection)",
    pdfDir: path.join(RAG_ROOT, "datasheets_rest"),
    outputDir: path.join(RAG_ROOT, "output", "rag", "rest"),
    mappingPath: path.join(RAG_ROOT, "datasheets_rest", "datasheet_mapping.json"),
    defaultManufacturer: "MIXED",
    vectorCollection: "all_datasheets_poc",
    materializeLegacyOcrSources: false,
    excludedDocumentIds: new Set(),
  },
  // Rochester-manufactured (REI) datasheets found by the 2026-12-04 full re-crawl
  // (docs/rei_new_datasheet_urls.json, 12,931 URLs) → datasheets_rei_new/. Same AE-cluster
  // collection as "rest" (rochester_datasheet_chunks_extra_v2); own out dir output/rag_v2_rei_new.
  // PDFs already in Milvus are dropped from the mapping (tools/rei_new/checkExisting.mjs). npm run reinew:*
  reinew: {
    id: "reinew",
    label: "Rochester-manufactured datasheets from the full re-crawl (AE cluster collection)",
    // REINEW_PDF_DIR: process only a subset folder (same stems → same mapping / document ids).
    pdfDir: process.env.REINEW_PDF_DIR ? path.resolve(process.env.REINEW_PDF_DIR) : path.join(RAG_ROOT, "datasheets_rei_new"),
    outputDir: path.join(RAG_ROOT, "output", "rag", "reinew"),
    mappingPath: path.join(RAG_ROOT, "datasheets_rei_new", "datasheet_mapping.json"),
    defaultManufacturer: "REI",
    vectorCollection: "all_datasheets_poc",
    materializeLegacyOcrSources: false,
    // File stems already in Milvus (tools/rei_new/checkExisting.mjs) — never prepared / ingested again.
    excludedDocumentIds: readStemList(path.join(RAG_ROOT, "datasheets_rei_new", "already_in_milvus.json")),
  },
  // Small manufacturers (rank 41–115 of docs/rochester_datasheets_per_manufacturer.md) from the
  // 2026-12-04 re-crawl (docs/mfr_new_datasheet_urls.json, tools/mfr_new/buildUrlList.mjs) → datasheets_mfr_new/.
  // Same AE-cluster collection as rest / reinew; own out dir output/rag_v2_mfr_new. npm run mfrnew:*
  mfrnew: {
    id: "mfrnew",
    label: "Small-manufacturer datasheets from the full re-crawl (AE cluster collection)",
    pdfDir: process.env.MFRNEW_PDF_DIR ? path.resolve(process.env.MFRNEW_PDF_DIR) : path.join(RAG_ROOT, "datasheets_mfr_new"),
    outputDir: path.join(RAG_ROOT, "output", "rag", "mfrnew"),
    mappingPath: path.join(RAG_ROOT, "datasheets_mfr_new", "datasheet_mapping.json"),
    defaultManufacturer: "MIXED",
    vectorCollection: "all_datasheets_poc",
    materializeLegacyOcrSources: false,
    excludedDocumentIds: readStemList(path.join(RAG_ROOT, "datasheets_mfr_new", "already_in_milvus.json")),
  },
  // Batch 2 (rank 20–39 + blank manufacturer + batch-1 combined-code misses; tools/mfr_new/buildUrlList.mjs --batch 2)
  // → datasheets_mfr_new2/, output/rag_v2_mfr_new2, same AE-cluster collection. npm run mfrnew2:*
  mfrnew2: {
    id: "mfrnew2",
    label: "Manufacturer datasheets batch 2 from the full re-crawl (AE cluster collection)",
    pdfDir: process.env.MFRNEW2_PDF_DIR ? path.resolve(process.env.MFRNEW2_PDF_DIR) : path.join(RAG_ROOT, "datasheets_mfr_new2"),
    outputDir: path.join(RAG_ROOT, "output", "rag", "mfrnew2"),
    mappingPath: path.join(RAG_ROOT, "datasheets_mfr_new2", "datasheet_mapping.json"),
    defaultManufacturer: "MIXED",
    vectorCollection: "all_datasheets_poc",
    materializeLegacyOcrSources: false,
    excludedDocumentIds: readStemList(path.join(RAG_ROOT, "datasheets_mfr_new2", "already_in_milvus.json")),
  },
  // Generic batch N of the remaining re-crawl datasheets (tools/batch/buildBatches.mjs →
  // docs/batch<N>_datasheet_urls.json). RE_BATCH=<N> picks the batch: datasheets_batch<N>/,
  // output/rag_v2_batch<N>, same AE-cluster collection as rest / reinew / mfrnew. npm run batch:*
  batch: {
    id: "batch",
    label: `Re-crawl datasheets batch ${process.env.RE_BATCH || "?"} (AE cluster collection)`,
    pdfDir: path.join(RAG_ROOT, `datasheets_batch${process.env.RE_BATCH || "0"}`),
    outputDir: path.join(RAG_ROOT, "output", "rag", `batch${process.env.RE_BATCH || "0"}`),
    mappingPath: path.join(RAG_ROOT, `datasheets_batch${process.env.RE_BATCH || "0"}`, "datasheet_mapping.json"),
    defaultManufacturer: "MIXED",
    vectorCollection: "all_datasheets_poc",
    materializeLegacyOcrSources: false,
    excludedDocumentIds: readStemList(path.join(RAG_ROOT, `datasheets_batch${process.env.RE_BATCH || "0"}`, "already_in_milvus.json")),
  },
  // Advanced Energy (advancedenergy.com) — crawled by
  // perplexity/advanced-energy/pipeline/crawlAeDatasheets.js into perplexity/advanced-energy/datasheets
  // (pdfs/<category>/AE_<SERIES>_datasheet_<guid8>.pdf). Kept apart from every
  // Rochester folder / collection: v2 output output/rag_v2_ae, Milvus target "ae".
  ae: {
    id: "ae",
    label: "Advanced Energy (advancedenergy.com)",
    // AE_PDF_DIR: process only a delta folder (new PDFs of a re-crawl) — same profile,
    // same mapping, so document ids / chunk shape match the main corpus.
    pdfDir: process.env.AE_PDF_DIR ? path.resolve(process.env.AE_PDF_DIR) : path.join(RAG_ROOT, "..", "..", "advanced-energy", "datasheets", "pdfs"),
    pdfDirRecursive: true,
    outputDir: path.join(RAG_ROOT, "output", "rag", "ae"),
    mappingPath: path.join(RAG_ROOT, "..", "..", "advanced-energy", "datasheets", "ae_datasheet_mapping.json"),
    defaultManufacturer: "Advanced Energy",
    vectorCollection: "ae_datasheets_poc",
    materializeLegacyOcrSources: false,
    excludedDocumentIds: new Set(),
  },
  // Miller MMIC (millermmic.com) — crawled by src/miller/crawlMillerDatasheets.js
  // into perplexity/miller/datasheets (pdfs/<Group>/<Category>/MILLER_<PN>_datasheet.pdf).
  // v2 output output/rag_v2_miller, Milvus target "miller" (RE cluster creds).
  miller: {
    id: "miller",
    label: "Miller MMIC (millermmic.com)",
    pdfDir: path.join(RAG_ROOT, "..", "..", "miller", "datasheets", "pdfs"),
    pdfDirRecursive: true,
    outputDir: path.join(RAG_ROOT, "output", "rag", "miller"),
    mappingPath: path.join(RAG_ROOT, "..", "..", "miller", "datasheets", "miller_datasheet_mapping.json"),
    defaultManufacturer: "Miller MMIC",
    vectorCollection: "miller_datasheets_poc",
    materializeLegacyOcrSources: false,
    excludedDocumentIds: new Set(),
  },
  // SEI / Stackpole Electronics (seielect.com) — crawled by src/sei/crawlSeiDatasheets.js
  // into perplexity/sei/datasheets (pdfs/<Family>/<Technology>/<file>.pdf).
  // v2 output output/rag_v2_sei, Milvus target "sei" (Advanced Energy cluster).
  sei: {
    id: "sei",
    label: "Stackpole Electronics (seielect.com)",
    pdfDir: path.join(RAG_ROOT, "..", "..", "sei", "datasheets", "pdfs"),
    pdfDirRecursive: true,
    outputDir: path.join(RAG_ROOT, "output", "rag", "sei"),
    mappingPath: path.join(RAG_ROOT, "..", "..", "sei", "datasheets", "sei_datasheet_mapping.json"),
    defaultManufacturer: "Stackpole Electronics",
    vectorCollection: "sei_datasheets_poc",
    materializeLegacyOcrSources: false,
    excludedDocumentIds: new Set(),
  },
  // Littelfuse (littelfuse.com) — 7,380 datasheets downloaded by
  // perplexity/littelfuse/datasheets/tools/pdf_link_downloader.py into
  // perplexity/littelfuse/datasheets/pdfs_all (flat). v2 output
  // output/rag_v2_littelfuse, Milvus target "littelfuse" (Advanced Energy cluster).
  littelfuse: {
    id: "littelfuse",
    label: "Littelfuse (littelfuse.com)",
    pdfDir: path.join(RAG_ROOT, "..", "..", "littelfuse", "datasheets", "pdfs_all"),
    pdfDirRecursive: false,
    outputDir: path.join(RAG_ROOT, "output", "rag", "littelfuse"),
    mappingPath: path.join(RAG_ROOT, "..", "..", "littelfuse", "datasheets", "littelfuse_datasheet_mapping.json"),
    defaultManufacturer: "Littelfuse",
    vectorCollection: "littelfuse_datasheets_poc",
    materializeLegacyOcrSources: false,
    excludedDocumentIds: new Set(),
  },
  onsemi: {
    id: "onsemi",
    label: "onsemi",
    pdfDir: path.join(RAG_ROOT, "onsemi_datasheets"),
    outputDir: path.join(RAG_ROOT, "output", "rag", "onsemi"),
    mappingPath: path.join(
      RAG_ROOT,
      "output",
      "onsemi-manufacturer",
      "onsemi_manufacturer_datasheet_mapping.json"
    ),
    defaultManufacturer: "ONSEMI",
    vectorCollection: "onsemi_datasheets_poc",
    materializeLegacyOcrSources: false,
    excludedDocumentIds: new Set(),
  },
};

export function resolveManufacturerProfile(profileId = "rei") {
  const key = String(profileId || "rei").trim().toLowerCase();
  const profile = MANUFACTURER_PROFILES[key];
  if (!profile) {
    throw new Error(
      `Unknown RAG profile "${profileId}". Use: ${Object.keys(MANUFACTURER_PROFILES).join(", ")}`
    );
  }
  return profile;
}

export function applyProfileEnv(profile, env = process.env) {
  env.RAG_VECTOR_COLLECTION = profile.vectorCollection;
}

export function profileChunksPath(profile) {
  return path.join(profile.outputDir, "chunks.jsonl");
}

/** Active profiles for chat retrieval (default: Rochester REI + TI). */
export function listDatasheetRagProfiles(env = process.env) {
  const raw =
    env.RAG_DATASHEET_MANUFACTURERS ||
    env.RAG_MANUFACTURERS ||
    "rei,ti,testpack";
  const ids = String(raw)
    .split(/[,;\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const unique = [...new Set(ids)];
  return unique.map((id) => resolveManufacturerProfile(id));
}

/** Narrower corpora for parametric discovery (skip full REI unless hinted). */
export function listParametricDiscoveryProfiles(env = process.env) {
  const raw =
    env.RAG_PARAMETRIC_PROFILES ||
    env.RAG_PARAMETRIC_MANUFACTURERS ||
    "testpack,ti";
  const ids = String(raw)
    .split(/[,;\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const unique = [...new Set(ids)];
  return unique.map((id) => resolveManufacturerProfile(id));
}

/** Narrow profiles when the user names a manufacturer (optional). */
export function filterProfilesByManufacturerHint(profiles, hint) {
  if (!hint?.key) return profiles;
  const key = String(hint.key).toLowerCase();
  const map = {
    ti: ["ti"],
    tis: ["ti"],
    rei: ["rei"],
    rochester: ["rei"],
    nsc: ["nsc"],
    "national semiconductor": ["nsc"],
    onsemi: ["onsemi", "testpack"],
    st: ["testpack"],
    stm: ["testpack"],
    stmicro: ["testpack"],
    "stmicroelectronics": ["testpack"],
    nxp: ["testpack"],
    freescale: ["testpack"],
    microchip: ["testpack"],
    zarlink: ["testpack"],
    nexperia: ["testpack"],
    analog: ["testpack"],
    adi: ["testpack"],
    "analog devices": ["testpack"],
  };
  const allow = map[key];
  if (!allow) return profiles;
  const filtered = profiles.filter((p) => allow.includes(p.id));
  return filtered.length ? filtered : profiles;
}
