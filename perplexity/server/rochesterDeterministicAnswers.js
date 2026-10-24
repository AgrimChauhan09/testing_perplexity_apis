/**
 * Server-built Rochester answers for turns where two APIs + Groq routinely fail
 * (datasheet links, exact vs suffix match, empty markdown URLs).
 */
import { extractPartCandidates, normalizePartKey, partPrefixKey } from "./partNumbers.js";
import {
  datasheetUrlFromResult,
  formatDatasheetMarkdownSection,
  selectResultsForOfficialSources,
} from "./groundedAnswerFinalize.js";
import { fetchRochesterCatalogEvidence } from "./rochesterCatalog.js";
import { rochesterNoMatchGuidance } from "./rochesterAnswerValidate.js";

/** User wants the PDF only — not a full part brief or source dump. */
export function isRochesterDatasheetTurn(userQuery = "", topicHint = "") {
  const q = String(userQuery || "").trim();
  const part = String(topicHint || "").trim();
  if (!part) return false;
  if (/\b(datasheet|data\s*sheet|pdf)\b/i.test(q) && /\b(show|get|send|give|link|download|open|view)\b/i.test(q)) {
    return true;
  }
  if (/\b(show me\s+)?(its|the|their|this)\s+(datasheet|data\s*sheet|pdf)\b/i.test(q)) return true;
  if (/^(datasheet|data\s*sheet|pdf)\s*[\?.!]*$/i.test(q)) return true;
  return false;
}

/** "Do you have X?" / stock check on a named OPN — answer from catalogue, not Groq prose. */
export function isRochesterCatalogLookupQuery(userQuery = "") {
  const q = String(userQuery || "").trim();
  const [part] = extractPartCandidates(q, { max: 1 });
  if (!part || q.length > 160) return false;
  if (isRochesterDatasheetTurn(q, part)) return false;
  if (/\b(compare|versus|vs\.?|difference between)\b/i.test(q)) return false;
  return (
    /\b(do you have|have you got|do you carry|do you list|do you stock|in stock|available)\b/i.test(q) ||
    (/^\s*(have|got)\s+/i.test(q) && part.length >= 8)
  );
}

export function pickBestDatasheetUrl(results = [], part = "") {
  const hint = String(part || "").trim();
  const pool = hint
    ? selectResultsForOfficialSources(results, { topicHint: hint, query: `${hint} datasheet` })
    : results;
  const prefix = hint ? partPrefixKey(hint) : "";

  for (const item of pool) {
    const url = datasheetUrlFromResult(item);
    if (!url) continue;
    if (!hint) return { url, title: item.title || `${hint} datasheet (PDF)` };
    const blob = normalizePartKey(`${item.title || ""} ${item.url || ""} ${item.snippet || ""}`);
    if (blob.includes(prefix)) return { url, title: item.title || `${hint} datasheet (PDF)` };
  }
  return null;
}

