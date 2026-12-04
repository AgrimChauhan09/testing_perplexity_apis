/**
 * Turn hollow "Datasheet – PART" lines into verified markdown PDF links (testpack + REI widen).
 */
import { sanitizeCitationUrl } from "./rochesterDatasheetUrl.js";
import { lookupTestpackDatasheetUrl, resolveTestpackDatasheetForPart } from "../../../server/testpackDatasheetRegistry.js";
import {
  extractPartCandidates,
  extractRequestedCatalogPart,
  isPartLikeToken,
  normalizePartKey,
} from "../../../server/partNumbers.js";
import {
  isComparisonOrPluralReferenceQuery,
  isComparisonSummaryRequest,
  resolveComparisonPairFromThread,
} from "../../../server/conversationEntities.js";
import {
  classifyRochesterUserTurn,
  isExplicitTopicSwitchRequest,
} from "../intent/rochesterConversationalIntent.js";
import { isEngineeringSpecNumericTurn } from "../intent/rochesterProductMemory.js";

export function resolvePartHintForDatasheet({
  topicHint = "",
  userQuery = "",
  conversationState = null,
  searchResults = null,
} = {}) {
  const fromState =
    conversationState?.partNumbers?.[0] || conversationState?.priorRecommendedMpns?.[0] || "";
  const fromRetrieval = [];
  if (Array.isArray(searchResults) && searchResults.length) {
    const counts = new Map();
    for (const row of searchResults) {
      const mpn = String(row.listProductMpn || "").trim();
      if (!mpn) continue;
      counts.set(mpn, (counts.get(mpn) || 0) + 1);
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (top) fromRetrieval.push(top);
  }
  const hints = [
    ...fromRetrieval,
    String(topicHint || "").trim(),
    fromState,
    extractPartCandidates(String(userQuery || ""), { max: 1 })[0],
  ].filter(Boolean);
  const resolved = resolveTestpackDatasheetForPart(...hints);
  if (resolved?.part) return resolved;
  const longest = [...hints].sort((a, b) => String(b).length - String(a).length)[0];
  return longest ? { part: longest, url: lookupTestpackDatasheetUrl(longest) } : null;
}

/** Inject or replace datasheet prose with [label](pdfUrl). */
export function applyVerifiedDatasheetMarkdown(out = "", part = "", pdfUrl = "") {
  let text = String(out || "").trim();
  const mpn = String(part || "").trim();
  const url = sanitizeCitationUrl(String(pdfUrl || "").trim());
  if (!text || !mpn || !url || !/^https?:\/\//i.test(url)) return text;

  const label = `${mpn} datasheet (PDF)`;
  const linkMd = `[${label}](${url})`;

  // The model can cite an ST PDF while the catalogue carries Rochester's
  // Widen PDF. Keep one canonical link for the part instead of showing both.
  text = text.replace(
    /^#{1,3}\s*Datasheet[^\n]*\n[\s\S]*?(?=\n#{1,3}\s+\S|\n*$)/i,
    "## Datasheet\n\n" + linkMd
  );
  text = text
    .split("\n")
    .filter((line) => {
      const isDatasheetLink =
        /\[[^\]]*(?:datasheet|PDF)[^\]]*\]\(https?:\/\/[^)]+\)/i.test(line);
      return !isDatasheetLink || line.includes(url);
    })
    .join("\n")
    .trim();

  text = text.replace(
    /\[([^\]]*(?:datasheet|PDF)[^\]]*)\]\(\s*\)/gi,
    linkMd
  );
  text = text.replace(/^\s*(?:\*\*)?Datasheet\s*\(PDF\)(?:\*\*)?\s*$/gim, linkMd);
  text = text.replace(
    /^#{0,3}\s*\*{0,2}Datasheet\s*[–—-]\s*[^\n*]+?\*{0,2}\s*$/gim,
    linkMd
  );
  text = text.replace(
    /^\s*\*{0,2}Datasheet\s*[–—-]\s*[^\n*]+?\*{0,2}\s*$/gim,
    linkMd
  );

  if (text.includes(url)) return text;

  if (/##\s*Datasheet/i.test(text)) {
    text = text.replace(
      /(##\s*Datasheet[^\n]*\n)([\s\S]*?)(?=\n##\s|\n*$)/i,
      (_, head, body) => {
        if (/\]\(https?:\/\//i.test(body)) return `${head}${body}`;
        return `${head}${linkMd}\n`;
      }
    );
    if (!text.includes(url)) {
      text += `\n\n${linkMd}`;
    }
    return text.trim();
  }

  return `${text}\n\n## Datasheet\n\n${linkMd}`.trim();
}

export function stripDatasheetSections(text = "") {
  return String(text || "")
    .replace(/\n#{1,3}\s*Datasheet\b[\s\S]*?(?=\n#{1,3}\s+\S|\s*$)/gi, "")
    .replace(/\n\[[^\]]*(?:datasheet|PDF)[^\]]*\]\(https?:\/\/[^)]+\)\s*/gi, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Datasheet blocks belong on part / comparison / explicit-PDF turns only —
 * not greetings, acknowledgements, or "discuss another topic".
 */
export function shouldAttachRochesterDatasheet(userQuery = "", options = {}) {
  const q = String(userQuery || "").trim();
  if (!q) return false;
  if (isExplicitTopicSwitchRequest(q)) return false;
  const conv = classifyRochesterUserTurn(q, options.messages || []);
  if (conv.skipRetrieval) return false;

  if (/\b(datasheet|data\s*sheet|\bpdf\b)\b/i.test(q)) return true;
  if (extractRequestedCatalogPart(q) || extractPartCandidates(q, { max: 1 }).length) return true;

  const comparison = resolveComparisonPairFromThread(options.messages || [], q);
  if (
    (isComparisonOrPluralReferenceQuery(q) || isComparisonSummaryRequest(q)) &&
    comparison.pair.length >= 2
  ) {
    return true;
  }

  if (
    /\b(find|recommend|suggest|looking for|need)\b/i.test(q) &&
    /\b(ldo|regulator|mosfet|mcu|microcontroller|op-?amp|amplifier)\b/i.test(q)
  ) {
    return true;
  }

  const hint = String(options.topicHint || "").trim();
  if (hint && isPartLikeToken(hint) && isEngineeringSpecNumericTurn(q)) return true;
  if (
    hint &&
    isPartLikeToken(hint) &&
    /\b(tell me more|more (?:information|details)|overview|spec(?:s|ification)?s?|pinout|package)\b/i.test(q)
  ) {
    return true;
  }
  return false;
}

export function datasheetPartsForTurn(userQuery = "", options = {}) {
  const q = String(userQuery || "").trim();
  const comparison = resolveComparisonPairFromThread(options.messages || [], q);
  if (
    (isComparisonOrPluralReferenceQuery(q) || isComparisonSummaryRequest(q)) &&
    comparison.pair.length >= 2
  ) {
    return comparison.pair.slice(0, 4);
  }
  const named = extractPartCandidates(q, { max: 2 });
  if (named.length) return named;
  const resolved = resolvePartHintForDatasheet({
    topicHint: options.topicHint,
    userQuery: q,
    conversationState: options.conversationState,
    searchResults: options.searchResults,
  });
  return resolved?.part ? [resolved.part] : [];
}

function stripStrayDatasheetPdfLinks(text = "") {
  return String(text || "")
    .replace(/^\s*\[[^\]]*(?:datasheet|PDF)[^\]]*\]\(https?:\/\/[^)]+\)\s*$/gim, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * One ## Datasheet block and one link per unique PDF URL (injection can run twice on follow-ups).
 */
