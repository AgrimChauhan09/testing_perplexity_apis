import { normalizePartKey, partPrefixKey } from "../../../server/partNumbers.js";
import { lookupTestpackDatasheetUrl } from "../../../server/testpackDatasheetRegistry.js";

/**
 * Commerce stores Widen *viewer* URLs (/view/pdf/…) that return HTML 200.
 * Direct PDF bytes are served from /download/rocelec/{id}/{file}.
 */
export function resolveWidenViewerToDownloadUrl(url = "") {
  let u = String(url || "").trim();
  if (!u) return u;

  let m = u.match(/rocelec\.widen\.net\/view\/pdf\/([^/]+)\/([^/?#]+)/i);
  if (m) {
    return `https://rocelec.widen.net/download/rocelec/${m[1]}/${m[2]}`;
  }

  m = u.match(/embed\.widencdn\.net\/pdf\/plus\/rocelec\/([^/]+)\/([^/?#]+)/i);
  if (m) {
    return `https://rocelec.widen.net/download/rocelec/${m[1]}/${m[2]}`;
  }

  if (/^http:\/\//i.test(u)) {
    u = u.replace(/^http:/i, "https:");
  }
  return u;
}

/** Alternate Widen hosts to try when a download URL returns 403 to bots. */
export function widenDatasheetFetchCandidates(url = "") {
  const raw = String(url || "").trim();
  if (!raw) return [];
  const normalized = normalizeRochesterDatasheetUrl(raw);
  const candidates = [];
  const add = (u) => {
    const v = String(u || "").trim();
    if (v) candidates.push(v);
  };
  add(normalized);
  add(resolveWidenViewerToDownloadUrl(raw));

  let m =
    normalized.match(/rocelec\.widen\.net\/download\/rocelec\/([^/]+)\/([^/?#]+)/i) ||
    raw.match(/embed\.widencdn\.net\/pdf\/plus\/rocelec\/([^/]+)\/([^/?#]+)/i) ||
    raw.match(/rocelec\.widen\.net\/view\/pdf\/([^/]+)\/([^/?#]+)/i);
  if (m) {
    const [, id, file] = m;
    add(`https://rocelec.widen.net/download/rocelec/${id}/${file}`);
    add(`https://embed.widencdn.net/pdf/plus/rocelec/${id}/${file}`);
    add(`https://rocelec.widen.net/view/pdf/${id}/${file}`);
  }
  return [...new Set(candidates)];
}

/**
 * ST AEM often exposes translation servlets (.../file.pdf/jcr:content/...).
 * Browsers and server-side fetch both work more reliably on the direct /files/*.pdf asset.
 */
/**
 * ST `/resource/en/datasheet/*.pdf` URLs fetch reliably; AEM `/content/ccc/.../files/DM*.pdf`
 * often return 403 to bots. Derive the resource slug from STM32 orderable MPNs when possible.
 */
export function stComResourceDatasheetUrlFromPart(part = "") {
  let p = String(part || "")
    .trim()
    .replace(/[\s_-]+/g, "");
  if (!/^STM32/i.test(p)) return "";
  p = p.replace(/TR$/i, "");
  const family =
    p.match(/^(STM32L\d{3}[A-Z]{2})/i)?.[1] ||
    p.match(/^(STM32[A-Z0-9]{4,12})/i)?.[1] ||
    "";
  if (!family) return "";
  return `https://www.st.com/resource/en/datasheet/${family.toLowerCase()}.pdf`;
}

export function resolveStComDirectPdfUrl(url = "") {
  let u = String(url || "").trim();
  if (!u || !/st\.com/i.test(u)) return u;

  const pdfBeforeJcr = u.match(/^(https?:\/\/[^?\s]+\.pdf)(?=\/jcr:)/i);
  if (pdfBeforeJcr) return pdfBeforeJcr[1];

  const stFiles = u.match(/^(https?:\/\/[^?\s]+\/files\/[^/?\s]+\.pdf)/i);
  if (stFiles) return stFiles[1];

  const shortResource = u.match(
    /^(https?:\/\/[^?\s]+\/resource\/[^?\s]+\/[^/?\s]+\.pdf)(?:\?|$)/i
  );
  if (shortResource) return shortResource[1];

  return u.replace(/^http:/i, "https:");
}

/**
 * Rochester catalogue often stores manufacturer datasheet URLs with ST.com CMS
 * suffixes (.../file.pdf/jcr:content/...). Browsers need the direct .pdf path.
 */
export function normalizeRochesterDatasheetUrl(url = "") {
  let u = String(url || "").trim();
  if (!u || !/^https?:\/\//i.test(u)) return "";

  u = resolveWidenViewerToDownloadUrl(u);

  if (/st\.com/i.test(u)) {
    return resolveStComDirectPdfUrl(u);
  }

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
  // Generic document patterns (no manufacturer host list — 19k datasheets span
  // many more vendors than st/ti/analog/onsemi/nxp/microchip/nexperia):
  //   …/file.pdf, …/file.pdf?x, …/file.pdf#page — any host
  if (/\.pdf(?:$|[?#/])/i.test(u)) return true;
  //   Widen (Rochester REI datasheets): share links /s/<id>/<name> and /view/pdf/
  if (/widen\.net\/(?:s|view|content)\//i.test(u)) return true;
  //   TI literature paths without a .pdf suffix (/lit/ds/symlink/opa333)
  if (/\/lit\/(?:ds|pdf|gpn)\//i.test(u)) return true;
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
  // Family-named datasheet file (generic, any vendor): "adm7171.pdf" documents
  // ADM7171ACPZ-3.3-R7, "opa333.pdf" documents OPA333AID.
  const slugKey = normalizePartKey(
    (decoded.split(/[?#]/)[0].split("/").pop() || "").replace(/\.pdf$/i, "").replace(/[-_](?:datasheet|ds|en)$/i, "")
  );
  if (slugKey.length >= 5 && /\d/.test(slugKey) && req.startsWith(slugKey)) return true;

  const file = decoded.split("?")[0].split("/").pop() || "";
  const widen = /^RE_DSHEET_(.+?)\.pdf$/i.exec(file);
  if (widen) {
    const fileKey = normalizePartKey(widen[1]);
    if (fileKey.includes(req) || (prefix.length >= 6 && fileKey.includes(prefix))) return true;
    return false;
  }
  if (/st\.com/i.test(decoded)) {
    if (/\/resource\/[^/]+\/datasheet\//i.test(decoded)) {
      const slug = decoded.split("?")[0].split("/").pop()?.replace(/\.pdf$/i, "") || "";
      const slugKey = normalizePartKey(slug);
      if (
        slugKey &&
        (blob.includes(slugKey) ||
          req.includes(slugKey) ||
          slugKey.includes(req) ||
          (prefix.length >= 6 && (blob.includes(prefix) || slugKey.includes(prefix))))
      ) {
        return true;
      }
    }
    if (/\/files\/[^/]+\.pdf/i.test(decoded)) {
      const stFile = /\/files\/([A-Za-z0-9._-]+\.pdf)/i.exec(decoded)?.[1] || "";
      const stKey = normalizePartKey(stFile.replace(/\.pdf$/i, ""));
      if (stKey && (stKey.includes(req) || req.includes(stKey) || (prefix.length >= 6 && stKey.includes(prefix)))) {
        return true;
      }
      return false;
    }
  }
  return false;
}

/** Prefer fetchable ST resource PDFs when catalogue/RAG stored AEM document paths. */
export function refineDatasheetUrlForPart(part = "", url = "") {
  const hint = String(part || "").trim();
  let u = sanitizeCitationUrl(String(url || "").trim());
  if (!u || !isDirectDatasheetPdfUrl(u)) return "";
  if (hint && datasheetUrlMatchesPart(u, hint)) return u;

  if (/st\.com/i.test(u)) {
    const resource = stComResourceDatasheetUrlFromPart(hint);
    if (resource && isDirectDatasheetPdfUrl(resource)) {
      if (!hint || datasheetUrlMatchesPart(resource, hint)) return resource;
    }
    if (/\/content\/ccc\//i.test(u) && resource) return resource;
    if (hint && !datasheetUrlMatchesPart(u, hint)) return resource || "";
  }

  if (hint && !datasheetUrlMatchesPart(u, hint)) return "";
  return u;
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
  return refineDatasheetUrlForPart(hint, url) || url;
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
/**
 * Keep only search/RAG rows tied to the requested MPN; dedupe identical PDF URLs.
 */
export function filterSearchResultsForExactPart(results = [], requestedPart = "") {
  const part = String(requestedPart || "").trim();
  const rows = Array.isArray(results) ? results : [];
  if (!part) return [...new Map(rows.map((r) => [sanitizeCitationUrl(r.url || ""), r])).values()].filter((r) => r.url);
  const want = normalizePartKey(part);
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const url = sanitizeCitationUrl(row.url || "");
    if (url && seen.has(url)) continue;
    const listMpn = String(row.listProductMpn || "").trim();
    const titlePart = listMpn || String(row.title || "").split(/[|—–]/)[0].trim();
    const titleKey = normalizePartKey(titlePart);
    const mpnMatch = titleKey && titleKey === want;
    if (url && isDirectDatasheetPdfUrl(url)) {
      if (!datasheetUrlMatchesPart(url, part)) continue;
    } else if (!mpnMatch) {
      continue;
    }
    if (listMpn && normalizePartKey(listMpn) !== want) continue;
    if (url) seen.add(url);
    out.push(row);
  }
  return out;
}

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
    const mapped = refineDatasheetUrlForPart(hint, lookupTestpackDatasheetUrl(hint));
    if (mapped) return mapped;
    return "";
  }

  for (const u of unique) {
    if (isDirectDatasheetPdfUrl(u)) return u;
  }
  return "";
}
