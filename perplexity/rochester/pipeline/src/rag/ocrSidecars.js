import fs from "node:fs/promises";
import path from "node:path";

import { DEFAULT_PDF_DIR } from "./config.js";

/** Six image-only PDFs — excluded from chunk index until searchable PDFs arrive. */
export const EXCLUDED_DOCUMENT_IDS = new Set([
  "1adc1a094309342dfdb205080c71f0006e74c68c1fe6b49249f355c3c9f97262",
  "3041a2b9845e1569ae4d9e16b39bf823990d8e08dc6ee4ac3281d28357933a9a",
  "7d153c5d13c3baac636cf1635eb6dda87630bdc76bcf6e2a2cd2ba653d7e8447",
  "f24187345225777a3ef6c06c8f5b5616bae7fb4f73ec53bef3dc469bd325a16c",
  "dbecd249035792d0e218acad65e83717d7847da3dc0ed398fc61cf79559b6476",
  "8f0be06a657b19bda13caad7ae0573ba7190e0d8641148a82a49668aba48193c",
]);

/**
 * User-supplied OCR .txt → documentId (PDF hash on disk).
 * Sidecar path: rochester_datasheets/{documentId}.ocr.txt
 */
export const OCR_SOURCE_FILES = [
  {
    documentId: "71726fc95639426dbecf6541ef4c82fa8eb754266867b40361de32580f03223e",
    sources: ["M87C196KC_KD_datasheet.txt", "M87C196KC_KD_packaging.txt"],
  },
  {
    documentId: "33b70cb572609aff89071fc6d9c62eb58ba27faa279971b5430d4a737400f67e",
    sources: ["80C186_datasheet.txt"],
  },
  {
    documentId: "5b424ae238b36f5b2b5279afbcc5f381bd0c2039b02959ca1dbd82f1c14de666",
    sources: ["80C186_datasheet.txt"],
  },
  {
    documentId: "8e133c05fed88a5e8f63dddd0cf9dd84a25eebe8c14bfb25e585ca497b168d78",
    sources: ["8XC51_80C51_datasheet.txt"],
  },
  {
    documentId: "69e1017b6981ea51d892d829db2714b00103e5ab503af17d5711b07371435a10",
    sources: ["ADSP21XX_DSP.txt"],
  },
  {
    documentId: "2193bb3f7be5b9d18fcf24094285f4a02a27bd4c6e092e6bd30e2822f03b5942",
    sources: ["EP600ILC_EPLD.txt"],
  },
  {
    documentId: "86f10e4b0ab150e3ff5315b182cc90291c9f9c924abffd6f41be8be3accc7286",
    sources: ["EP610_910_EPLD.txt"],
  },
];

export function ocrSidecarPath(pdfDir, documentId) {
  return path.join(pdfDir, `${documentId}.ocr.txt`);
}

/** Copy/merge OCR sources into {documentId}.ocr.txt sidecars. */
export async function materializeOcrSidecars(pdfDir = DEFAULT_PDF_DIR) {
  const written = [];
  for (const row of OCR_SOURCE_FILES) {
    const parts = [];
    for (const name of row.sources) {
      const src = path.join(pdfDir, name);
      try {
        parts.push(await fs.readFile(src, "utf8"));
      } catch {
        throw new Error(`[ocr] missing source file: ${src}`);
      }
    }
    const dest = ocrSidecarPath(pdfDir, row.documentId);
    const body = parts.join("\n\n=== OCR SOURCE BOUNDARY ===\n\n");
    await fs.writeFile(dest, body, "utf8");
    written.push({ documentId: row.documentId, path: dest, bytes: body.length });
  }
  return written;
}

const PAGE_MARKER = /^===\s*PAGE\s+(\d+)\s*===\s*$/im;

/** Parse OCR sidecar into page objects compatible with extractPdf output. */
export function parseOcrSidecarText(rawText, fileName = "ocr.txt") {
  const text = String(rawText || "").replace(/\r\n/g, "\n");
  const pages = [];
  let currentPage = 1;
  let buf = [];

  const flush = () => {
    const t = buf.join("\n").trim();
    pages.push({ page: currentPage, text: t, charCount: t.length });
    buf = [];
  };

  for (const line of text.split("\n")) {
    const m = line.match(/^===\s*PAGE\s+(\d+)\s*===\s*$/i);
    if (m) {
      if (buf.length) flush();
      currentPage = Number(m[1]) || pages.length + 1;
      continue;
    }
    buf.push(line);
  }
  if (buf.length) flush();

  if (!pages.length) {
    pages.push({ page: 1, text: text.trim(), charCount: text.trim().length });
  }

  const totalChars = pages.reduce((n, p) => n + p.charCount, 0);
  return {
    fileName,
    pageCount: pages.length,
    pages,
    totalChars,
    avgCharsPerPage: pages.length ? totalChars / pages.length : 0,
    likelyScanned: false,
    extractionMethod: "ocr_sidecar",
  };
}

export async function loadOcrSidecarIfPresent(pdfDir, documentId) {
  const sidecar = ocrSidecarPath(pdfDir, documentId);
  try {
    const raw = await fs.readFile(sidecar, "utf8");
    return parseOcrSidecarText(raw, `${documentId}.ocr.txt`);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}
