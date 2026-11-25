/**
 * Numeric requirements of a part search ("600V high-side gate drivers",
 * "at least 2 A output") verified against each candidate's OWN datasheet
 * chunks in Milvus. Catalogue descriptions carry no ratings ("Gate Driver IGBT,
 * N-Channel MOSFET 1 Driver High-Side 8-SOIC"), the datasheets do
 * ("Logic operational for VS of -5 to +600 V", "VOFFSET 600 V max",
 * "| VB | High-side floating supply voltage | -0.3 | 625 | V |").
 */
const SEARCH_MILVUS_URL = new URL("../../rochester-product-discovery/src/rag/milvus/searchMilvus.js", import.meta.url).href;
let milvusMod = null;
const milvus = async () => (milvusMod ||= await import(SEARCH_MILVUS_URL));

const SCALE = { k: 1e3, m: 1e-3, "µ": 1e-6, u: 1e-6, M: 1e6 };
function baseUnit(unit = "") {
  const u = String(unit).trim();
  const m = /^(k|m|µ|u|M)?(v|a|w|hz|Ω|ohm|°c|f|h)$/i.exec(u);
  if (!m) return { base: u.toLowerCase(), factor: 1 };
  let prefix = m[1] || "";
  // "MHz" mega vs "mA" milli: capital M only for Hz / Ω.
  if (prefix === "M" && !/hz|ω|ohm/i.test(m[2])) prefix = "m";
  if (prefix === "m" && /hz/i.test(m[2]) && u.startsWith("M")) prefix = "M";
  return { base: m[2].toLowerCase().replace("ohm", "ω"), factor: SCALE[prefix] ?? 1 };
}

// Lines that state a rating of the asked kind (not a test frequency or a package dimension).
const CONTEXT_BY_UNIT = {
  v: /\b(offset|floating|v\s?(?:s|b|offset|bs|ds|ce|ces|rrm|drm|in|cc|dd)\b|bootstrap|high[\s-]?side|blocking|breakdown|rated|voltage|class|isolation|withstand|max(?:imum)?|operat\w*)/i,
  a: /\b(current|output|source|sink|peak|i\s?o\s?[+-]?|i\s?(?:d|c|out|pk)\b|drive|continuous|pulsed)/i,
  w: /\b(power|dissipation|output|rated|p\s?d\b)/i,
  hz: /\b(frequency|switching|clock|bandwidth|f\s?(?:sw|clk|max|osc)\b|speed)/i,
  "°c": /\b(temperature|operating|junction|ambient|t\s?(?:j|a|op|stg)\b)/i,
};

const NUM_UNIT_RE = /(?:^|[^\w.])[+±]?(\d+(?:\.\d+)?)\s*(k|m|µ|u|M)?\s*(V|A|W|Hz|Ω|°C)(?![a-zA-Z])/g;
// Table rows where the unit is its own cell: "| VB | … | -0.3 | 625 | V |"
const TABLE_UNIT_RE = /\|\s*[+]?(\d+(?:\.\d+)?)\s*\|(?:\s*\|)*\s*(k|m|µ|u|M)?(V|A|W|Hz|Ω|°C)\s*\|?\s*$/;

/** Values (in base units) a chunk line states for `base`, if the line has the right context. */
// ESD test levels ("Human Body Model … ±1000V") and rates ("800V/µs") are not ratings.
const NOT_A_RATING_RE = /\b(esd|electrostatic|human[\s-]body|charged[\s-]device|machine[\s-]model|hbm|cdm|slew|dv\/dt|di\/dt|surge immunity)\b|\d\s*[kmµu]?(?:v|a)\s*\/\s*(?:µs|us|μs|ns|ms|s)\b/i;

