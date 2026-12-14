/** Clean Groq grounded answers (Search API + synthesis) — not Sonar footnotes. */
import { naturalizeAssistantVoice } from "./assistantVoice.js";
import { extractLastComparisonSummary } from "./conversationEntities.js";

/** Groq OSS models sometimes emit planning text before the user-facing answer. */
export function stripModelReasoningLeak(text = "") {
  let out = String(text || "").trim();
  if (!out) return out;

  const planningRe =
    /We need to answer based on the provided|The user asks:|Let's craft answer|We must not add|This is about support for|The instruction:|Provide bullet points summarizing|Use no raw URLs\. Provide answer/i;
  if (!planningRe.test(out)) return out;

  const craftSplit = out.split(/Let's craft answer\.?\s*/i);
  if (craftSplit.length > 1) {
    out = craftSplit[craftSplit.length - 1].trim();
  }

  out = out.replace(/^Yes\.\s*Yes\.\s*/i, "Yes. ");

  if (/^We need to answer/i.test(out)) {
    const start = out.search(
      /\n\n(?:Yes[.—] |Rochester Electronics|Here is |Here are |I couldn't find|For a |The [A-Z])/
    );
    if (start > 0) out = out.slice(start).trim();
  }

  const inlineStart = out.search(
    /(?:^|\n)(Yes[.—] |Rochester Electronics can|Rochester Electronics specializes|I couldn't find this information)/
  );
  if (inlineStart > 40 && planningRe.test(out.slice(0, inlineStart))) {
    out = out.slice(inlineStart).trim();
  }

  return out.trim();
}

export function sanitizeGroundedAnswerText(text = "", options = {}) {
  let out = stripModelReasoningLeak(String(text));
  out = out.replace(/【\d+†[^】]*】/g, "");
  out = out.replace(/【[^】]*】/g, "");
  out = out.replace(/\s*†L\d+(?:-L\d+)?/gi, "");
  out = out.replace(/[ \t]+\|/g, " |");
  out = out.replace(/\|\s*†[^\n|]*/g, "|");
  out = normalizeAssistantHtml(out);
  if (!options.parametricResearch) {
    out = promoteParameterSpecTablesToBullets(out);
  }
  out = cleanFormattingArtifacts(out);
  out = dropHollowMarkdownTableColumns(out);
  out = pruneHollowSpecTableRows(out);
  out = sanitizeMarkdownLinkLabels(out);
  if (options.comparisonSummary) {
    out = finalizeComparisonSummaryText(out, options.messages);
  }
  if (!options.parametricResearch) {
    out = flattenRochesterResearchHeadings(out);
  }
  if (options.parametricResearch) {
    out = out.replace(/\\?\[[\s\S]*?\\?\]/g, (block) =>
      block
        .replace(/\\?\[|\\?\]/g, "")
        .replace(/\\text\{([^}]*)\}/gi, "$1")
        .replace(/\\times/gi, " x ")
        .replace(/[{}\\]/g, "")
        .trim()
    );
  }
  out = out.replace(/\n{3,}/g, "\n\n");
  out = naturalizeAssistantVoice(out);
  return out.trim();
}

/** Remove UI artifacts like ,,,,, and ........ without breaking 3.3 V or -40°C. */
export function cleanFormattingArtifacts(text = "") {
  let out = String(text || "");
  out = out.replace(/^[\s,.]{4,}$/gm, "");
  out = out.replace(/(?<![0-9]),{3,}(?![0-9])/g, ",");
  out = out.replace(/(?<!\d)\.{5,}(?!\d)/g, "...");
  out = out.replace(/(\bNot found[^.\n]{0,120}\.)(\s*\1)+/gi, "$1");
  out = out.replace(/\n(\|\s*[-:]+\s*\|)+\n/g, "\n");
  out = out.replace(/\\n/g, "\n");
  out = out.replace(/\\"/g, '"');
  return out;
}

/** Perplexity-style part briefs — opening paragraph, no "Introduction" / "Technical overview" headings. */
export function flattenRochesterResearchHeadings(text = "") {
  let out = String(text || "");
  out = out.replace(/^\*\*Introduction\*\*\s*\n+/gim, "");
  out = out.replace(/^#{1,3}\s*Introduction\s*\n+/gim, "");
  out = out.replace(/^#{1,3}\s*Technical overview(?:\s*[—–-]\s*[^\n]+)?\s*\n+/gim, "");
  out = out.replace(/^\*\*Technical overview\*\*\s*\n+/gim, "");
  out = out.replace(/^#{1,3}\s*Operating\s*\/\s*electrical context\s*\n+/gim, "");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

const SUBSCRIPT_DIGITS = "₀₁₂₃₄₅₆₇₈₉";

/** Convert model HTML sub/sup and stray tags to plain technical notation. */
export function normalizeAssistantHtml(text = "") {
  let out = String(text || "");
  out = out.replace(/t\s*<sub>([^<]+)<\/sub>/gi, (_, s) => `t_${String(s).trim()}`);
  out = out.replace(/<sub>([^<]+)<\/sub>/gi, (_, s) => {
    const inner = String(s).trim();
    if (/^\d+$/.test(inner)) {
      return inner
        .split("")
        .map((d) => SUBSCRIPT_DIGITS[Number(d)] ?? d)
        .join("");
    }
    return inner;
  });
  out = out.replace(/<sup>([^<]+)<\/sup>/gi, (_, s) => String(s).trim());
  out = out.replace(/<\/?(?:em|strong|span|br)\b[^>]*>/gi, "");
  return out;
}

const HOLLOW_SPEC_CELL =
  /not found|retrieved datasheet|not specified in the excerpt|available datasheet evidence|could not find|insufficient evidence|not listed in available|not in the documentation on hand/i;

function isTableSep(line = "") {
  const t = String(line || "").trim();
  return /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(t);
}

function isTableLine(line = "") {
  const t = String(line || "").trim();
  if (!t.includes("|")) return false;
  return t.startsWith("|") || isTableSep(t);
}

/** Drop placeholder spec-table rows and empty Key specifications tables. */
export function pruneHollowSpecTableRows(text = "") {
  const lines = String(text || "").split("\n");
  const out = [];
  let inKeySpecs = false;
  let tableBuffer = [];
  let tableHeaderSeen = false;

  const flushTable = () => {
    if (!tableBuffer.length) return;
    const kept = [];
    for (const line of tableBuffer) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("|")) {
        kept.push(line);
        continue;
      }
      if (/^\|\s*[-:]+\s*\|/.test(trimmed)) {
        kept.push(line);
        continue;
      }
      if (!tableHeaderSeen) {
        tableHeaderSeen = true;
        kept.push(line);
        continue;
      }
      const cells = trimmed
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((c) => c.trim());
      const valueCol = cells[1] || "";
      if (HOLLOW_SPEC_CELL.test(valueCol)) continue;
      if (/^[-—–\s]*$/.test(valueCol)) continue;
      kept.push(line);
    }
    const dataRows = kept.filter(
      (l) => l.trim().startsWith("|") && !/^\|\s*[-:]+\s*\|/.test(l.trim()) && !/parameter/i.test(l)
    );
    if (inKeySpecs && dataRows.length === 0) {
      tableBuffer = [];
      tableHeaderSeen = false;
      return;
    }
    out.push(...kept);
    tableBuffer = [];
    tableHeaderSeen = false;
  };

  for (const line of lines) {
    if (/^#{1,3}\s*Key specifications\b/i.test(line.trim())) {
      flushTable();
      inKeySpecs = true;
      out.push(line);
      continue;
    }
    if (inKeySpecs && /^#{1,3}\s+\S/.test(line.trim()) && !/^#{1,3}\s*Key specifications\b/i.test(line.trim())) {
      flushTable();
      inKeySpecs = false;
      out.push(line);
      continue;
    }
    if (inKeySpecs && isTableLine(line)) {
      tableBuffer.push(line);
      continue;
    }
    if (tableBuffer.length) flushTable();
    inKeySpecs = inKeySpecs && !/^#{1,3}\s+\S/.test(line.trim());
    out.push(line);
  }
  if (tableBuffer.length) flushTable();
  return out.join("\n");
}

function parseMarkdownTableCells(line = "") {
  const t = String(line || "").trim();
  const cleaned = t.replace(/^\|/, "").replace(/\|$/, "");
  return cleaned.split("|").map((c) => c.trim().replace(/\\\|/g, "|"));
}

function formatMarkdownTableRow(cells = []) {
  return `| ${cells.map((c) => String(c ?? "").trim()).join(" | ")} |`;
}

// Bracketed citation markers ("[3]") are hollow; plain numbers are data. "\[?\d+\]?"
// also matched "80" / "20", and the stock table lost its whole "In stock" column.
const HOLLOW_TABLE_CELL =
  /^(?:\/|-|—|–|\.|n\/?a|n\.a\.|not available|\[\d+\]|)$/i;
const CITATION_COL_HEADER =
  /^(source|sources|citation|citations|ref\.?|refs\.?|reference|references)$/i;

/** Drop Source/citation columns and any column whose data cells are all placeholders. */
export function dropHollowMarkdownTableColumns(text = "") {
  const lines = String(text || "").split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isTableLine(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const block = [line, lines[i + 1]];
      i += 2;
      while (i < lines.length && isTableLine(lines[i]) && !isTableSep(lines[i])) {
        block.push(lines[i]);
        i += 1;
      }
      out.push(...rewriteTableDropHollowColumns(block));
      continue;
    }
    out.push(line);
    i += 1;
  }
  return out.join("\n");
}

function rewriteTableDropHollowColumns(block = []) {
  if (block.length < 2) return block;
  const header = parseMarkdownTableCells(block[0]);
  const dataRows = block.slice(2).map(parseMarkdownTableCells);
  const keep = [];
  for (let c = 0; c < header.length; c += 1) {
    const name = String(header[c] || "").replace(/\*\*/g, "").trim();
    if (CITATION_COL_HEADER.test(name)) continue;
    const values = dataRows.map((row) => String(row[c] ?? "").trim());
    if (values.length && values.every((v) => HOLLOW_TABLE_CELL.test(v))) continue;
    keep.push(c);
  }
  if (keep.length === header.length) return block;
  if (keep.length === 0) return [];
  return block.map((line, idx) => {
    if (idx === 1 || isTableSep(line)) {
      return formatMarkdownTableRow(keep.map(() => "---"));
    }
    const cells = parseMarkdownTableCells(line);
    return formatMarkdownTableRow(keep.map((c) => cells[c] ?? ""));
  });
}

/** Remove markdown tables (used for comparison-summary turns). */
export function stripMarkdownTables(text = "") {
  const lines = String(text || "").split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (isTableLine(lines[i]) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      i += 2;
      while (i < lines.length && isTableLine(lines[i]) && !isTableSep(lines[i])) {
        i += 1;
      }
      while (out.length && !String(out[out.length - 1]).trim()) out.pop();
      continue;
    }
    out.push(lines[i]);
    i += 1;
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Keep [label](url) clickable without leaking ** or \_ in the visible label. */
export function sanitizeMarkdownLinkLabels(text = "") {
  return String(text || "").replace(
    /\[([^\]]+)\]\((https?:\/\/[^)\s]+|\/[^)\s]+)\)/g,
    (_, label, url) => {
      const clean = String(label)
        .replace(/\\([*_`\[\]])/g, "$1")
        .replace(/\*{1,2}/g, "")
        .replace(/\s+/g, " ")
        .trim();
      return `[${clean || "link"}](${url})`;
    }
  );
}

function comparisonSummaryCoreProse(text = "") {
  return String(text || "")
    .replace(/#{1,3}\s*Datasheet[\s\S]*/i, "")
    .replace(/For order-specific confirmation[\s\S]*/i, "")
    .replace(/\[[^\]]+\]\([^)]+\)/g, "")
    .replace(/#{1,3}\s*Summary\s*/gi, "")
    .replace(/#{1,3}\s*Comparison\s*/gi, "")
    .trim();
}

export function finalizeComparisonSummaryText(text = "", messages = []) {
  let out = stripMarkdownTables(text);
  out = out.replace(/^#{1,3}\s*Comparison\s*$/gim, "").replace(/\n{3,}/g, "\n\n").trim();
  if (comparisonSummaryCoreProse(out).length >= 80) return out;
  const reused = extractLastComparisonSummary(messages);
  return reused || out;
}

function isParameterStyleTableHeader(line = "") {
  const cells = parseMarkdownTableCells(line).map((c) => c.toLowerCase());
  if (!cells.length) return false;
  if (isMultiPartComparisonTableHeader(line)) return false;
  const head = cells[0];
  if (/^attribute\b/.test(head) || /^part\b/.test(head)) return false;
  if (/^parameter\b/.test(head)) return cells.length <= 3;
  if (/^specification\b/.test(head)) {
    return cells.length === 2 && /^value\b/.test(cells[1] || "");
  }
  return false;
}

/** Side-by-side MPN comparison tables (Specification | Part A | Part B | Source). */
export function isMultiPartComparisonTableHeader(line = "") {
  const cells = parseMarkdownTableCells(line);
  if (cells.length < 3) return false;
  const lower = cells.map((c) => c.toLowerCase().trim());
  if (lower.some((c) => c === "source" || c === "reference" || c === "citation")) {
    return true;
  }
  const dataCols = cells.slice(1);
  const partLike = dataCols.filter((c) => {
    const plain = String(c).replace(/\*\*/g, "").trim();
    return (
      /\*\*[A-Z0-9][A-Z0-9\-_/]{5,}\*\*/.test(c) ||
      /^[A-Z][A-Z0-9\-_/]{7,}$/.test(plain) ||
      // Short series / model names ("LCM300", "CSV2000", "Trek 610E"): flattening
      // "Parameter | LCM300 | LPP300" to "**Param:** a (b)" lost which value is whose.
      /^[A-Z][A-Za-z]{1,7}[\s-]?\d{2,}[A-Za-z0-9\-/]{0,12}(?=$|[\s(])/.test(plain)
    );
  });
  return partLike.length >= 2;
}

/** Turn Parameter | Value spec tables into Perplexity-style bullet lines. */
export function promoteParameterSpecTablesToBullets(text = "") {
  const lines = String(text || "").split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (
      trimmed.startsWith("|") &&
      i + 1 < lines.length &&
      isTableSep(lines[i + 1]) &&
      isParameterStyleTableHeader(line)
    ) {
      i += 2;
      const bullets = [];
      while (i < lines.length) {
        const row = lines[i];
        if (!String(row).trim().startsWith("|") || isTableSep(row)) break;
        const cells = parseMarkdownTableCells(row);
        const label = (cells[0] || "").replace(/\*\*/g, "").trim();
        const value = (cells[1] || "").trim();
        const notes = (cells[2] || "").trim();
        if (!label || !value || HOLLOW_SPEC_CELL.test(value)) {
          i += 1;
          continue;
        }
        const tail = notes ? ` (${notes})` : "";
        bullets.push(`- **${label}:** ${value}${tail}`);
        i += 1;
      }
      if (bullets.length) out.push(...bullets, "");
      continue;
    }
    out.push(line);
    i += 1;
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}
