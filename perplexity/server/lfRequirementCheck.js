/**
 * Littelfuse selection answers ("suggest a varistor with 275 V AC, 350 V DC …"):
 * a deterministic judge after the writer. The writer marked V271BA60 (369 V DC)
 * "Meets all requirements: Yes" for a 350 V DC request even with an explicit rule.
 *
 * For every table row the writer marked "Yes": each exact requirement value that
 * other rows of the same table show must also be in this row — else the row is
 * changed to "No (… not met)" and a short requirement-check note is appended.
 * Bounds ("clamping below 710 V") are checked when the row's value for that
 * column is a number: it must be ≤ / ≥ the bound.
 */
import { querySpecRequirements } from "./aeMilvusRag.js";

const cellNumbers = (cell) => [...String(cell).matchAll(/(\d+(?:\.\d+)?)/g)].map((m) => String(Number(m[1])));
const splitRow = (line) => {
  const cells = line.split("|").map((c) => c.trim());
  if (cells[0] === "") cells.shift();
  if (cells[cells.length - 1] === "") cells.pop();
  return cells;
};
const isSeparator = (line) => /^\s*\|?\s*:?-{2,}/.test(line) && !/[A-Za-z0-9]/.test(line.replace(/-/g, ""));

export function applyLittelfuseRequirementCheck(answer = "", question = "") {
  const text = String(answer || "");
  const { eq, bounds } = querySpecRequirements(question);
  if (eq.length + bounds.length < 2 || !text.includes("|")) return { text, changed: [] };

  const lines = text.split("\n");
  const changed = [];
  for (let i = 0; i < lines.length - 2; i++) {
    if (!lines[i].includes("|") || !isSeparator(lines[i + 1])) continue;
    const header = splitRow(lines[i]);
    const meetsCol = header.findIndex((h) => /meets\s+all|fits|meets\s+requirements/i.test(h));
    const partCol = 0;
    // table body
    let j = i + 2;
    const body = [];
    while (j < lines.length && lines[j].includes("|")) {
      body.push({ idx: j, cells: splitRow(lines[j]) });
      j += 1;
    }
    if (meetsCol < 0 || body.length < 1) {
      i = j;
      continue;
    }
    // Exact values that the table shows at all (a value no row displays — e.g. 440 V
    // when there is no voltage column — cannot be checked here).
    const shown = eq.filter((v) => body.some((r) => r.cells.some((c, k) => k !== meetsCol && cellNumbers(c).includes(v))));
    // Bound columns: header words around the bound ("clamping") are hard to map;
    // use the column whose values include the bound value in some row.
    const boundCols = bounds
      .map((b) => ({ b, col: header.findIndex((_, k) => k !== meetsCol && body.some((r) => cellNumbers(r.cells[k] || "").includes(b.value))) }))
      .filter((x) => x.col >= 0);
    for (const r of body) {
      const verdict = r.cells[meetsCol] || "";
      if (!/^\s*\**\s*yes\b/i.test(verdict)) continue;
      const nums = new Set(r.cells.flatMap((c, k) => (k === meetsCol ? [] : cellNumbers(c))));
      const fails = [];
      for (const v of shown) if (!nums.has(v)) fails.push(`${v} not met`);
      for (const { b, col } of boundCols) {
        const vals = cellNumbers(r.cells[col] || "").map(Number);
        if (!vals.length) continue;
        const v = vals[0];
        if (b.op === "max" && v > Number(b.value)) fails.push(`${v} > ${b.value}`);
        if (b.op === "min" && v < Number(b.value)) fails.push(`${v} < ${b.value}`);
      }
      if (!fails.length) continue;
      r.cells[meetsCol] = `No (${fails.join(", ")})`;
      lines[r.idx] = `| ${r.cells.join(" | ")} |`;
      changed.push({ part: r.cells[partCol], fails });
    }
    i = j;
  }
  // No note pasted into the answer: the caller rewrites it (reviseLittelfuseSelection)
  // or drops the failed rows (dropFailedSelectionRows).
  return { text: changed.length ? lines.join("\n") : text, changed };
}