function valuesInLine(line, base, contextRe, paramRe) {
  if (NOT_A_RATING_RE.test(line)) return [];
  if (!contextRe.test(line) && !(paramRe && paramRe.test(line))) return [];
  const out = [];
  for (const m of line.matchAll(NUM_UNIT_RE)) {
    const u = baseUnit(`${m[2] || ""}${m[3]}`);
    if (u.base === base) out.push(Number(m[1]) * u.factor);
  }
  const t = TABLE_UNIT_RE.exec(line);
  if (t) {
    const u = baseUnit(`${t[2] || ""}${t[3]}`);
    if (u.base === base) out.push(Number(t[1]) * u.factor);
  }
  return out;
}

function satisfies(values, req, wanted) {
  if (!values.length) return null;
  if (req.comparison === "at_most") return Math.min(...values) <= wanted * 1.0001 ? Math.min(...values) : null;
  if (req.comparison === "about") return values.find((v) => Math.abs(v - wanted) / wanted <= 0.1) ?? null;
  // at_least: a 600 V class device states 600 (VOFFSET) or 625 (VB abs max); 1200 V parts qualify too.
  return Math.max(...values) >= wanted * 0.9999 ? Math.max(...values) : null;
}

const fmtVal = (v, unit) => {
  const { factor } = baseUnit(unit);
  const n = v / factor;
  return `${Number.isInteger(n) ? n : Number(n.toPrecision(4))} ${unit}`;
};

/**
 * @param {object[]} candidates part profiles (with documentIds)
 * @param {{parameter,value,unit,comparison}[]} requirements
 * @returns {Promise<object[]>} candidates that meet EVERY requirement, each with _spec: [{ requirement, found, evidence, page }]
 */
export async function verifySpecRequirements(candidates = [], requirements = [], { maxDocs = 80 } = {}) {
  const reqs = (requirements || []).filter((r) => Number.isFinite(r?.value) && r.unit);
  if (!reqs.length || !candidates.length) return candidates;
  const docIds = [...new Set(candidates.flatMap((c) => c.documentIds || []))].slice(0, maxDocs);
  if (!docIds.length) return [];
  const { loadDocumentRowsMilvus } = await milvus();
  const rows = await loadDocumentRowsMilvus(docIds, { target: "rochester" });
  const byDoc = new Map();
  for (const r of rows) {
    const id = r.metadata?.documentId;
    if (!id) continue;
    if (!byDoc.has(id)) byDoc.set(id, []);
    byDoc.get(id).push(r);
  }
  const out = [];
  for (const c of candidates) {
    const chunks = (c.documentIds || []).flatMap((d) => byDoc.get(d) || []);
    if (!chunks.length) continue;
    const checks = [];
    for (const req of reqs) {
      const { base, factor } = baseUnit(req.unit);
      const wanted = req.value * factor;
      const contextRe = CONTEXT_BY_UNIT[base] || /./;
      const words = String(req.parameter || "")
        .toLowerCase()
        .split(/[^a-z]+/)
        .filter((w) => w.length >= 4 && !["voltage", "current", "rating", "maximum", "minimum"].includes(w));
      const paramRe = words.length ? new RegExp(`\\b(${words.join("|")})`, "i") : null;
      const found = [];
      for (const ch of chunks) {
        for (const line of String(ch.text || "").split("\n")) {
          for (const v of valuesInLine(line, base, contextRe, paramRe)) {
            found.push({ v, line: line.replace(/\s+/g, " ").trim().slice(0, 140), page: ch.metadata?.page ?? null });
          }
        }
      }
      const best = satisfies(found.map((f) => f.v), req, wanted);
      if (best == null) {
        checks.push(null);
        break;
      }
      const ev = found.find((f) => f.v === best) || found[0];
      checks.push({ requirement: req, found: fmtVal(best, req.unit), evidence: ev.line, page: ev.page });
    }
    if (checks.length === reqs.length && checks.every(Boolean)) out.push({ ...c, _spec: checks });
  }
  return out;
}

export function specRequirementText(reqs = []) {
  const sym = { at_least: "≥", at_most: "≤", about: "≈" };
  return reqs.map((r) => `${r.parameter ? `${r.parameter} ` : ""}${sym[r.comparison] || "≥"} ${r.value} ${r.unit}`).join("; ");
}
