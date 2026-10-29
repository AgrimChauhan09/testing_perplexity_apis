/**
 * Normalize extracted text without stripping specs/tables.
 */
const PAGE_NUM_LINE = /^\s*(?:page\s*)?\d+\s*(?:of\s*\d+)?\s*$/i;
const BARE_PAGE_NUM = /^\s*\d{1,4}\s*$/;

export function cleanPageText(text = "") {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  const out = [];
  const seenLines = new Map();

  for (let line of lines) {
    line = line.replace(/\u0000/g, "").replace(/\t/g, " ");
    line = line.replace(/[ \u00a0]+/g, " ").trimEnd();
    if (!line.trim()) {
      if (out.length && out[out.length - 1] !== "") out.push("");
      continue;
    }
    if (PAGE_NUM_LINE.test(line) || BARE_PAGE_NUM.test(line.trim())) continue;
    const key = line.trim().toLowerCase();
    const count = seenLines.get(key) || 0;
    if (count >= 3 && line.length < 120) continue;
    seenLines.set(key, count + 1);
    out.push(line);
  }

  let joined = out.join("\n");
  joined = joined.replace(/\n{3,}/g, "\n\n");
  joined = dedupeRepeatedBlocks(joined);
  return joined.trim();
}

function dedupeRepeatedBlocks(text) {
  const lines = text.split("\n");
  if (lines.length < 20) return text;
  const header = lines.slice(0, 3).join("\n").toLowerCase();
  const filtered = [];
  let repeatHeader = 0;
  for (const line of lines) {
    if (header && line.toLowerCase() === lines[0].toLowerCase() && filtered.length > 10) {
      repeatHeader += 1;
      if (repeatHeader > 2) continue;
    }
    filtered.push(line);
  }
  return filtered.join("\n");
}

export function cleanDocumentPages(pages = []) {
  return pages.map((p) => ({
    ...p,
    text: cleanPageText(p.text),
    charCount: cleanPageText(p.text).length,
  }));
}
