import { pruneUnknownTableCells } from "../rag/aeSpecGrounding.js";
/**
 * Presentation polish for datasheet-RAG answers (Advanced Energy, AE, Advanced Energy, AE).
 * The writer sometimes returns "• P1dB:\n  - Minimum 16 dBm …" (renders as loose
 * paragraphs), tables with a "Test Condition" column that says "not stated" in every
 * row, and stray blank lines. This keeps the content and fixes the shape.
 */

const EMPTY_CELL_RE = /^(?:not\s+(?:stated|specified|listed|given|verified(?:\s+in\s+retrieved\s+sources)?)\.?|n\/?a|—|–|-|\s*)$/i;

function splitRow(line) {
  const cells = line.split("|").map((c) => c.trim());
  if (cells[0] === "") cells.shift();
  if (cells[cells.length - 1] === "") cells.pop();
  return cells;
}
const isSeparator = (line) => /^\s*\|?\s*:?-{2,}/.test(line) && !/[A-Za-z0-9]/.test(line.replace(/-/g, ""));

/** Drop columns that are empty / "not stated" in every row; show "—" for the remaining gaps. */
function tidyTables(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!(lines[i].includes("|") && i + 1 < lines.length && isSeparator(lines[i + 1]))) {
      out.push(lines[i]);
      continue;
    }
    const header = splitRow(lines[i]);
    let j = i + 2;
    const body = [];
    while (j < lines.length && lines[j].includes("|") && lines[j].trim()) body.push(splitRow(lines[j++]));
    if (!body.length) {
      out.push(lines[i], lines[i + 1]);
      i += 1;
      continue;
    }
    const n = header.length;
    const keep = header.map((_, k) => k === 0 || body.some((r) => !EMPTY_CELL_RE.test(String(r[k] ?? "").trim())));
    const pick = (cells) => cells.slice(0, n).filter((_, k) => keep[k]);
    out.push(`| ${pick(header).join(" | ")} |`);
    out.push(`| ${pick(header).map(() => "---").join(" | ")} |`);
    for (const r of body) {
      // a blank first cell continues the row above (same parameter, next band): keep it blank
      const cells = pick([...r, ...Array(Math.max(0, n - r.length)).fill("")]).map((c, k) => (EMPTY_CELL_RE.test(c.trim()) ? (k === 0 ? "" : "—") : c));
      out.push(`| ${cells.join(" | ")} |`);
    }
    i = j - 1;
  }
  return out;
}

/**
 * "• Output 1 dB Compression (P1dB):" followed by indented "- Minimum 16 dBm …"
 * → "**Output 1 dB Compression (P1dB)**" and flat "- " bullets (nested lists render
 * as loose paragraphs in the widget).
 */
function flattenLists(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/^(\s*)[•●▪◦]\s+/, "$1- ");
    const parent = line.match(/^\s*[-*]\s+(?:\*\*)?([^*\n]{2,80}?)(?:\*\*)?:\s*$/);
    const nextIsChild = i + 1 < lines.length && /^\s{1,}[-*•]\s+|^\s*[-*•]\s+/.test(lines[i + 1].replace(/^\s*$/, "x")) ;
    if (parent && nextIsChild) {
      // a bold label right after a list item would be swallowed by that item
      if (out.length && out[out.length - 1].trim()) out.push("");
      out.push(`**${parent[1].trim()}**`);
      continue;
    }
    // indented child bullets → top level
    line = line.replace(/^\s{2,}([-*])\s+/, "- ");
    out.push(line);
  }
  return out;
}

/**
 * The answer must open with prose. When it starts with a heading / table / list (the
 * writer skipped the lead, or grounding removed it), add a lead without numbers.
 */
function ensureLead(t, part = "") {
  const first = t.split("\n").find((l) => l.trim()) || "";
  if (!/^\s*(?:#{1,6}\s|\||[-*]\s|\*\*[^*]+\*\*\s*$)/.test(first)) return t;
  // the parameter(s) of the first table, e.g. "Noise Figure"
  const lines = t.split("\n");
  const ti = lines.findIndex((l, i) => l.includes("|") && i + 1 < lines.length && isSeparator(lines[i + 1]));
  let params = [];
  if (ti >= 0) {
    for (let j = ti + 2; j < lines.length && lines[j].includes("|"); j++) {
      const c0 = splitRow(lines[j])[0] || "";
      if (c0 && !params.includes(c0)) params.push(c0);
    }
  }
  const what = params.length ? `**${params[0].replace(/\*\*/g, "")}**${params.length > 1 ? " and related" : ""}` : "specification";
  const who = part ? `For the **${part}**, the` : "The";
  return `${who} datasheet gives the following ${what} values:\n\n${t}`;
}

export function polishRagAnswer(text = "", { part = "", lead = true, question = "" } = {}) {
  let t = String(text || "");
  if (!t.trim()) return t;
  let lines = t.replace(/\r\n/g, "\n").split("\n");
  lines = flattenLists(lines);
  lines = tidyTables(lines);
  // No "—" / "not stated" cells left: a spec row without a value is dropped, a model-table
  // column with a gap is dropped (the Agent API answer simply leaves unknown values out).
  t = pruneUnknownTableCells(lines.join("\n"), question).text;
  // "Test condition: not stated" fragments inside bullets / prose
  t = t.replace(/\s*[(,;]\s*(?:test\s+condition|condition)s?\s*:?\s*not\s+stated\s*\)?/gi, "");
  // blank lines between consecutive bullets make every bullet its own paragraph
  t = t.replace(/(\n-\s[^\n]+)\n\n(?=-\s)/g, "$1\n");
  t = t.replace(/(\n-\s[^\n]+)\n\n(?=-\s)/g, "$1\n");
  t = t.replace(/\n{3,}/g, "\n\n");
  return lead ? ensureLead(t.trim(), part) : t.trim();
}
