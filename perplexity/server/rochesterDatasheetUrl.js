import { normalizePartKey, partPrefixKey } from "./partNumbers.js";
import { lookupTestpackDatasheetUrl } from "./testpackDatasheetRegistry.js";

/**
 * Rochester catalogue often stores manufacturer datasheet URLs with ST.com CMS
 * suffixes (.../file.pdf/jcr:content/...). Browsers need the direct .pdf path.
 */
export function normalizeRochesterDatasheetUrl(url = "") {
  let u = String(url || "").trim();
  if (!u || !/^https?:\/\//i.test(u)) return "";

  // ST AEM datasheet asset (opens on st.com; not the short /resource/en/datasheet redirect).
  if (
    /st\.com/i.test(u) &&
    /\/jcr:content\/translations\/[^/?\s]+\.pdf/i.test(u)
  ) {
    return u;
  }

  const stFiles = u.match(/^(https?:\/\/[^?\s]+\/files\/[^/?\s]+\.pdf)/i);
  if (stFiles) return stFiles[1];

  const pdfBeforeJcr = u.match(/^(https?:\/\/[^?\s]+\.pdf)(?=\/jcr:)/i);
  if (pdfBeforeJcr) return pdfBeforeJcr[1];

  if (/widen\.net/i.test(u) || /widencdn\.net/i.test(u)) {
    u = u.replace(/([?&])t\.download=true&?/gi, (_, sep) => (sep === "?" ? "?" : ""));
    u = u.replace(/\?&/g, "?").replace(/\?$/g, "");
    if (!/\.pdf(\?|$)/i.test(u) && /\/view\/pdf\//i.test(u)) return u;
    if (!/\.pdf(\?|$)/i.test(u)) {
      const widenPdf = u.match(/^(https?:\/\/[^?\s]+\.pdf)/i);
      if (widenPdf) return widenPdf[1];
    }
    return u;
  }

  return u;
}

/** Strip HTML highlight artifacts and normalize catalogue PDF URLs before citations. */
export function sanitizeCitationUrl(url = "") {
  let u = String(url || "").trim();
  if (!u) return "";
  u = u.replace(/<\/?[^>]+>/g, "");
  u = u.replace(/\s+/g, "");
  return normalizeRochesterDatasheetUrl(u);
}

/** Rochester commerce part pages — not valid datasheet citations. */
export function isRochesterProductPageUrl(url = "") {
  const u = String(url || "").trim().toLowerCase();
  if (!/^https?:\/\//i.test(u)) return false;
  if (/rocelec\.com\/part\//i.test(u)) return true;
  if (/rocelec\.com/i.test(u) && !/\.pdf(\?|$)/i.test(u) && !/widen\.net/i.test(u)) {
    if (/\/part\//i.test(u) || /\/products?\//i.test(u)) return true;
  }
  return false;
}

/** URL that resolves to a PDF document, not an HTML product page. */
export function isDirectDatasheetPdfUrl(url = "") {
  const u = sanitizeCitationUrl(String(url || "").trim());
  if (!u || !/^https?:\/\//i.test(u)) return false;
  if (isRochesterProductPageUrl(u)) return false;
  if (/\.pdf(\?|$)/i.test(u)) return true;
  if (/widen\.net/i.test(u) && (/\/view\/pdf\//i.test(u) || /\.pdf/i.test(u))) return true;
  if (/st\.com/i.test(u) && /\/files\/[^/?\s]+\.pdf/i.test(u)) return true;
  if (/st\.com/i.test(u) && /\/resource\/[^/?\s]+\/[^/?\s]+\.pdf/i.test(u)) return true;
  if (/ti\.com/i.test(u) && /\/lit\/ds\//i.test(u)) return true;
  if (/analog\.com/i.test(u) && /\.pdf/i.test(u)) return true;
  if (/onsemi\.com/i.test(u) && /\.pdf/i.test(u)) return true;
  if (/nxp\.com/i.test(u) && /\.pdf/i.test(u)) return true;
  if (/microchip\.com/i.test(u) && /\.pdf/i.test(u)) return true;
  if (/nexperia\.com/i.test(u) && /\.pdf/i.test(u)) return true;
  return false;
}

function partHintInUrlBlob(url = "", part = "") {
  const hint = String(part || "").trim();
  if (!hint) return true;
  let decoded = "";
  try {
    decoded = decodeURIComponent(String(url || ""));
  } catch {
    decoded = String(url || "");
  }
  const blob = normalizePartKey(`${url} ${decoded}`);
  const req = normalizePartKey(hint);
  if (blob.includes(req)) return true;
  const prefix = partPrefixKey(hint);
  if (prefix.length >= 6 && blob.includes(prefix)) return true;

  const file = decoded.split("?")[0].split("/").pop() || "";
  const widen = /^RE_DSHEET_(.+?)\.pdf$/i.exec(file);
  if (widen) {
    const fileKey = normalizePartKey(widen[1]);
    if (fileKey.includes(req) || (prefix.length >= 6 && fileKey.includes(prefix))) return true;
    return false;
  }
  return false;
}

/** PDF URL from a Rochester commerce catalogue snippet (`Datasheet: https://…`). */
export function catalogDatasheetUrlFromSnippet(item = {}, partHint = "") {
  const snippet = String(item?.snippet || "");
  const raw = snippet.match(/(?:^|\n)Datasheet:\s*(https?:\/\/[^\s]+)/im)?.[1];
  const url = sanitizeCitationUrl(String(raw || "").trim());
  if (!url || !isDirectDatasheetPdfUrl(url)) return "";
  const hint = String(partHint || "").trim();
  if (!hint) return url;
  const opn = snippet.match(/Manufacturer OPN:\s*([^\n]+)/i)?.[1]?.trim();
  const listed = opn || String(item?.title || "").split("|")[0]?.trim();
  if (listed && normalizePartKey(listed) !== normalizePartKey(hint)) {
    const prefix = partPrefixKey(hint);
    const blob = normalizePartKey(`${item.title || ""} ${snippet}`);
    if (!blob.includes(prefix)) return "";
  }
  return url;
}

/** True when a PDF URL plausibly belongs to the requested MPN (prefix / RE_DSHEET filename). */
export function datasheetUrlMatchesPart(url = "", part = "") {
  const hint = String(part || "").trim();
  if (!isDirectDatasheetPdfUrl(url)) return false;
  if (!hint) return true;
  return partHintInUrlBlob(url, hint);
}

/**
 * Pick one verified PDF for a part from catalogue + RAG metadata (never a product page).
 */
export function pickVerifiedDatasheetUrl(candidates = [], part = "") {
  const hint = String(part || "").trim();
  const urls = [];
  for (const c of candidates) {
    if (c == null) continue;
    const raw =
      typeof c === "string"
        ? c
        : c.url || c.datasheet || c.metadata?.datasheetUrl || c.link || "";
    const u = sanitizeCitationUrl(raw);
    if (u) urls.push(u);
  }
  const unique = [...new Set(urls)];

  if (hint) {
    for (const u of unique) {
      if (datasheetUrlMatchesPart(u, hint)) return u;
    }
    const mapped = lookupTestpackDatasheetUrl(hint);
    if (mapped) return mapped;
    return "";
  }

  for (const u of unique) {
    if (isDirectDatasheetPdfUrl(u)) return u;
  }
  return "";
}
