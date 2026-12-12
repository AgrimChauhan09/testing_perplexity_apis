/**
 * Automatic OCR for image-only / low-text PDFs → {documentId}.ocr.txt sidecars (text only).
 * Uses pdf.js page render + Tesseract (no diagram extraction — OCR returns recognized text).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { createWorker } from "tesseract.js";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { logInfo, logWarn } from "../logger.js";
import { ocrSidecarPath, parseOcrSidecarText } from "./ocrSidecars.js";

const __ragDir = path.dirname(fileURLToPath(import.meta.url));
const STANDARD_FONT_DATA_URL = pathToFileURL(
  path.join(__ragDir, "../../node_modules/pdfjs-dist/standard_fonts/")
).href;

const GARBAGE_LINE =
  /^[\s\d|_\-–—·•●◦○□■▲▼◆◇★☆\\\/+=<>{}[\]()^~`"':;,!?@#%&*]+$/;

function envFlag(name, defaultOn = true) {
  const raw = process.env[name];
  if (raw == null || raw === "") return defaultOn;
  return !/^(0|false|no|off)$/i.test(String(raw).trim());
}

export function autoOcrEnabled() {
  return envFlag("RAG_AUTO_OCR", true);
}

/** OCR only when pdf.js/pdf-parse left almost no selectable text (not for "sparse" spec PDFs). */
export function autoOcrMinExtractedChars() {
  const n = Number(process.env.RAG_AUTO_OCR_MIN_TOTAL_CHARS ?? 80);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 80;
}

export function documentNeedsAutoOcr(doc) {
  if (!doc || typeof doc !== "object") return false;
  const total = Number(doc.totalChars) || 0;
  return total < autoOcrMinExtractedChars();
}

function ocrScale() {
  const n = Number(process.env.RAG_OCR_RENDER_SCALE || 2);
  return Number.isFinite(n) && n >= 1 && n <= 4 ? n : 2;
}

function maxPagesPerDoc() {
  const n = Number(process.env.RAG_OCR_MAX_PAGES || 120);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 120;
}

function minWordConfidence() {
  const n = Number(process.env.RAG_OCR_MIN_CONFIDENCE || 55);
  return Number.isFinite(n) ? n : 55;
}

/** Drop OCR noise typical of diagrams / speckle (keep spec lines and tables). */
export function filterOcrText(raw = "") {
  const lines = String(raw).replace(/\r\n/g, "\n").split("\n");
  const out = [];
  for (let line of lines) {
    line = line.replace(/\s+/g, " ").trim();
    if (!line) continue;
    if (line.length < 2) continue;
    if (GARBAGE_LINE.test(line)) continue;
    const letters = (line.match(/[A-Za-z]/g) || []).length;
    const digits = (line.match(/\d/g) || []).length;
    if (letters + digits < 2 && line.length < 8) continue;
    const alnum = letters + digits;
    if (alnum / line.length < 0.15 && line.length > 12) continue;
    out.push(line);
  }
  return out.join("\n").trim();
}

export function wordsToLines(data) {
  const minConf = minWordConfidence();
  const words = (data.words || []).filter((w) => (w.confidence ?? 0) >= minConf);
  if (!words.length) {
    return filterOcrText(data.text || "");
  }
  words.sort((a, b) => {
    const dy = (a.bbox.y0 + a.bbox.y1) / 2 - (b.bbox.y0 + b.bbox.y1) / 2;
    if (Math.abs(dy) > 8) return dy;
    return a.bbox.x0 - b.bbox.x0;
  });
  const lines = [];
  let current = [];
  let lastY = null;
  for (const w of words) {
    const y = (w.bbox.y0 + w.bbox.y1) / 2;
    if (lastY != null && Math.abs(y - lastY) > 10 && current.length) {
      lines.push(current.join(" "));
      current = [];
    }
    current.push(String(w.text || "").trim());
    lastY = y;
  }
  if (current.length) lines.push(current.join(" "));
  return filterOcrText(lines.join("\n"));
}

/**
 * RAG_OCR_ENGINE=native → the installed Tesseract binary (TESSERACT_PATH, default
 * C:/Program Files/Tesseract-OCR/tesseract.exe on Windows, else "tesseract" on PATH),
 * ~2-3x faster than tesseract.js. Same page images, same word-confidence filter and
 * line building (TSV words → wordsToLines). Default stays tesseract.js.
 */
