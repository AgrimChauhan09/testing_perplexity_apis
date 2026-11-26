/**
 * Littelfuse part numbering: many datasheets give one part several numbers in the
 * same table row — the standard catalog number shown on littelfuse.com
 * ("CAP-10/440R") and the factory ordering number ("HCKS100R440850Z"), or an
 * ordering number + product marking + code no. (IXYS modules). The writer listed
 * only one of them. This reads the part's own datasheet row with its column labels
 * and adds "Catalog Number" / "Ordering Number" columns to answer tables.
 */
import { currentRagProfile } from "./ragProfile.js";

const RAG_MILVUS_URL = new URL("../../rochester-product-discovery/src/rag/milvus/searchMilvus.js", import.meta.url).href;
let modPromise = null;
const milvusModule = () => (modPromise ||= import(RAG_MILVUS_URL));

const ORDERING_RE = /ordering|order\s*(?:code|number|no\b|#)|ordering\s+part/i;
const CATALOG_RE = /catalog|part\s*(?:number|no\b|#)|base\s+part|model\s*(?:number|no)?/i;
const MARKING_RE = /marking|branding/i;
const CODE_NO_RE = /code\s*no/i;
const PART_LIKE_RE = /^[A-Za-z0-9][A-Za-z0-9\-/#.+]{2,}$/;
const isPartLike = (c) => PART_LIKE_RE.test(c) && /\d/.test(c) && /[A-Za-z]/.test(c);

const cache = new Map();

/**
 * { catalog, ordering, marking, codeNo, product, page } for a part — only numbers
 * whose column label says what they are. null when the row has none.
 */
export async function lfPartNumberSet(part = "", { target } = {}) {
  const p = String(part || "").replace(/\*\*/g, "").trim();
  if (!p || !isPartLike(p)) return null;
  const key = `${target}:${p.toLowerCase()}`;
  if (cache.has(key)) return cache.get(key);
  const { findPartTableRowsMilvus } = await milvusModule();
  const rows = await findPartTableRowsMilvus(p, { target, maxRows: 3 }).catch(() => []);
  let best = null;
  for (const r of rows) {
    const set = { catalog: "", ordering: "", marking: "", codeNo: "", product: r.product, page: r.page, documentId: r.documentId, cells: r.cells, catalogCol: -1, orderingCol: -1 };
    r.cells.forEach((c, k) => {
      const label = r.labels[k] || "";
      if (!label || !c) return;
      if (ORDERING_RE.test(label) && isPartLike(c) && !set.ordering) {
        set.ordering = c;
        set.orderingCol = k;
      } else if (CODE_NO_RE.test(label) && /^\d{4,}$/.test(c) && !set.codeNo) set.codeNo = c;
      else if (MARKING_RE.test(label) && !set.marking && c.length <= 24) set.marking = c;
      else if (CATALOG_RE.test(label) && isPartLike(c) && !set.catalog) {
        set.catalog = c;
        set.catalogCol = k;
      }
    });
    const n = [set.catalog, set.ordering, set.marking, set.codeNo].filter(Boolean).length;
    if (n && (!best || n > best.n)) best = { ...set, n };
  }
  const out = best && (best.catalog || best.ordering) ? best : null;
  cache.set(key, out);
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return out;
}

const splitRow = (line) => {
  const cells = line.split("|").map((c) => c.trim());
  if (cells[0] === "") cells.shift();
  if (cells[cells.length - 1] === "") cells.pop();
  return cells;
};
const isSeparator = (line) => /^\s*\|?\s*:?-{2,}/.test(line) && !/[A-Za-z0-9]/.test(line.replace(/-/g, ""));

/**
 * Adds "Catalog Number" and "Ordering Number" columns (after the part column) to
 * every markdown table whose first column holds part numbers, filled from each
 * part's datasheet row. Tables that already show both stay as they are.
 */
export async function addLittelfusePartNumbers(answer = "", { target = currentRagProfile().milvusTarget, selectionTurn = false } = {}) {
  const text = String(answer || "");
  if (!text.includes("|")) return { text, added: 0 };
  const lines = text.split("\n");
  let added = 0;
  for (let i = 0; i < lines.length - 2; i++) {
    if (!lines[i].includes("|") || !isSeparator(lines[i + 1])) continue;
    const header = splitRow(lines[i]);
    let j = i + 2;
    const body = [];
    while (j < lines.length && lines[j].includes("|")) body.push(j++);
    const hasCatalog = header.some((h) => /catalog/i.test(h));
    const hasOrdering = header.some((h) => /ordering|order\s*code/i.test(h));
    const partCol = header.findIndex((h) => /part|model|catalog|ordering/i.test(h));
    const col = partCol >= 0 ? partCol : 0;
    if ((hasCatalog && hasOrdering) || !body.length) {
      i = j;
      continue;
    }
    const parts = body.map((b) => String(splitRow(lines[b])[col] || "").replace(/\*\*/g, "").split(/\s+\(/)[0].trim());
    const sets = await Promise.all(parts.slice(0, 15).map((p) => lfPartNumberSet(p, { target }).catch(() => null)));
    if (!sets.some(Boolean)) {
      i = j;
      continue;
    }
    // The part column is redundant when every part IS its catalog or ordering number.
    const replace = sets.every((s, k) => s && [s.catalog, s.ordering].some((x) => x && x.toLowerCase() === parts[k].toLowerCase()));
    const drop = replace ? 1 : 0;
    const at = replace ? col : col + 1;
    const sepCells = splitRow(lines[i + 1]);
    const newHeader = [...header];
    newHeader.splice(at, drop, "Catalog Number", "Ordering Number");
    lines[i] = `| ${newHeader.join(" | ")} |`;
    const newSep = [...sepCells];
    newSep.splice(at, drop, "---", "---");
    lines[i + 1] = `| ${newSep.join(" | ")} |`;
    // Selection tables also list each part's orderable variants (oval / round case …).
    const selection = selectionTurn || header.some((h) => /meets|fits/i.test(h));
    const variantsPer = selection ? await Promise.all(sets.map((s) => (s ? lfPartVariants(s, { target }) : []))) : sets.map(() => []);
    const shown = new Set(sets.flatMap((s) => (s ? [s.catalog, s.ordering] : [])).filter(Boolean));
    const newBody = [];
    body.forEach((b, k) => {
      const cells = splitRow(lines[b]);
      const s = sets[k];
      const base = [...cells];
      cells.splice(at, drop, s?.catalog || "—", s?.ordering || "—");
      newBody.push(`| ${cells.join(" | ")} |`);
      for (const v of variantsPer[k] || []) {
        if ((v.catalog && shown.has(v.catalog)) || (v.ordering && shown.has(v.ordering))) continue;
        [v.catalog, v.ordering].filter(Boolean).forEach((x) => shown.add(x));
        const vc = [...base];
        vc.splice(at, drop, v.catalog || "—", v.ordering || "—");
        newBody.push(`| ${vc.join(" | ")} |`);
      }
    });
    lines.splice(body[0], body.length, ...newBody);
    j = body[0] + newBody.length;
    added += sets.filter(Boolean).length;
    i = j;
  }
  return { text: lines.join("\n"), added };
}

/**
 * One-part answers (no part table): "**Part numbers:** catalog CAP-10/440R ·
 * ordering HCKS100R440850Z (HCK datasheet, p. 4)" at the top, when the question
 * names a part and the answer shows only one of its numbers.
 */
export async function addLittelfusePartNumberLine(answer = "", question = "", { target = currentRagProfile().milvusTarget } = {}) {
  const text = String(answer || "");
  const tokens = [...new Set((String(question).match(/(?<![A-Za-z0-9])[A-Za-z0-9][A-Za-z0-9\-/#.+]{3,}(?![A-Za-z0-9])/g) || []).filter((t) => isPartLike(t) && (t.match(/\d/g) || []).length >= 2))];
  if (tokens.length !== 1) return { text, added: false };
  const s = await lfPartNumberSet(tokens[0], { target }).catch(() => null);
  if (!s) return { text, added: false };
  // something beyond the asked number itself: its catalog / ordering counterpart or a code no.
  const other = [s.catalog, s.ordering, s.codeNo].filter((n) => n && n.toLowerCase() !== tokens[0].toLowerCase());
  if (!other.length || other.every((n) => text.includes(n))) return { text, added: false };
  const bits = [s.catalog && `catalog **${s.catalog}**`, s.ordering && `factory ordering **${s.ordering}**`, s.marking && `marking ${s.marking}`, s.codeNo && `code no. ${s.codeNo}`].filter(Boolean);
  const line = `**Part numbers:** ${bits.join(" · ")} (${s.product || "datasheet"} datasheet, p. ${s.page}).`;
  return { text: `${line}\n\n${text}`, added: true };
}

/**
 * Orderable variants of a part: other rows of the same datasheet table with the
 * same values and only different numbers — HCK CAP-10/440 (oval) and CAP-10/440R
 * (round). [{ catalog, ordering }]
 */
export async function lfPartVariants(set, { target, max = 2 } = {}) {
  if (!set?.documentId || !Array.isArray(set.cells) || (set.catalogCol < 0 && set.orderingCol < 0)) return [];
  const idCols = [set.catalogCol, set.orderingCol].filter((k) => k >= 0);
  const first = Math.min(...idCols);
  const last = Math.max(...idCols);
  // contiguous value cells before (HCK) or after (varistor-style) the number columns
  const before = set.cells.slice(0, first).filter(Boolean);
  const after = set.cells.slice(last + 1).filter(Boolean);
  const pick = before.length >= 2 ? before : after.length >= 2 ? after : null;
  if (!pick) return [];
  const needle = pick.join(" | ");
  const { findDocumentLinesWithTextMilvus } = await milvusModule();
  const lines = await findDocumentLinesWithTextMilvus(set.documentId, needle, { target }).catch(() => []);
  const out = [];
  for (const line of lines) {
    const cells = line.split("|").map((c) => c.trim());
    if (cells.length !== set.cells.length) continue;
    const catalog = set.catalogCol >= 0 ? cells[set.catalogCol] : "";
    const ordering = set.orderingCol >= 0 ? cells[set.orderingCol] : "";
    if ((catalog && catalog === set.catalog) || (ordering && ordering === set.ordering)) continue;
    if (![catalog, ordering].some((c) => c && isPartLike(c))) continue;
    if (!out.some((o) => o.catalog === catalog && o.ordering === ordering)) out.push({ catalog, ordering });
    if (out.length >= max) break;
  }
  return out;
}
