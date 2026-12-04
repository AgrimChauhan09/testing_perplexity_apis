/**
 * Datasheet link integrity for Rochester answers.
 *
 *  - Only PDF URLs that came from evidence (catalogue / RAG metadata / registry)
 *    may appear as links. Links the model writes itself are unlinked when their
 *    document is not in evidence — this is what produced upstream 404s.
 *  - RAG chunks carry page + section metadata; the section actually used is
 *    linked as `<verified pdf>#page=N` so the PDF opens on that page.
 */
import {
  datasheetUrlMatchesPart,
  isDirectDatasheetPdfUrl,
  refineDatasheetUrlForPart,
  sanitizeCitationUrl,
} from "./rochesterDatasheetUrl.js";
import { lookupTestpackDatasheetUrl } from "../../../server/testpackDatasheetRegistry.js";

/** Split `…pdf#page=12` into the fetchable document URL and the viewer fragment. */
export function splitPdfFragment(url = "") {
  const raw = String(url || "").trim();
  const i = raw.indexOf("#");
  if (i < 0) return { base: raw, fragment: "" };
  return { base: raw.slice(0, i), fragment: raw.slice(i) };
}

/** Undo the `/api/datasheet/view?url=…` proxy wrapping, keeping any #fragment. */
export function unwrapProxyDatasheetUrl(url = "") {
  const { base, fragment } = splitPdfFragment(url);
  const m = /^\/api\/datasheet\/view\?url=([^&#]+)/i.exec(base);
  if (!m) return { base, fragment };
  let target = m[1];
  try {
    target = decodeURIComponent(target);
  } catch {
    /* keep raw */
  }
  return { base: target, fragment };
}

export function datasheetUrlKey(url = "") {
  const { base } = unwrapProxyDatasheetUrl(url);
  return sanitizeCitationUrl(base).toLowerCase();
}

function addUrl(set, url, part = "") {
  const clean = sanitizeCitationUrl(String(url || ""));
  if (!clean || !isDirectDatasheetPdfUrl(clean)) return;
  set.add(clean.toLowerCase());
  if (part) {
    const refined = refineDatasheetUrlForPart(part, clean);
    if (refined) set.add(refined.toLowerCase());
  }
}

/** Every PDF URL the evidence vouches for (unreachable rows were already cleared). */
export function collectVerifiedDatasheetUrls(searchResults = [], parts = []) {
  const set = new Set();
  for (const row of Array.isArray(searchResults) ? searchResults : []) {
    if (!row || row.datasheetUnreachable) continue;
    const part = row.listProductMpn || row.metadata?.productName || "";
    addUrl(set, row.url || row.link, part);
    addUrl(set, row.datasheetUrl || row.metadata?.datasheetUrl, part);
    const snippetUrl = String(row.snippet || "").match(/(?:^|\n)Datasheet:\s*(https?:\/\/[^\s]+)/im)?.[1];
    if (snippetUrl) addUrl(set, snippetUrl, part);
  }
  for (const part of parts) {
    if (!part) continue;
    addUrl(set, lookupTestpackDatasheetUrl(part), part);
  }
  return set;
}

const MD_LINK_RE = /\[([^\]]+)\]\(([^)\s]+)\)/g;

function looksLikeDatasheetLink(label = "", url = "") {
  const { base } = unwrapProxyDatasheetUrl(url);
  if (isDirectDatasheetPdfUrl(sanitizeCitationUrl(base))) return true;
  if (/^\/api\/datasheet\/view/i.test(url)) return true;
  return /\b(datasheet|data\s*sheet|pdf)\b/i.test(label) && /\.pdf\b/i.test(base);
}

/**
 * Unlink datasheet/PDF links whose document is not in the verified set.
 * Keeps the label as plain text so the sentence still reads correctly.
 */
