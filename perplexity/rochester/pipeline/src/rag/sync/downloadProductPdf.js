import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { resolveDatasheetDownloadUrl } from "../../resolveDatasheetUrl.js";
import { validatePdfBuffer } from "../../validatePdf.js";
import { urlHash } from "../joinMetadata.js";

const FETCH_HEADERS = {
  Accept: "application/pdf,application/octet-stream,*/*;q=0.8",
  "User-Agent":
    "Mozilla/5.0 (compatible; RochesterIncrementalSync/1.0; +https://www.rocelec.com/)",
};

export function documentIdForDatasheetUrl(datasheetUrl = "") {
  const url = String(datasheetUrl || "").trim();
  return url ? urlHash(url) : "";
}

export function pdfPathForDocument(pdfDir, documentId) {
  return path.join(pdfDir, `${documentId}.pdf`);
}

export function hashPdfBuffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

/**
 * Download (or reuse) a validated PDF for a commerce datasheet URL.
 * @returns {Promise<{ ok: boolean, documentId: string, pdfPath: string, datasheetHash: string|null, skipped?: boolean, error?: string }>}
 */
export async function downloadProductDatasheetPdf({
  datasheetUrl,
  pdfDir,
  fetchImpl = fetch,
  timeoutMs = 45_000,
  forceDownload = false,
}) {
  const url = String(datasheetUrl || "").trim();
  if (!url) {
    return { ok: false, documentId: "", pdfPath: "", datasheetHash: null, error: "missing_datasheet_url" };
  }

  const documentId = documentIdForDatasheetUrl(url);
  const pdfPath = pdfPathForDocument(pdfDir, documentId);
  await fs.mkdir(pdfDir, { recursive: true });

  if (!forceDownload) {
    try {
      const existing = await fs.readFile(pdfPath);
      const validation = validatePdfBuffer(existing, { contentType: "application/pdf" });
      if (validation.valid) {
        return {
          ok: true,
          documentId,
          pdfPath,
          datasheetHash: hashPdfBuffer(existing),
          skipped: true,
        };
      }
    } catch {
      /* download */
    }
  }

  const fetchUrl = resolveDatasheetDownloadUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(fetchUrl, {
      headers: FETCH_HEADERS,
      redirect: "follow",
      signal: controller.signal,
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    const validation = validatePdfBuffer(buffer, {
      contentType: response.headers.get("content-type") || "",
    });
    if (!response.ok) {
      return {
        ok: false,
        documentId,
        pdfPath,
        datasheetHash: null,
        error: `http_${response.status}`,
      };
    }
    if (!validation.valid) {
      return {
        ok: false,
        documentId,
        pdfPath,
        datasheetHash: null,
        error: validation.error || "invalid_pdf",
      };
    }
    await fs.writeFile(pdfPath, buffer);
    return {
      ok: true,
      documentId,
      pdfPath,
      datasheetHash: hashPdfBuffer(buffer),
      skipped: false,
    };
  } catch (err) {
    return {
      ok: false,
      documentId,
      pdfPath,
      datasheetHash: null,
      error: err?.message || "download_failed",
    };
  } finally {
    clearTimeout(timer);
  }
}
