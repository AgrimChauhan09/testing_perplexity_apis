import { citationDomains, isAllowedDomain } from "../../../server/clientConfig.js";
import { fetchHeadersForUrl } from "../../../server/datasheetViewRoute.js";
import { widenDatasheetFetchCandidates } from "../../../server/common/answerHelpers.js";
import { refineDatasheetUrlForPart } from "../answer/rochesterDatasheetUrl.js";
import { loadRochesterCommerceRecord } from "../commerce/rochesterCommerceRecord.js";
import { resolveSerperApiKey, resolveSerperSearchUrl } from "../shared/llmProviderConfig.js";
import { normalizePartKey } from "../shared/partNumbers.js";
import { serperOrganicSearch } from "../shared/serperSearch.js";
import { createTtlCache } from "../shared/ttlCache.js";
import { extractPdfBytes } from "../../pipeline/src/rag/extractPdf.js";
import { chunkSections } from "../../pipeline/src/rag/chunkDocument.js";
import { sectionsFromOutline } from "../../pipeline/src/rag/v2/outlineSections.js";
import { lightweightRerank } from "../../pipeline/src/rag/milvus/searchMilvus.js";

const MAX_PDF_BYTES = 12 * 1024 * 1024;
const PDF_TIMEOUT_MS = 6_000;
const MAX_PDF_PAGES = 150;
const pdfCache = createTtlCache({ ttlMs: 15 * 60_000, maxEntries: 16 });

function approvedUrl(input, domains) {
  try {
    const url = new URL(input);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      isAllowedDomain(url.href, domains) ? url : null;
  } catch {
    return null;
  }
}

async function loadPdf(url, domains) {
  const signal = AbortSignal.timeout(PDF_TIMEOUT_MS);
  let target = url;
  for (let redirects = 0; redirects < 4; redirects++) {
    const allowed = approvedUrl(target, domains);
    if (!allowed) return null;
    const response = await fetch(allowed.href, {
      headers: fetchHeadersForUrl(allowed.href), redirect: "manual", signal,
    });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      target = new URL(location, allowed).href;
      continue;
    }
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_PDF_BYTES) {
      await response.body?.cancel();
      return null;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_PDF_BYTES) return null;
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const body = Buffer.concat(chunks, size);
    if (!body.subarray(0, 1024).includes(Buffer.from("%PDF-"))) return null;
    const document = await extractPdfBytes(body, { maxPages: MAX_PDF_PAGES });
    allowed.hash = "";
    return { ...document, url: allowed.href };
  }
  return null;
}

function documentsPart(pages, part) {
  const key = normalizePartKey(part);
  // Use intact part tokens from the document's front matter and ordering
  // information. A package suffix is allowed, but a different base is not.
  return pages.slice(0, 6).some(({ text }) => (text.match(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g) || []).some((token) => {
    const candidate = normalizePartKey(token);
    return candidate === key || (candidate.startsWith(key) && /^[a-z][a-z0-9]{0,5}$/i.test(candidate.slice(key.length)));
  }));
}

async function lookupPdfUrls(part, config, domains) {
  const readEnv = (key) => process.env[key] || "";
  const apiKey = resolveSerperApiKey(readEnv, process.env);
  const [hits, record] = await Promise.all([
    apiKey ? serperOrganicSearch({
      q: `"${part}" datasheet filetype:pdf (${domains.map((host) => `site:${host}`).join(" OR ")})`,
      apiKey, searchUrl: resolveSerperSearchUrl(readEnv, process.env), domains, maxResults: 6, timeoutMs: 4_000,
    }).catch(() => []) : [],
    loadRochesterCommerceRecord({ partNumber: part, clientConfig: config, timeoutMs: 3_500 }).catch(() => null),
  ]);
  // Some manufacturer PDF links redirect from an extensionless publication URL.
  const urls = hits.map((hit) => hit.url);
  const catalog = refineDatasheetUrlForPart(part, record?.datasheetUrl || "");
  // TI publishes some variants under the base-device symlink. Try both
  // spellings and accept either only if the PDF itself documents the variant.
  const key = normalizePartKey(part);
  const ti = /^(?:TIS|TI|Texas Instruments(?: Incorporated)?)$/i.test(record?.manufacturer?.trim() || "")
    ? [...new Set([key, key.replace(/(\d)[a-z]$/i, "$1")])].map((slug) => `https://www.ti.com/lit/ds/symlink/${slug}.pdf`)
    : [];
  const candidates = [...ti, ...urls.slice(0, 2), catalog];
  return [...new Set(candidates.map((url) => approvedUrl(url, domains)?.href).filter(Boolean))];
}

/** Read actual PDF rows when the index has no evidence for the question. */
export async function searchLiveRochesterSpecTables(query, { part, pdf, topK = 8, config }) {
  const domains = citationDomains(config);
  const urls = pdf?.url
    ? [approvedUrl(pdf.url, domains)?.href].filter(Boolean)
    : part ? await lookupPdfUrls(part, config, domains) : [];
  const results = await Promise.all(urls.map(async (url) => {
    const document = await pdfCache.resolve(url, async () => {
      const candidates = isAllowedDomain(url, config.documentDomains)
        ? [...new Set([url, ...widenDatasheetFetchCandidates(url)])].slice(0, 2)
        : [url];
      const fetched = await Promise.all(candidates.map((candidate) => loadPdf(candidate, domains).catch(() => null)))
        .then((docs) => docs.find(Boolean));
      if (!fetched) throw new Error("No readable PDF");
      return fetched;
    }).catch(() => null);
    if (!document || (part && !documentsPart(document.pages, part))) return [];
    const sections = sectionsFromOutline(document.pages, document.outline);
    const { chunks } = chunkSections(sections, { documentId: url });
    const tableRows = chunks.filter(({ text, metadata }) => metadata.isTable &&
      /\b(?:min(?:imum)?|typ(?:ical)?|max(?:imum)?)\.?\s*(?:\||$)/im.test(text) &&
      (!pdf?.page || metadata.page <= pdf.page && (metadata.pageEnd ?? metadata.page) >= pdf.page));
    const footnotes = [...new Set(document.pages.flatMap(({ text }) =>
      text.split("\n").filter((line) => /^[†‡*]?\s*full range is\b/i.test(line))))];
    return lightweightRerank(query, tableRows.map(({ text, metadata }) => ({
      text, is_table: true, section_path: metadata.sectionPath || metadata.section,
      page: metadata.page, datasheet_url: document.url,
    })), topK).map((row, index) => ({
      text: index === 0 && footnotes.length === 1 ? `${row.text}\n\n${footnotes[0]}` : row.text,
      page: row.page, section: row.section_path, datasheet: document.url,
    }));
  }));
  // Keep a single verified PDF for a named-part answer so revisions and
  // supply-condition tables are never mixed across candidate sources.
  return results.find((rows) => rows.length) || [];
}
