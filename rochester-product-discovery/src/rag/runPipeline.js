/**
 * Rochester REI datasheet RAG — extract → clean → sections → chunks (no embeddings yet).
 * Every PDF on disk is indexed (metadata fallback when text is missing).
 */
import "./loadEnv.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { cleanDocumentPages } from "./cleanText.js";
import {
  attachProductMetadata,
  buildMetadataFallbackChunks,
  chunkPagesByCharBudget,
  chunkSections,
} from "./chunkDocument.js";
import { DEFAULT_OUTPUT_DIR, DEFAULT_PDF_DIR, MAPPING_PATHS } from "./config.js";
import { detectSectionsFromPages } from "./detectSections.js";
import { extractAllPdfs } from "./extractPdf.js";
import {
  EXCLUDED_DOCUMENT_IDS,
  loadOcrSidecarIfPresent,
  materializeOcrSidecars,
} from "./ocrSidecars.js";
import {
  buildDocumentProductIndex,
  loadReiMapping,
  productsForDocument,
} from "./joinMetadata.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const opts = {
    pdfDir: DEFAULT_PDF_DIR,
    outputDir: DEFAULT_OUTPUT_DIR,
    mappingPath: MAPPING_PATHS.reiMapping,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--pdf-dir") opts.pdfDir = path.resolve(argv[++i]);
    else if (a === "--output-dir") opts.outputDir = path.resolve(argv[++i]);
    else if (a === "--mapping") opts.mappingPath = path.resolve(argv[++i]);
  }
  return opts;
}

async function writeJson(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), "utf8");
}

async function appendJsonl(filePath, rows) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const body = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
  await fs.writeFile(filePath, body, "utf8");
}

function classifyExtraction(doc) {
  if (doc.extractionMethod === "ocr_sidecar") return "full";
  if (doc.likelyScanned) return "sparse";
  if (doc.totalChars < 500) return "sparse";
  return "full";
}

function buildDocMeta(doc, primary, datasheetName) {
  return {
    documentId: doc.documentId,
    datasheetName,
    fileName: doc.fileName,
    datasheetUrl: primary.datasheetUrl || null,
    manufacturer: primary.manufacturer || "REI",
    series: primary.series || null,
    pageCount: doc.pageCount,
    extractionMethod: doc.extractionMethod || null,
  };
}

function chunkDocument(doc, cleanedPages, docMeta, products) {
  const mode = classifyExtraction(doc);
  const sparse = mode === "sparse";
  let chunks = [];
  let chunkCapApplied = false;
  let sectionCount = 0;

  if (sparse) {
    const batched = chunkPagesByCharBudget(cleanedPages, docMeta);
    chunks = batched.chunks;
    chunkCapApplied = batched.chunkCapApplied;
    sectionCount = 1;
  }

  const sections = detectSectionsFromPages(cleanedPages);
  sectionCount = sections.length || sectionCount;

  if (!sparse || chunks.length === 0) {
    const sectioned = chunkSections(sections, docMeta, { sparse });
    if (sectioned.chunks.length >= chunks.length) {
      chunks = sectioned.chunks;
      chunkCapApplied = sectioned.chunkCapApplied;
    }
  }

  if (!chunks.length) {
    const reason = doc.likelyScanned ? "low_text_density" : "no_chunkable_text";
    chunks = buildMetadataFallbackChunks(docMeta, products, reason);
    chunkCapApplied = false;
  }

  chunks = attachProductMetadata(chunks, products);
  return { chunks, sectionCount, chunkCapApplied, extractionMode: mode };
}