function ocrEngine() {
  return String(process.env.RAG_OCR_ENGINE || "js").trim().toLowerCase() === "native" ? "native" : "js";
}

function tesseractBinary() {
  if (process.env.TESSERACT_PATH) return process.env.TESSERACT_PATH;
  const win = "C:/Program Files/Tesseract-OCR/tesseract.exe";
  return process.platform === "win32" && existsSync(win) ? win : "tesseract";
}

/** Parse `tesseract ... tsv` output into the tesseract.js shape used by wordsToLines. */
export function tsvToWords(tsv = "") {
  const words = [];
  for (const line of String(tsv).split(/\r?\n/)) {
    const c = line.split("\t");
    if (c.length < 12 || c[0] !== "5") continue; // level 5 = word
    const text = c.slice(11).join("\t").trim();
    if (!text) continue;
    const left = Number(c[6]);
    const top = Number(c[7]);
    words.push({
      text,
      confidence: Number(c[10]),
      bbox: { x0: left, y0: top, x1: left + Number(c[8]), y1: top + Number(c[9]) },
    });
  }
  return { words, text: words.map((w) => w.text).join(" ") };
}

export function recognizeNative(png) {
  return new Promise((resolve, reject) => {
    // One OpenMP thread per call: the pipeline already runs one document per worker.
    const child = spawn(tesseractBinary(), ["stdin", "stdout", "-l", "eng", "--oem", "1", "--psm", "3", "tsv"], {
      env: { ...process.env, OMP_THREAD_LIMIT: process.env.OMP_THREAD_LIMIT || "1" },
      windowsHide: true,
    });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`tesseract exit ${code}: ${Buffer.concat(err).toString().slice(0, 200)}`));
      resolve(tsvToWords(Buffer.concat(out).toString("utf8")));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(png);
  });
}

async function renderPageToPngBuffer(page, scale) {
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const ctx = canvas.getContext("2d");
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas.toBuffer("image/png");
}

/**
 * Run OCR and write sidecar. Returns parsed sidecar doc or null if OCR produced no text.
 */
export async function ensureAutoOcrSidecar(pdfPath, pdfDir, documentId, options = {}) {
  const sidecar = ocrSidecarPath(pdfDir, documentId);
  try {
    await fs.access(sidecar);
    const raw = await fs.readFile(sidecar, "utf8");
    const parsed = parseOcrSidecarText(raw, `${documentId}.ocr.txt`);
    if (parsed.totalChars > 100) return parsed;
  } catch {
    /* generate */
  }

  if (!autoOcrEnabled() && !options.force) return null;

  let doc;
  let worker;
  const pageTexts = [];
  try {
    const buffer = await fs.readFile(pdfPath);
    doc = await getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: true,
      disableFontFace: true,
      standardFontDataUrl: STANDARD_FONT_DATA_URL,
    }).promise;

    const scale = ocrScale();
    const pageLimit = Math.min(doc.numPages, maxPagesPerDoc());
    const native = ocrEngine() === "native";
    if (!native) {
      worker = await createWorker("eng", 1, {
        logger: () => {},
      });
    }

    for (let p = 1; p <= pageLimit; p++) {
      const page = await doc.getPage(p);
      const png = await renderPageToPngBuffer(page, scale);
      const data = native ? await recognizeNative(png) : (await worker.recognize(png)).data;
      const text = wordsToLines(data);
      pageTexts.push({ page: p, text });
      if (p % 5 === 0) {
        logInfo("OCR progress", { documentId: documentId.slice(0, 12), page: p, of: pageLimit });
      }
    }
  } catch (err) {
    logWarn("OCR failed", { documentId, error: err?.message || String(err) });
    return null;
  } finally {
    if (worker) {
      await worker.terminate().catch(() => {});
    }
    if (doc) {
      await doc.destroy().catch(() => {});
    }
  }

  const totalChars = pageTexts.reduce((n, pg) => n + pg.text.length, 0);
  if (totalChars < 80) {
    logWarn("OCR produced little text", { documentId, totalChars });
    return null;
  }

  const body = pageTexts
    .map((pg) => `=== PAGE ${pg.page} ===\n${pg.text}`)
    .join("\n\n");
  await fs.writeFile(sidecar, body, "utf8");
  logInfo("OCR sidecar written", { documentId, pages: pageTexts.length, totalChars });

  return parseOcrSidecarText(body, `${documentId}.ocr.txt`);
}
