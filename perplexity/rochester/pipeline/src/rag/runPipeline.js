/**
 * Datasheet RAG — PDF → text (pdf.js / OCR) → clean → sections → chunks (pre-embedding).
 * Profiles: rei | ti | nsc | onsemi (see manufacturerProfiles.js).
 */
import "./loadEnv.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ensureAutoOcrSidecar, autoOcrEnabled, documentNeedsAutoOcr } from "./autoOcr.js";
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
import { EXCLUDED_DOCUMENT_IDS, loadOcrSidecarIfPresent, materializeOcrSidecars } from "./ocrSidecars.js";
import {
  buildDocumentProductIndex,
  loadReiMapping,
  productsForDocument,
} from "./joinMetadata.js";
import { applyProfileEnv, resolveManufacturerProfile } from "./manufacturerProfiles.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const opts = {
    profile: "rei",
    pdfDir: DEFAULT_PDF_DIR,
    outputDir: DEFAULT_OUTPUT_DIR,
    mappingPath: MAPPING_PATHS.reiMapping,
    defaultManufacturer: "REI",
    excludedDocumentIds: new Set(),
    materializeLegacyOcrSources: true,
    limitDocs: Infinity,
    skipAutoOcr: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--profile" && argv[i + 1]) opts.profile = String(argv[++i]).trim().toLowerCase();
    else if (a === "--pdf-dir") opts.pdfDir = path.resolve(argv[++i]);
    else if (a === "--output-dir") opts.outputDir = path.resolve(argv[++i]);
    else if (a === "--mapping") opts.mappingPath = path.resolve(argv[++i]);
    else if (a === "--limit-docs" && argv[i + 1]) opts.limitDocs = Number(argv[++i]) || opts.limitDocs;
    else if (a === "--skip-auto-ocr") opts.skipAutoOcr = true;
  }

  const profile = resolveManufacturerProfile(opts.profile);
  opts.pdfDir = opts.pdfDir === DEFAULT_PDF_DIR ? profile.pdfDir : opts.pdfDir;
  opts.outputDir =
    opts.outputDir === DEFAULT_OUTPUT_DIR ? profile.outputDir : opts.outputDir;
  opts.mappingPath =
    opts.mappingPath === MAPPING_PATHS.reiMapping ? profile.mappingPath : opts.mappingPath;
  opts.defaultManufacturer = profile.defaultManufacturer;
  opts.excludedDocumentIds = profile.excludedDocumentIds;
  opts.materializeLegacyOcrSources = profile.materializeLegacyOcrSources;
  opts.profileLabel = profile.label;
  opts.vectorCollection = profile.vectorCollection;
  applyProfileEnv(profile);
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