export function enforceVerifiedDatasheetLinks(markdown = "", verifiedUrls = new Set()) {
  return String(markdown || "")
    .replace(MD_LINK_RE, (full, label, url) => {
      if (!looksLikeDatasheetLink(label, url)) return full;
      if (verifiedUrls.has(datasheetUrlKey(url))) return full;
      return label;
    })
    // A ## Datasheet block left with no link at all is hollow — drop it.
    .replace(/\n#{1,3}\s*Datasheet[^\n]*\n(?:(?!\n#{1,3}\s)[\s\S])*?(?=\n#{1,3}\s|\s*$)/gi, (block) =>
      /\]\((?:https?:\/\/|\/api\/datasheet\/view)/i.test(block) ? block : ""
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function cleanSectionName(section = "") {
  return String(section || "")
    .replace(/\s+/g, " ")
    .replace(/^[\d.\s]+(?=[A-Za-z])/, "")
    .trim()
    .slice(0, 80);
}

/**
 * Page-anchored links for the datasheet sections that answered this turn.
 * Only sections of the SAME verified document as the part's datasheet link,
 * in retrieval-rank order, deduped by page.
 */
export function buildDatasheetSectionLinks(searchResults = [], part = "", datasheetUrl = "", { max = 2 } = {}) {
  const docKey = datasheetUrlKey(datasheetUrl);
  if (!docKey) return [];
  const mpn = String(part || "").trim();
  const out = [];
  const seenPage = new Set();
  for (const row of Array.isArray(searchResults) ? searchResults : []) {
    if (!row || row.sourceType !== "datasheet" || row.datasheetUnreachable) continue;
    const page = Number(row.pdfPage);
    if (!Number.isFinite(page) || page < 1 || seenPage.has(page)) continue;
    // Fallback extraction stamps unsplit PDFs as page 1 — only trust p.1 with a named section.
    if (page === 1 && !row.pdfSection) continue;
    const rowKey = datasheetUrlKey(row.url || "");
    const sameDoc =
      rowKey === docKey ||
      (mpn && rowKey && datasheetUrlMatchesPart(row.url, mpn) && datasheetUrlKey(refineDatasheetUrlForPart(mpn, row.url)) === docKey);
    // Family chunks of the SAME document are fine; other documents never get a page link.
    if (!sameDoc) continue;
    seenPage.add(page);
    const section = cleanSectionName(row.pdfSection);
    const label = `${mpn || "Datasheet"} datasheet — ${section ? `${section}, ` : ""}page ${page}`;
    out.push(`[${label}](${sanitizeCitationUrl(datasheetUrl)}#page=${page})`);
    if (out.length >= max) break;
  }
  return out;
}

/** Append section links directly under the part's datasheet link inside ## Datasheet. */
export function appendDatasheetSectionLinks(markdown = "", sectionLinks = []) {
  const text = String(markdown || "");
  if (!sectionLinks.length) return text;
  const fresh = sectionLinks.filter((l) => !text.includes(l.match(/\]\(([^)]+)\)/)?.[1] || "\u0000"));
  if (!fresh.length) return text;
  const block = fresh.join("\n\n");
  if (/^#{1,3}\s*Datasheet\b/im.test(text)) {
    return text.replace(
      /(^#{1,3}\s*Datasheet[^\n]*\n[\s\S]*?)(?=\n#{1,3}\s+\S|\s*$)/im,
      (section) => `${section.trimEnd()}\n\n${block}`
    );
  }
  return `${text}\n\n## Datasheet\n\n${block}`.trim();
}

/**
 * Probe every distinct datasheet PDF in evidence (same fetch path as the viewer).
 * Broken URLs are replaced by a reachable alternative for the same part
 * (ST resource slug, registry mapping) or cleared, so no answer links to a 404.
 * Timeouts/network errors leave the URL untouched.
 */
export async function ensureReachableDatasheetUrls(searchResults = [], { parts = [], maxProbes = 6 } = {}) {
  const rows = Array.isArray(searchResults) ? searchResults : [];
  const { probeDatasheetUrl } = await import("../../../server/datasheetViewRoute.js");
  const { stComResourceDatasheetUrlFromPart } = await import("./rochesterDatasheetUrl.js");

  const byKey = new Map();
  for (const row of rows) {
    const url = sanitizeCitationUrl(row?.url || row?.link || "");
    if (!url || !isDirectDatasheetPdfUrl(url)) continue;
    const key = url.toLowerCase();
    if (!byKey.has(key)) byKey.set(key, { url, part: row.listProductMpn || row.metadata?.productName || "" });
  }
  const targets = [...byKey.values()].slice(0, maxProbes);
  if (!targets.length) return rows;

  const resolved = new Map();
  await Promise.all(
    targets.map(async ({ url, part }) => {
      const probe = await probeDatasheetUrl(url);
      if (probe.status !== "broken") {
        resolved.set(url.toLowerCase(), { url: probe.status === "ok" ? sanitizeCitationUrl(probe.url) : url });
        return;
      }
      // Alternatives must belong to the SAME part as the broken row; turn-level
      // hints are used only when the row itself names no part.
      const hints = (part ? [part] : parts).filter(Boolean);
      const alternatives = [
        ...new Set(
          hints.flatMap((p) => [stComResourceDatasheetUrlFromPart(p), lookupTestpackDatasheetUrl(p)])
            .map((u) => sanitizeCitationUrl(u || ""))
            .filter((u) => u && u.toLowerCase() !== url.toLowerCase())
        ),
      ];
      for (const alt of alternatives) {
        const altProbe = await probeDatasheetUrl(alt);
        if (altProbe.status === "ok") {
          resolved.set(url.toLowerCase(), { url: sanitizeCitationUrl(altProbe.url), replacedFrom: url });
          return;
        }
      }
      resolved.set(url.toLowerCase(), { broken: true, reason: probe.reason });
    })
  );

  return rows.map((row) => {
    const url = sanitizeCitationUrl(row?.url || row?.link || "");
    const hit = url ? resolved.get(url.toLowerCase()) : null;
    if (!hit) return row;
    if (hit.broken) {
      console.warn("[Rochester datasheet] unreachable PDF removed from evidence", JSON.stringify({ url, reason: hit.reason }));
      return { ...row, url: "", officialTechnicalPdf: false, datasheetUnreachable: true };
    }
    if (hit.url && hit.url !== url) return { ...row, url: hit.url };
    return row;
  });
}