export function pickCatalogPageUrl(results = [], part = "") {
  const hint = String(part || "").trim();
  const pool = hint
    ? selectResultsForOfficialSources(results, { topicHint: hint, query: hint })
    : results;
  const prefix = hint ? partPrefixKey(hint) : "";

  for (const item of pool) {
    if (!(item.officialCatalogRecord || item.sourceType === "catalog")) continue;
    const url = String(item.url || item.link || "").trim();
    if (!url || !/^https?:\/\//i.test(url)) continue;
    if (!hint) return url;
    const blob = normalizePartKey(`${item.title || ""} ${url} ${item.snippet || ""}`);
    if (blob.includes(prefix)) return url;
  }
  return "";
}

function listedPartFromCatalogItem(item = {}, fallback = "") {
  const blob = `${item.title || ""}\n${item.snippet || ""}`;
  const fromSnippet = /Manufacturer OPN:\s*([^\n]+)/i.exec(blob)?.[1]?.trim();
  if (fromSnippet) return fromSnippet;
  const [fromTitle] = extractPartCandidates(item.title || "", { max: 1 });
  return fromTitle || fallback;
}

export function resolveCatalogMatchForRequest(results = [], requestedPart = "") {
  const req = String(requestedPart || "").trim();
  const reqKey = normalizePartKey(req);
  if (!reqKey) return { exact: false, listedPart: "", pageUrl: "", pdfUrl: "" };

  const catalogRows = (Array.isArray(results) ? results : []).filter(
    (item) => item?.officialCatalogRecord || item?.sourceType === "catalog"
  );

  let best = null;
  let bestListed = "";
  let exact = false;

  for (const item of catalogRows) {
    const listed = listedPartFromCatalogItem(item, req);
    const listedKey = normalizePartKey(listed);
    if (listedKey === reqKey) {
      best = item;
      bestListed = listed;
      exact = true;
      break;
    }
    if (!best) {
      best = item;
      bestListed = listed;
    }
  }

  if (!best) {
    return { exact: false, listedPart: "", pageUrl: "", pdfUrl: "" };
  }

  const pageUrl = String(best.url || best.link || "").trim();
  const pdf = pickBestDatasheetUrl(results, bestListed || req);
  return {
    exact,
    listedPart: bestListed,
    pageUrl: /^https?:\/\//i.test(pageUrl) ? pageUrl : "",
    pdfUrl: pdf?.url || "",
  };
}

/** Catalogue + widen search when the current result set has no usable PDF yet. */
export async function ensureDatasheetEvidence(results = [], part = "", clientConfig = {}) {
  const hint = String(part || "").trim();
  let merged = Array.isArray(results) ? [...results] : [];
  if (hint && !pickBestDatasheetUrl(merged, hint) && clientConfig?.catalog?.type === "salesforce-commerce") {
    const catalog = await fetchRochesterCatalogEvidence({ query: hint, clientConfig }).catch(() => []);
    if (catalog.length) merged = [...catalog, ...merged];
  }
  return merged;
}

/** Datasheet turn: PDF section only when verified; otherwise short prose — no empty ## Datasheet. */
export function buildRochesterDatasheetAnswer(results = [], part = "") {
  const mpn = String(part || "").trim();
  const pdf = pickBestDatasheetUrl(results, mpn);
  const ds = formatDatasheetMarkdownSection(mpn, pdf?.url);
  if (ds) return ds;

  const page = pickCatalogPageUrl(results, mpn);
  if (page) {
    return (
      `We don't have a datasheet PDF linked for **${mpn}** in our catalogue. ` +
      `Check the [${mpn} product page](${page}) for published specs, or [contact Rochester](https://www.rocelec.com/contact-us) if you need documentation for an order.`
    );
  }
  return (
    `We couldn't match **${mpn}** to a catalogue line with a datasheet PDF. ` +
    `Verify the OPN or [contact Rochester](https://www.rocelec.com/contact-us).`
  );
}

/** "Do you have X?" — exact match vs closest suffix match, no contradictory Yes/No. */
export function buildRochesterPartAvailabilityAnswer(results = [], requestedPart = "") {
  const req = String(requestedPart || "").trim();
  const match = resolveCatalogMatchForRequest(results, req);

  if (!match.listedPart) {
    return rochesterNoMatchGuidance(req);
  }

  if (match.exact) {
    const lines = [`Yes — we list **${match.listedPart}**.`];
    if (match.pageUrl) {
      lines.push("", `[${match.listedPart} – Rochester Electronics](${match.pageUrl})`);
    }
    const ds = formatDatasheetMarkdownSection(match.listedPart, match.pdfUrl);
    if (ds) lines.push("", ds);
    return lines.join("\n").trim();
  }

  const lines = [
    `We do **not** list **${req}** exactly.`,
    "",
    `The closest catalogue match is **${match.listedPart}** (suffix or packaging may differ from what you entered — confirm before ordering).`,
  ];
  if (match.pageUrl) {
    lines.push("", `[${match.listedPart} – Rochester Electronics](${match.pageUrl})`);
  }
  const ds = formatDatasheetMarkdownSection(match.listedPart, match.pdfUrl);
  if (ds) lines.push("", ds);
  lines.push(
    "",
    "If you meant a different suffix, share the full manufacturer OPN or a datasheet scan and I can check again."
  );
  return lines.join("\n").trim();
}