function buildDocMeta(doc, primary, datasheetName, defaultManufacturer) {
  return {
    documentId: doc.documentId,
    datasheetName,
    fileName: doc.fileName,
    datasheetUrl: primary.datasheetUrl || null,
    manufacturer: primary.manufacturer || defaultManufacturer,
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

  chunks = attachProductMetadata(chunks, products, docMeta);
  return { chunks, sectionCount, chunkCapApplied, extractionMode: mode };
}

function needsAutoOcr(doc, ocrDoc, opts) {
  if (ocrDoc || opts.skipAutoOcr || !autoOcrEnabled()) return false;
  return documentNeedsAutoOcr(doc);
}

async function main() {
  const opts = parseArgs(process.argv);
  console.log("[rag] Profile:", opts.profile, "—", opts.profileLabel);
  console.log("[rag] PDF dir:", opts.pdfDir);
  console.log("[rag] Output:", opts.outputDir);
  console.log("[rag] vector collection (ingest):", opts.vectorCollection);
  console.log("[rag] Auto OCR:", autoOcrEnabled() && !opts.skipAutoOcr ? "on" : "off");

  const mappingRows = await loadReiMapping(opts.mappingPath, fs);
  const productIndex = buildDocumentProductIndex(mappingRows);

  let ocrWritten = [];
  if (opts.materializeLegacyOcrSources) {
    ocrWritten = await materializeOcrSidecars(opts.pdfDir);
    if (ocrWritten.length) {
      console.log("[rag] Legacy OCR sidecars materialized:", ocrWritten.length);
    }
  }

  let { documents, scanned, extractErrors, pdfCount } = await extractAllPdfs(opts.pdfDir, {
    limit: opts.limitDocs,
  });
  console.log(
    `[rag] extracted docs=${documents.length} errors=${extractErrors.length} scanned=${scanned.length} pdfs=${pdfCount}`
  );
  if (Number.isFinite(opts.limitDocs) && opts.limitDocs < Infinity) {
    console.log("[rag] limit-docs:", opts.limitDocs);
  }
  let autoOcrApplied = 0;
  const extractedDir = path.join(opts.outputDir, "extracted");
  const allChunks = [];
  const docSummaries = [];
  const indexedDocumentIds = new Set();

  const excludedSummaries = [];

  for (const doc of documents) {
    if (opts.excludedDocumentIds.has(doc.documentId)) {
      excludedSummaries.push({
        documentId: doc.documentId,
        fileName: doc.fileName,
        reason: "excluded_zero_text_pending_searchable_pdf",
      });
      continue;
    }

    let ocrDoc = await loadOcrSidecarIfPresent(opts.pdfDir, doc.documentId);
    if (!ocrDoc && needsAutoOcr(doc, ocrDoc, opts)) {
      ocrDoc = await ensureAutoOcrSidecar(doc.pdfPath, opts.pdfDir, doc.documentId);
      if (ocrDoc) autoOcrApplied += 1;
    }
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

    const docMeta = buildDocMeta(doc, primary, datasheetName, opts.defaultManufacturer);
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
    if (opts.excludedDocumentIds.has(err.documentId)) continue;
    const errPdfPath = path.join(opts.pdfDir, err.fileName);
    let errOcrDoc = null;
    if (!opts.skipAutoOcr && autoOcrEnabled()) {
      errOcrDoc = await ensureAutoOcrSidecar(errPdfPath, opts.pdfDir, err.documentId);
      if (errOcrDoc) autoOcrApplied += 1;
    }
    if (errOcrDoc) {
    const doc = {
      documentId: err.documentId,
      fileName: err.fileName,
      pdfPath: errPdfPath,
      pages: errOcrDoc.pages,
      pageCount: errOcrDoc.pageCount,
      totalChars: errOcrDoc.totalChars,
      avgCharsPerPage: errOcrDoc.avgCharsPerPage,
      likelyScanned: false,
      extractionMethod: "ocr_sidecar",
    };
    const cleanedPages = cleanDocumentPages(doc.pages);
    const products = productsForDocument(err.documentId, productIndex);
    const primary = products[0] || {};
    const datasheetName =
      primary.productName || primary.series || doc.fileName.replace(/\.pdf$/i, "");
    await writeJson(path.join(extractedDir, `${doc.documentId}.json`), {
      documentId: doc.documentId,
      fileName: doc.fileName,
      pageCount: doc.pageCount,
      totalChars: cleanedPages.reduce((n, p) => n + p.charCount, 0),
      likelyScanned: false,
      extractionMethod: "ocr_sidecar",
      ocrSidecar: true,
      products,
      pages: cleanedPages,
      extractErrorRecovered: err.error || null,
    });
    const docMeta = buildDocMeta(doc, primary, datasheetName, opts.defaultManufacturer);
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
      likelyScanned: false,
      totalExtractedChars: cleanedPages.reduce((n, p) => n + p.charCount, 0),
      productCount: products.length,
      datasheetUrl: primary.datasheetUrl || null,
      extractErrorRecovered: err.error || null,
    });
      continue;
    }
    const products = productsForDocument(err.documentId, productIndex);
    const primary = products[0] || {};
    const docMeta = {
      documentId: err.documentId,
      datasheetName: primary.productName || primary.series || err.fileName,
      fileName: err.fileName,
      datasheetUrl: primary.datasheetUrl || null,
      manufacturer: primary.manufacturer || opts.defaultManufacturer,
      series: primary.series || null,
      pageCount: null,
      extractionMethod: null,
    };
    let chunks = buildMetadataFallbackChunks(docMeta, products, err.reason || "extract_error");
    chunks = attachProductMetadata(chunks, products, docMeta);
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

  const limitedRun = Number.isFinite(opts.limitDocs) && opts.limitDocs < Infinity;
  const expectedIndexed = limitedRun
    ? Math.min(opts.limitDocs, pdfCount)
    : pdfCount - opts.excludedDocumentIds.size;

  const summary = {
    profile: opts.profile,
    profileLabel: opts.profileLabel,
    vectorCollection: opts.vectorCollection,
    pdfFilesOnDisk: pdfCount,
    documentsProcessed: documents.length,
    documentsExcluded: opts.excludedDocumentIds.size,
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
    legacyOcrSidecarsApplied: ocrWritten.length,
    autoOcrApplied,
    nextSteps: [
      opts.profile === "rei" ? "npm run rag:ingest" : `npm run rag:ingest:${opts.profile}`,
      "npm run rag:test-retrieval",
    ],
    outputFiles: {
      chunksJsonl: path.join(opts.outputDir, "chunks.jsonl"),
      chunksJson: path.join(opts.outputDir, "chunks.json"),
      extractedPages: extractedDir,
      scannedReport: path.join(opts.outputDir, "scanned_or_failed_pdfs.json"),
    },
    generatedAt: new Date().toISOString(),
  };

  await writeJson(path.join(opts.outputDir, "pipeline_summary.json"), summary);

  console.log(`\n======== RAG pipeline (${opts.profileLabel}) — pre-embedding ========`);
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