const RAG_MILVUS_URL = new URL("../../rochester-product-discovery/src/rag/milvus/searchMilvus.js", import.meta.url).href;
let modPromise = null;
const milvusModule = () => (modPromise ||= import(RAG_MILVUS_URL));
// Row-level requirement units (series-level ratings like 1500 W / J / kA are printed
// once per datasheet, not in each part's row).
const ROW_LEVEL_UNIT_RE = /^(v(?:ac|dc)?|volts?|a|amps?|ma|µf|μf|uf|mfd|microfarads?|nf|pf|%|hz|ohms?|Ω)$/i;
const PART_CELL_RE = /^[A-Z0-9][A-Z0-9.\-/#]*\d[A-Z0-9.\-/#]*$/i;

/**
 * Second judge pass: every part the writer marked "Yes" is looked up in the
 * datasheet text (its own table row). The row must carry each row-level asked
 * value ("15 V" VR): 1.5KE15A's row says VR 12.80 V — the name is the breakdown
 * voltage — so it is changed to "No". A part printed in no datasheet is
 * "Unverified" (the writer made it up: "1.5SMB15A").
 */
export async function verifyLittelfuseSelectionRows(answer = "", question = "", { target } = {}) {
  const text = String(answer || "");
  const { withUnit = [] } = querySpecRequirements(question);
  const rowVals = [...new Set(withUnit.filter((x) => ROW_LEVEL_UNIT_RE.test(x.unit)).map((x) => x.value))];
  if (!rowVals.length || !text.includes("|")) return { text, changed: [] };
  const { findPartTextLinesMilvus } = await milvusModule();
  const lines = text.split("\n");
  const changed = [];
  for (let i = 0; i < lines.length - 2; i++) {
    if (!lines[i].includes("|") || !isSeparator(lines[i + 1])) continue;
    const header = splitRow(lines[i]);
    const meetsCol = header.findIndex((h) => /meets\s+all|meets\s+requirements/i.test(h));
    let j = i + 2;
    while (j < lines.length && lines[j].includes("|")) {
      const cells = splitRow(lines[j]);
      const part = String(cells[0] || "").replace(/\*\*/g, "").trim();
      const verdict = meetsCol >= 0 ? cells[meetsCol] || "" : "";
      if (meetsCol >= 0 && /^\s*\**\s*yes\b/i.test(verdict) && PART_CELL_RE.test(part) && !/\s/.test(part)) {
        const src = await findPartTextLinesMilvus(part, { target }).catch(() => null);
        if (src && !src.length) {
          cells[meetsCol] = "Unverified (part not found in the Littelfuse datasheets)";
          changed.push({ part, fails: ["not found in the indexed datasheets"] });
        } else if (src) {
          // value cells only — part-number cells ("1.5KE15CA") carry digits too;
          // a dual value "10+10" counts as 10.
          const missingIn = (s) => {
            const nums = new Set(
              s.line
                .split("|")
                .flatMap((c) => {
                  const t = c.trim();
                  if (/^\d+(?:\.\d+)?(?:\+\d+(?:\.\d+)?)+$/.test(t)) return t.split("+");
                  const m = t.match(/^[±+]?(\d+(?:\.\d+)?)\s*(?:%|[a-zµμΩ ]{0,6})$/i);
                  return m ? [m[1]] : [];
                })
                .map((n) => String(Number(n)))
            );
            return rowVals.filter((v) => !nums.has(v));
          };
          const best = src.map((s) => ({ s, missing: missingIn(s) })).sort((a, b) => a.missing.length - b.missing.length)[0];
          if (best.missing.length) {
            cells[meetsCol] = "No";
            changed.push({
              part,
              fails: [`${best.missing.join(" / ")} not in its datasheet row`],
              row: { line: best.s.line, product: best.s.product, page: best.s.page, notMet: best.missing },
            });
          }
        }
        lines[j] = `| ${cells.join(" | ")} |`;
      }
      j += 1;
    }
    i = j;
  }
  return { text: changed.length ? lines.join("\n") : text, changed };
}

/**
 * Fallback when the answer cannot be rewritten: drop the table rows of parts that
 * failed the datasheet check and say once, in plain words, why they are not
 * recommended. No raw datasheet rows, no "correction" wording.
 */
export function dropFailedSelectionRows(answer = "", changed = []) {
  const failed = new Map();
  for (const c of changed || []) {
    const part = String(c?.part || "").replace(/\*\*/g, "").trim();
    if (part && part !== "—" && part !== "-") failed.set(part.toUpperCase(), c);
  }
  if (!failed.size) return String(answer || "");
  const lines = String(answer || "").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // a table body row: has pipes, is not the separator, and is not the header (followed by the separator)
    if (line.includes("|") && !isSeparator(line) && !isSeparator(lines[i + 1] || "")) {
      const first = String(splitRow(line)[0] || "").replace(/\*\*/g, "").trim().toUpperCase();
      const verdictNo = /\|\s*\**\s*no\b[^|]*\|\s*$/i.test(line);
      if (failed.has(first) || verdictNo) continue;
    }
    out.push(line);
  }
  // A table left with only its header + separator goes too.
  const cleaned = [];
  for (let i = 0; i < out.length; i++) {
    if (out[i].includes("|") && isSeparator(out[i + 1] || "") && !(out[i + 2] || "").includes("|")) {
      i += 1;
      continue;
    }
    cleaned.push(out[i]);
  }
  const names = [...failed.keys()].map((p) => `**${p}**`);
  const reasons = [...new Set([...failed.values()].flatMap((c) => c.row?.notMet || []))];
  const sentence =
    `${names.join(", ")} ${names.length > 1 ? "do" : "does"} not meet all of your requirements` +
    (reasons.length ? ` (the datasheet does not list ${reasons.map((v) => `${v}`).join(" / ")} for ${names.length > 1 ? "them" : "it"})` : "") +
    `, so ${names.length > 1 ? "they are" : "it is"} not recommended here.`;
  const text = cleaned.join("\n");
  const at = text.search(/\n#{1,3}\s*(?:What this means|Official sources|Related questions)/i);
  return at >= 0 ? `${text.slice(0, at).trimEnd()}\n\n${sentence}\n${text.slice(at)}` : `${text.trimEnd()}\n\n${sentence}`;
}

/**
 * Rewrite a selection answer after the datasheet check found parts that do not
 * meet the requirements: one coherent answer (only parts that fit, near misses
 * named once with the exact reason), instead of a pasted correction note.
 * `call(payload)` → reply text (the pipeline's synthesis model).
 */
export async function reviseLittelfuseSelection({ question = "", draft = "", changed = [], evidence = "", call }) {
  if (typeof call !== "function" || !changed.length) return null;
  const body = String(draft).replace(/\n#{1,3}\s*(?:Official sources|Related questions)\s*\n[\s\S]*$/i, "").trim();
  const facts = changed.map((c) => ({
    part: String(c.part || "").replace(/\*\*/g, ""),
    problem: c.fails,
    ...(c.row ? { datasheet_row: c.row.line, document: `${c.row.product} p. ${c.row.page}`, values_not_in_row: c.row.notMet } : {}),
  }));
  const system = [
    "You revise a Littelfuse product-selection answer. A check against the datasheets found that the parts listed in FAILED_PARTS do NOT meet the user's requirements.",
    "Rewrite the whole answer as the Littelfuse product expert:",
    "1. Recommend ONLY parts whose datasheet values (in SOURCES) meet EVERY stated requirement. Table: Part | Series | one column per asked parameter | Meets all requirements (Yes).",
    "2. Do not recommend the FAILED_PARTS. Mention them at most once, in one plain sentence, with the exact reason (e.g. \"rated 369 V DC, above the 350 V DC you asked for\").",
    "3. If SOURCES show no part that meets every requirement, say that first in one sentence, then give the closest options and exactly what differs.",
    "4. Use only values present in SOURCES or FAILED_PARTS. Never invent part numbers or values.",
    "5. Never mention checks, corrections, verification, grounding, 'datasheet row' or that the answer was revised. No raw table rows with pipes in the prose.",
    "6. Keep the format: short direct opening, the table, then '## What this means for your design' with 2-3 bullets. Do not add Official sources or Related questions sections.",
    "7. A datasheet maximum equal to the user's limit meets it (\"clamping below 710 V\" is met by a 710 V maximum clamping voltage); only a value beyond the limit fails.",
  ].join("\n");
  const user = JSON.stringify({ question, draft_answer: body, FAILED_PARTS: facts, SOURCES: String(evidence).slice(0, 14000) });
  const reply = await call({ temperature: 0.1, max_tokens: 1800, messages: [{ role: "system", content: system }, { role: "user", content: user }] });
  const text = String(reply || "").trim();
  return text.length > 80 ? text : null;
}

// Words that point back into the thread ("this part", "same voltage", "the above").
const BACK_REFERENCE_RE = /\b(this|that|these|those|it|its|them|they|same|above|previous|earlier|instead|also|too|one|ones|alternative|alternatives|cheaper|smaller|bigger|larger|similar)\b/i;

/**
 * A new, self-contained selection question: it states its own requirements (2+
 * values / ranges with units) and names a product type, and does not refer back
 * to earlier turns. Such a turn must not inherit the previous answer's framing.
 */
export function isSelfContainedLfQuestion(userQuery = "", intent = null) {
  const q = String(userQuery || "");
  if (intent && intent.intent && !/discovery|spec|comparison|technical|selection/i.test(intent.intent)) return false;
  const { eq, bounds } = querySpecRequirements(q);
  if (eq.length + bounds.length < 2) return false;
  if (!/\b(suggest|recommend|find|need|looking\s+for|which|what)\b/i.test(q)) return false;
  // "okay now …" / "now suggest …" are fine; back-references are not
  return !BACK_REFERENCE_RE.test(q.replace(/^\s*(ok(ay)?|now|so|and|next|new\s+question)[\s,:-]*/i, ""));
}
