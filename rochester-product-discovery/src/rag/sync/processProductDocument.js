import path from "node:path";

import { cleanDocumentPages } from "../cleanText.js";
import {
  attachProductMetadata,
  buildMetadataFallbackChunks,
  chunkPagesByCharBudget,
  chunkSections,
} from "../chunkDocument.js";
import { detectSectionsFromPages } from "../detectSections.js";
import { extractPdfPages } from "../extractPdf.js";

function classifyExtraction(doc) {
  if (doc.extractionMethod === "ocr_sidecar") return "full";
  if (doc.likelyScanned) return "sparse";
  if (doc.totalChars < 500) return "sparse";
  return "full";
}

function chunkDocument(doc, cleanedPages, docMeta, products) {
  const mode = classifyExtraction(doc);
  const sparse = mode === "sparse";
  let chunks = [];
  let chunkCapApplied = false;

  if (sparse) {
    const batched = chunkPagesByCharBudget(cleanedPages, docMeta);
    chunks = batched.chunks;
    chunkCapApplied = batched.chunkCapApplied;
  }

  const sections = detectSectionsFromPages(cleanedPages);
  if (!sparse || chunks.length === 0) {
    const sectioned = chunkSections(sections, docMeta, { sparse });
    if (sectioned.chunks.length >= chunks.length) {
      chunks = sectioned.chunks;
      chunkCapApplied = sectioned.chunkCapApplied;
    }
  }

  if (!chunks.length) {
    chunks = buildMetadataFallbackChunks(docMeta, products, doc.likelyScanned ? "low_text_density" : "no_chunkable_text");
    chunkCapApplied = false;
  }

  return attachProductMetadata(chunks, products, docMeta);
}

/**
 * PDF → clean → sections → chunks (same pipeline as runPipeline.js, single document).
 */
export async function buildChunksForProductPdf({
  pdfPath,
  documentId,
  product,
  defaultManufacturer = "MIXED",
}) {
  const doc = await extractPdfPages(pdfPath);
  doc.documentId = documentId;
  doc.pdfPath = pdfPath;
  doc.fileName = path.basename(pdfPath);

  const cleanedPages = cleanDocumentPages(doc.pages);
  const products = [
    {
      productId: product.productId,
      productName: product.productName,
      productGeneric: product.productGeneric || product.series,
      series: product.series,
      manufacturer: product.manufacturer,
      datasheetUrl: product.datasheetUrl,
      productUrl: product.productUrl,
    },
  ];
  const primary = products[0];
  const datasheetName =
    primary.productName || primary.series || doc.fileName.replace(/\.pdf$/i, "");

  const docMeta = {
    documentId,
    datasheetName,
    fileName: doc.fileName,
    datasheetUrl: primary.datasheetUrl || null,
    manufacturer: primary.manufacturer || defaultManufacturer,
    series: primary.series || null,
    pageCount: doc.pageCount,
    extractionMethod: doc.extractionMethod || null,
    extractionMode: classifyExtraction(doc),
  };

  const chunks = chunkDocument(doc, cleanedPages, docMeta, products);
  return { chunks, docMeta, doc };
}
