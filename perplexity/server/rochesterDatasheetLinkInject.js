/**
 * Turn hollow "Datasheet – PART" lines into verified markdown PDF links (testpack + REI widen).
 */
import { sanitizeCitationUrl } from "./rochesterDatasheetUrl.js";
import { lookupTestpackDatasheetUrl, resolveTestpackDatasheetForPart } from "./testpackDatasheetRegistry.js";
import { extractPartCandidates } from "./partNumbers.js";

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
