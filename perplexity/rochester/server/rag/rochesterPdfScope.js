import { extractPartCandidates } from "../shared/partNumbers.js";

function parsePdfReference(value) {
  const input = String(value || "").trim().replace(/^["']|["']$/g, "");
  let url = "";
  let filename = input.split(/[/\\]/).at(-1);
  if (/^https?:\/\//i.test(input)) {
    try {
      const parsed = new URL(input);
      filename = decodeURIComponent(parsed.pathname.split("/").at(-1));
      url = parsed.origin + parsed.pathname;
    } catch {
      return null;
    }
  }
  if (!/^[^/\\\u0000-\u001f]{1,200}\.pdf$/i.test(filename)) return null;
  return { filename, url };
}

export function rochesterPdfScope(query, selected) {
  const text = String(query || "");
  const references = selected != null
    ? (Array.isArray(selected) ? selected : [selected])
    : [...text.matchAll(/https?:\/\/[^\s<>"'`]+\.pdf(?:[?#][^\s<>"'`]*)?|["'`]([^"'`\r\n]+\.pdf)["'`]|[\p{L}\p{N}_.-]+\.pdf\b/giu)]
      .map(([match, quoted]) => quoted || match);
  if (!references.length && selected == null) return null;
  const documents = [];
  for (const value of references) {
    const ref = parsePdfReference(value);
    if (ref && !documents.some((previous) => previous.url === ref.url &&
      previous.filename.toLowerCase() === ref.filename.toLowerCase())) documents.push(ref);
    if (documents.length === 4) break;
  }
  const explicitPage = /\b(?:pdf\s+)?page\s+(\d{1,5})\b/i.exec(text);
  if (documents.length === 1 && Number(explicitPage?.[1]) > 0) documents[0].page = Number(explicitPage[1]);
  return documents;
}

export function rochesterSpecTablePart(query) {
  const text = String(query || "");
  if (/\b(?:stock|pricing|price|quote|inventory|availability|lead time|MOQ)\b/i.test(text)) return "";
  const table = /\b(?:specification table|electrical characteristics|test conditions|guaranteed (?:limits?|min(?:imum)?s?|max(?:imum)?s?)|spec(?:ification)? limits?)\b/i;
  const values = /\b(?:typ(?:ical)?|min(?:imum)?|max(?:imum)?|values?|parameters?|limits?|table)\b/i;
  if (!table.test(text) || !values.test(text)) return "";
  // A table-only lookup is for "show the electrical characteristics table / limits of X".
  // A multi-item engineering question that merely says "with its test conditions" or
  // "guaranteed minimum" (EAS + VSD + trr/Qrr at 125°C + RθJA) lost every non-table fact
  // (Qrr, foldback note) and the verified-datasheet scope on this route.
  const words = text.trim().split(/\s+/).length;
  const asks = (text.match(/,|\band\b|\?/gi) || []).length;
  if (words > 18 || asks >= 3) return "";
  const parts = extractPartCandidates(text, { max: 2 });
  return parts.length === 1 ? parts[0] : "";
}
