/**
 * Normalize extracted text without stripping specs/tables.
 */
const PAGE_NUM_LINE = /^\s*(?:page\s*)?\d+\s*(?:of\s*\d+)?\s*$/i;
const BARE_PAGE_NUM = /^\s*\d{1,4}\s*$/;

/** Lines within this many non-empty lines of the page top/bottom are header/footer zone. */
const PAGE_EDGE_LINES = 3;

/** Reconstructed table row ("Flash (Kbytes) | 256") — never treat as boilerplate. */
function isTableRowLine(line = "") {
  return / \| /.test(line);
}

export function cleanPageText(text = "") {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  const out = [];
  const seenLines = new Map();
  // Bare numbers are page numbers ONLY in the header/footer zone. Elsewhere a
  // line like "6", "14" or "2" is a table cell (Table 2 "General-purpose | 6",
  // ADC channel counts) and dropping it silently deleted datasheet values.
  const nonEmpty = lines.map((l, i) => (l.trim() ? i : -1)).filter((i) => i >= 0);
  const edge = new Set([...nonEmpty.slice(0, PAGE_EDGE_LINES), ...nonEmpty.slice(-PAGE_EDGE_LINES)]);

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    line = line.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\t/g, " ");
    line = line.replace(/[ \u00a0]+/g, " ").trimEnd();
    if (!line.trim()) {
      if (out.length && out[out.length - 1] !== "") out.push("");
      continue;
    }
    if (edge.has(i) && (PAGE_NUM_LINE.test(line) || BARE_PAGE_NUM.test(line.trim()))) continue;
    if (/^\s*page\s+\d+(?:\s+of\s+\d+)?\s*$/i.test(line)) continue;
    const key = line.trim().toLowerCase();
    const count = seenLines.get(key) || 0;
    // Repeated short lines are running headers; identical table rows
    // ("Number of channels | 2", "- | - | 3.6 | V") are real data.
    if (count >= 3 && line.length < 120 && !isTableRowLine(line)) continue;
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