async function main() {
  const opts = parseArgs(process.argv);
  console.log("[rag] PDF dir:", opts.pdfDir);
  console.log("[rag] Output:", opts.outputDir);

  const mappingRows = await loadReiMapping(opts.mappingPath, fs);
  const productIndex = buildDocumentProductIndex(mappingRows);

  const ocrWritten = await materializeOcrSidecars(opts.pdfDir);
  if (ocrWritten.length) {
    console.log("[rag] OCR sidecars materialized:", ocrWritten.length);
  }

  const { documents, scanned, extractErrors, pdfCount } = await extractAllPdfs(opts.pdfDir);
  const extractedDir = path.join(opts.outputDir, "extracted");
  const allChunks = [];
  const docSummaries = [];
  const indexedDocumentIds = new Set();

  const excludedSummaries = [];

  for (const doc of documents) {
    if (EXCLUDED_DOCUMENT_IDS.has(doc.documentId)) {
      excludedSummaries.push({
        documentId: doc.documentId,
        fileName: doc.fileName,
        reason: "excluded_zero_text_pending_searchable_pdf",
      });
      continue;
    }

    const ocrDoc = await loadOcrSidecarIfPresent(opts.pdfDir, doc.documentId);
    if (ocrDoc) {
      doc.pages = ocrDoc.pages;
      doc.pageCount = ocrDoc.pageCount;
      doc.totalChars = ocrDoc.totalChars;
      doc.avgCharsPerPage = ocrDoc.avgCharsPerPage;
      doc.likelyScanned = false;
      doc.extractionMethod = "ocr_sidecar";
    }

    const cleanedPages = cleanDocumentPages(doc.pages);
    const products = productsForDocument(doc.documentId, productIndex);
    const primary = products[0] || {};
    const datasheetName =
      primary.productName ||
      primary.series ||
      doc.fileName.replace(/\.pdf$/i, "");

    await writeJson(path.join(extractedDir, `${doc.documentId}.json`), {
      documentId: doc.documentId,
      fileName: doc.fileName,
      pageCount: doc.pageCount,
      totalChars: cleanedPages.reduce((n, p) => n + p.charCount, 0),
      likelyScanned: doc.likelyScanned,
      extractionMethod: doc.extractionMethod,
      ocrSidecar: Boolean(ocrDoc),
      products,
      pages: cleanedPages,
    });

    const docMeta = buildDocMeta(doc, primary, datasheetName);
    const { chunks, sectionCount, chunkCapApplied, extractionMode } = chunkDocument(
      doc,
      cleanedPages,
      docMeta,
      products
    );

    allChunks.push(...chunks);
    indexedDocumentIds.add(doc.documentId);

    docSummaries.push({
      documentId: doc.documentId,
      fileName: doc.fileName,
      pageCount: doc.pageCount,
      sectionCount,
      chunkCount: chunks.length,
      chunkCapApplied,
      extractionMode,
      likelyScanned: Boolean(doc.likelyScanned),
      totalExtractedChars: cleanedPages.reduce((n, p) => n + p.charCount, 0),
      productCount: products.length,
      datasheetUrl: primary.datasheetUrl || null,
    });
  }

  for (const err of extractErrors) {
    if (EXCLUDED_DOCUMENT_IDS.has(err.documentId)) continue;
    const products = productsForDocument(err.documentId, productIndex);
    const primary = products[0] || {};
    const docMeta = {
      documentId: err.documentId,
      datasheetName: primary.productName || primary.series || err.fileName,
      fileName: err.fileName,
      datasheetUrl: primary.datasheetUrl || null,
      manufacturer: primary.manufacturer || "REI",
      series: primary.series || null,
      pageCount: null,
      extractionMethod: null,
    };
    let chunks = buildMetadataFallbackChunks(docMeta, products, err.reason || "extract_error");
    chunks = attachProductMetadata(chunks, products);
    allChunks.push(...chunks);
    indexedDocumentIds.add(err.documentId);

    docSummaries.push({
      documentId: err.documentId,
      fileName: err.fileName,
      pageCount: null,
      sectionCount: 0,
      chunkCount: chunks.length,
      chunkCapApplied: false,
      extractionMode: "metadata_only",
      likelyScanned: true,
      totalExtractedChars: 0,
      productCount: products.length,
      datasheetUrl: primary.datasheetUrl || null,
      extractError: err.error || null,
    });
  }

  docSummaries.sort((a, b) => a.fileName.localeCompare(b.fileName));

  const lowTextReport = [...scanned, ...extractErrors].sort((a, b) =>
    a.fileName.localeCompare(b.fileName)
  );

  await appendJsonl(path.join(opts.outputDir, "chunks.jsonl"), allChunks);
  await writeJson(path.join(opts.outputDir, "chunks.json"), {
    meta: { count: allChunks.length, documentCount: indexedDocumentIds.size },
    chunks: allChunks,
  });
  await writeJson(path.join(opts.outputDir, "scanned_or_failed_pdfs.json"), lowTextReport);
  await writeJson(path.join(opts.outputDir, "excluded_documents.json"), excludedSummaries);
  await writeJson(path.join(opts.outputDir, "document_summaries.json"), docSummaries);

  const expectedIndexed = pdfCount - EXCLUDED_DOCUMENT_IDS.size;

  const summary = {
    pdfFilesOnDisk: pdfCount,
    documentsExcluded: EXCLUDED_DOCUMENT_IDS.size,
    documentsInIndex: indexedDocumentIds.size,
    documentsFullText: docSummaries.filter((d) => d.extractionMode === "full").length,
    documentsSparseText: docSummaries.filter((d) => d.extractionMode === "sparse").length,
    documentsMetadataOnly: docSummaries.filter((d) => d.extractionMode === "metadata_only").length,
    lowTextDensityReported: scanned.length,
    extractErrors: extractErrors.length,
    totalChunks: allChunks.length,
    avgChunksPerDoc:
      docSummaries.length ?
        Math.round((allChunks.length / docSummaries.length) * 10) / 10
      : 0,
    ocrSidecarsApplied: ocrWritten.length,
    nextSteps: ["npm run rag:ingest", "npm run rag:test-retrieval"],
    outputFiles: {
      chunksJsonl: path.join(opts.outputDir, "chunks.jsonl"),
      chunksJson: path.join(opts.outputDir, "chunks.json"),
      extractedPages: extractedDir,
      scannedReport: path.join(opts.outputDir, "scanned_or_failed_pdfs.json"),
    },
    generatedAt: new Date().toISOString(),
  };

  await writeJson(path.join(opts.outputDir, "pipeline_summary.json"), summary);

  console.log("\n======== Rochester RAG pipeline (pre-embedding) ========");
  console.log(JSON.stringify(summary, null, 2));

  if (indexedDocumentIds.size !== expectedIndexed) {
    console.warn(
      `[rag] WARNING: indexed ${indexedDocumentIds.size} docs, expected ${expectedIndexed} (${EXCLUDED_DOCUMENT_IDS.size} excluded)`
    );
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("[rag] failed", err);
  process.exitCode = 1;
});