export function consolidateDatasheetMarkdown(text = "") {
  const raw = String(text || "");
  const linkRe = /\[[^\]]*(?:datasheet|PDF)[^\]]*\]\((https?:\/\/[^)\s]+)\)/gi;
  const links = [];
  const seenUrl = new Set();
  let match;
  while ((match = linkRe.exec(raw))) {
    const full = match[0];
    // Compare the normalized document URL (Widen view vs download forms of the
    // same PDF are one document); keep #page anchors distinct.
    const hashAt = match[1].indexOf("#");
    const base = hashAt >= 0 ? match[1].slice(0, hashAt) : match[1];
    const fragment = hashAt >= 0 ? match[1].slice(hashAt) : "";
    const url = `${sanitizeCitationUrl(base) || base}${fragment}`;
    const key = url.toLowerCase();
    if (seenUrl.has(key)) continue;
    seenUrl.add(key);
    const label = full.match(/\[([^\]]+)\]/)?.[1] || "datasheet (PDF)";
    links.push(`[${label}](${url})`);
  }

  let body = raw
    .replace(/^#{1,3}\s*Datasheet[^\n]*\n[\s\S]*?(?=\n#{1,3}\s+\S|\n*$)/gim, "")
    .replace(/^#{1,3}\s*Datasheet[^\n]*\n?/gim, "");
  body = stripStrayDatasheetPdfLinks(body).replace(/\n{3,}/g, "\n\n").trim();

  if (!links.length) return body.trim();

  const block = `## Datasheet\n\n${links.join("\n\n")}`;
  if (!body) return block;
  return `${body}\n\n${block}`.trim();
}

export function applyVerifiedDatasheetsMarkdown(out = "", entries = []) {
  const links = [];
  const seenUrl = new Set();
  const seenPart = new Set();
  for (const entry of entries) {
    const mpn = String(entry?.part || "").trim();
    const url = sanitizeCitationUrl(String(entry?.url || "").trim());
    if (!mpn || !url || !/^https?:\/\//i.test(url)) continue;
    const partKey = normalizePartKey(mpn);
    const urlKey = url.toLowerCase();
    if (seenUrl.has(urlKey) || (partKey && seenPart.has(partKey))) continue;
    seenUrl.add(urlKey);
    if (partKey) seenPart.add(partKey);
    links.push(`[${mpn} datasheet (PDF)](${url})`);
  }
  if (!links.length) return String(out || "").trim();
  return consolidateDatasheetMarkdown(`${out}\n\n${links.map((l) => l).join("\n")}`);
}
