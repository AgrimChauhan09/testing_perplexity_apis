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

// Sign kept for temperatures ("−40 °C" is a minimum, not 40 °C); "-0.3 V" abs-max lows
// are harmless (at_least takes the max).
const NUM_UNIT_RE = /(?:^|[^\w.])([+±\-−–]?)(\d+(?:\.\d+)?)\s*(k|m|µ|u|M)?\s*(V|A|W|Hz|Ω|°C)(?![a-zA-Z])/g;
// Table rows where the unit is its own cell: "| VB | … | -0.3 | 625 | V |"
const TABLE_UNIT_RE = /\|\s*([+\-−–]?)(\d+(?:\.\d+)?)\s*\|(?:\s*\|)*\s*(k|m|µ|u|M)?(V|A|W|Hz|Ω|°C)\s*\|?\s*$/;
// "−40 °C to +85 °C" / "-40 to 125°C": both ends of an operating range.
const TEMP_RANGE_RE = /([+\-−–]?\d+(?:\.\d+)?)\s*°?\s*C?\s*(?:to|…|\.\.\.|~|–|—)\s*([+\-−–]?\d+(?:\.\d+)?)\s*°\s*C/gi;
const signed = (sign, n) => (/[-−–]/.test(sign || "") ? -Number(n) : Number(n));

/** Values (in base units) a chunk line states for `base`, if the line has the right context. */
// ESD test levels ("Human Body Model … ±1000V") and rates ("800V/µs") are not ratings.
const NOT_A_RATING_RE = /\b(esd|electrostatic|human[\s-]body|charged[\s-]device|machine[\s-]model|hbm|cdm|slew|dv\/dt|di\/dt|surge immunity)\b|\d\s*[kmµu]?(?:v|a)\s*\/\s*(?:µs|us|μs|ns|ms|s)\b/i;

export function valuesInLine(line, base, contextRe, paramRe) {
  if (NOT_A_RATING_RE.test(line)) return [];
  if (!contextRe.test(line) && !(paramRe && paramRe.test(line))) return [];
  // Storage / soldering temperatures (−65 °C, 260 °C) are not operating ratings.
  if (base === "°c" && /\b(?:storage|t\s?stg|solder\w*|lead\s+temp\w*|reflow)\b/i.test(line)) return [];
  const out = [];
  for (const m of line.matchAll(NUM_UNIT_RE)) {
    const u = baseUnit(`${m[3] || ""}${m[4]}`);
    if (u.base === base) out.push(signed(m[1], m[2]) * u.factor);
  }
  const t = TABLE_UNIT_RE.exec(line);
  if (t) {
    const u = baseUnit(`${t[3] || ""}${t[4]}`);
    if (u.base === base) {
      // MIN | TYP | MAX columns before the unit cell: every plain numeric cell counts
      // ("| Dropout voltage | IOUT = 500 mA | 230 | 350 | mV |" → 0.23 and 0.35 V).
      const cells = line.split("|").map((x) => x.trim());
      const nums = cells.map((x) => x.match(/^([+\-−–]?)(\d+(?:\.\d+)?)$/)).filter(Boolean);
      if (nums.length) for (const c of nums) out.push(signed(c[1], c[2]) * u.factor);
      else out.push(signed(t[1], t[2]) * u.factor);
    }
  }
  if (base === "°c") {
    for (const r of line.matchAll(TEMP_RANGE_RE)) out.push(signed("", r[1].replace(/[−–]/, "-")), signed("", r[2].replace(/[−–]/, "-")));
    // "| TA | Operating temperature | -40 | 125 | °C |": every numeric cell (MIN and MAX columns).
    if (/\|\s*°\s*C\s*\|?\s*$/i.test(line)) {
      for (const cellText of line.split("|")) {
        const c = cellText.trim().match(/^([+\-−–]?)(\d+(?:\.\d+)?)$/);
        if (c) out.push(signed(c[1], c[2]));
      }
    }
  }
  return out;
}

function satisfies(values, req, wanted) {
  if (!values.length) return null;
  const tol = Math.abs(wanted) * 0.0001;
  if (req.comparison === "at_most") return Math.min(...values) <= wanted + tol ? Math.min(...values) : null;
  if (req.comparison === "about") return values.find((v) => Math.abs(v - wanted) <= Math.abs(wanted) * 0.1) ?? null;
  // at_least: a 600 V class device states 600 (VOFFSET) or 625 (VB abs max); 1200 V parts qualify too.
  return Math.max(...values) >= wanted - tol ? Math.max(...values) : null;
}

const fmtVal = (v, unit) => {
  const { factor } = baseUnit(unit);
  const n = v / factor;
  return `${Number.isInteger(n) ? n : Number(n.toPrecision(4))} ${unit}`;
};

/** "Which has the lowest dropout / quiescent current / on-resistance …?" → what to read from the datasheets. */
const RANK_ATTRIBUTES = [
  { re: /\bdrop[-\s]?out\b/i, label: "dropout voltage", line: /\bdrop[-\s]?out\b/i, base: "v", better: "low", max: 2 },
  { re: /\bquiescent\b|\bground\s+current\b|\bi\s?q\b/i, label: "quiescent current", max: 0.1, line: /\bquiescent|ground\s+(?:pin\s+)?current|\bi\s?q\b|\bi\s?gnd\b/i, base: "a", better: "low" },
  { re: /\bon[-\s]?resistance\b|\brds\s*\(?on\)?/i, label: "on-resistance", line: /on[-\s]?(?:state\s+)?resistance|r\s?ds\s*\(?on\)?/i, base: "ω", better: "low" },
  { re: /\boffset\b/i, label: "input offset voltage", line: /\boffset\s+voltage|\bv\s?os\b|\bv\s?io\b/i, base: "v", better: "low", max: 0.1 },
  { re: /\bsupply\s+current\b|\bpower\s+consumption\b|\bcurrent\s+consumption\b/i, label: "supply current", line: /supply\s+current|\bi\s?(?:cc|dd|s|q)\b|current\s+consumption/i, base: "a", better: "low" },
];
const RANK_ASK_RE = /\b(?:lowest|smallest|least|minimum|lower|best|highest|largest|maximum|compare|rank|sort)\b/i;

export function rankAttributeForQuery(query = "") {
  const q = String(query || "");
  if (!RANK_ASK_RE.test(q)) return null;
  return RANK_ATTRIBUTES.find((a) => a.re.test(q)) || null;
}

/**
 * Read one attribute (e.g. dropout voltage) from each candidate's datasheet chunks.
 * Returns Map(mpnKey → { value, text, page, line }) with the smallest stated value
 * (the best-case figure the datasheet gives) — never an estimate.
 */
export async function readAttributeFromDatasheets(candidates = [], attr, { maxDocs = 60 } = {}) {
  const out = new Map();
  if (!attr) return out;
  const docIds = [...new Set(candidates.flatMap((c) => c.documentIds || []))].slice(0, maxDocs);
  if (!docIds.length) return out;
  const { loadDocumentRowsMilvus } = await milvus();
  const rows = await loadDocumentRowsMilvus(docIds, { target: "rochester" });
  const byDoc = new Map();
  for (const r of rows) {
    const id = r.metadata?.documentId;
    if (!id) continue;
    if (!byDoc.has(id)) byDoc.set(id, []);
    byDoc.get(id).push(r);
  }
  const unitOf = { v: "V", a: "A", "ω": "Ω" };
  for (const c of candidates) {
    const found = [];
    for (const ch of (c.documentIds || []).flatMap((d) => byDoc.get(d) || [])) {
      for (const line of String(ch.text || "").split("\n")) {
        if (!attr.line.test(line)) continue;
        for (const v of valuesInLine(line, attr.base, attr.line, null)) {
          // Plausibility cap: "dropout … 3.3 V output" is not a 3.3 V dropout.
          if (v > 0 && (attr.max == null || v <= attr.max)) found.push({ v, line: line.replace(/\s+/g, " ").trim().slice(0, 140), page: ch.metadata?.page ?? null });
        }
      }
    }
    if (!found.length) continue;
    const best = found.reduce((a, b) => (b.v < a.v ? b : a));
    const unit = best.v < 1 && attr.base !== "ω" ? `m${unitOf[attr.base]}` : best.v < 1e-3 && attr.base === "a" ? "µA" : unitOf[attr.base];
    out.set(String(c.mpn || "").toUpperCase().replace(/[^A-Z0-9]/g, ""), { value: best.v, text: fmtVal(best.v, unit), page: best.page, line: best.line });
  }
  return out;
}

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

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight"];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Any qualitative requirement → a datasheet feature { key, text, pins? }:
 * "2-terminal" matches "2-terminal", "Two Terminal", "two‑terminal"; "open drain"
 * matches "open-drain"; LLM-supplied variants ("current output" ↔ "current-output
 * transducer") are alternatives. A leading count of terminals / pins / leads also
 * defines the pin count ("2-terminal" → pins 2).
 */
export function datasheetFeature(term = "", variants = []) {
  const phrases = [...new Set([term, ...(Array.isArray(variants) ? variants : [])].map((s) => String(s || "").trim()).filter((s) => s.length >= 2))];
  const alts = phrases
    .map((p) => {
      const words = p.toLowerCase().split(/[^a-z0-9µ+]+/).filter(Boolean);
      if (!words.length) return "";
      return words
        .map((w) => {
          const n = /^\d$/.test(w) ? Number(w) : NUMBER_WORDS.indexOf(w);
          return n >= 0 && n < NUMBER_WORDS.length ? `(?:${n}|${NUMBER_WORDS[n]})` : escapeRe(w);
        })
        .join("[^a-z0-9]{0,3}");
    })
    .filter(Boolean);
  if (!alts.length) return null;
  const count = String(term).toLowerCase().match(/^(\d|one|two|three|four|five|six|seven|eight)[^a-z0-9]{0,3}(?:terminals?|pins?|leads?)\b/);
  const pins = count ? (/^\d$/.test(count[1]) ? Number(count[1]) : NUMBER_WORDS.indexOf(count[1])) : undefined;
  return {
    key: String(term).trim().slice(0, 40),
    text: new RegExp(`(?<![a-z0-9])(?:${alts.join("|")})(?![a-z0-9])`, "i"),
    ...(pins ? { pins } : {}),
  };
}

/**
 * Device features the catalogue description never states but the datasheet does
 * ("2-terminal" temperature sensors: AD590 "2-terminal temperature-to-current
 * transducer", AD592 "Two Terminal Monolithic IC"). Each candidate qualifies by its
 * description, by its pin count (when the feature defines one) or by a line of its
 * own datasheet chunks; parts that cannot be confirmed are dropped.
 * @param {object[]} candidates part profiles
 * @param {{ key: string, text: RegExp, pins?: number }[]} features
 * @returns {Promise<object[]>} confirmed candidates with _spec entries
 */
const NEGATION_RE = /\b(?:not|no|never|avoid|unlike|instead\s+of|rather\s+than)\b|n['’]t\b/i;

export async function verifyDatasheetFeatures(candidates = [], features = [], { maxDocs = 120 } = {}) {
  if (!features.length || !candidates.length) return candidates;
  const quick = (c, f) => {
    if (f.text.test(String(c.description || ""))) return { requirement: null, found: `${f.key} (catalogue description)`, evidence: c.description, page: null };
    if (f.pins && Number(c.pins) === f.pins) return { requirement: null, found: `${f.key} (${f.pins}-pin package)`, evidence: c.package || "", page: null };
    return null;
  };
  const needDocs = candidates.filter((c) => features.some((f) => !quick(c, f)) && c.documentIds?.length);
  const docIds = [...new Set(needDocs.flatMap((c) => c.documentIds || []))].slice(0, maxDocs);
  const byDoc = new Map();
  if (docIds.length) {
    const { loadDocumentRowsMilvus } = await milvus();
    for (const r of await loadDocumentRowsMilvus(docIds, { target: "rochester" })) {
      const id = r.metadata?.documentId;
      if (!id) continue;
      if (!byDoc.has(id)) byDoc.set(id, []);
      byDoc.get(id).push(r);
    }
  }
  const famKey = (c) => String(c.generic || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const results = candidates.map((c) => {
    const chunks = (c.documentIds || []).flatMap((d) => byDoc.get(d) || []);
    return features.map((f) => {
      const q = quick(c, f);
      if (q) return q;
      // Strong: the device describing itself (page 1-2, no negation). Weak: a later page or
      // a sentence about another component ("Discrete two terminal diodes are not
      // recommended", LTC2996 p. 9). Strong evidence wins over weak for the same part.
      let weak = null;
      for (const ch of chunks) {
        const page = ch.metadata?.page ?? null;
        for (const l of String(ch.text || "").split("\n")) {
          if (!f.text.test(l)) continue;
          const hit = { requirement: null, found: `${f.key} (datasheet)`, evidence: l.replace(/\s+/g, " ").trim().slice(0, 140), page };
          if ((page == null || page <= 2) && !NEGATION_RE.test(l)) return hit;
          if (!weak) weak = { ...hit, weak: true };
        }
      }
      return weak;
    });
  });
  // Same die, other package / screening: the AD590KH/883B mil datasheet has no
  // "2-terminal" line, another member of its family (generic AD590) proves it.
  const famProof = new Map();
  candidates.forEach((c, i) => {
    const k = famKey(c);
    if (!k) return;
    results[i].forEach((chk, j) => {
      // A 2-lead package of the same die proves it as well (AD590KF → AD590KH TO-52).
      const prev = famProof.get(`${k}|${j}`);
      if (chk && (!prev || (prev.weak && !chk.weak))) famProof.set(`${k}|${j}`, { ...chk, found: `${features[j].key} (same family as ${c.mpn})` });
    });
  });
  const out = [];
  candidates.forEach((c, i) => {
    const checks = results[i].map((chk, j) => {
      const fam = famProof.get(`${famKey(c)}|${j}`);
      return chk && !chk.weak ? chk : fam && !fam.weak ? fam : chk || fam || null;
    });
    if (checks.every(Boolean)) out.push({ ...c, _spec: [...(c._spec || []), ...checks], _weakFeature: checks.some((x) => x.weak) });
  });
  // Enough strong matches: weak ones are dropped (else kept, so a sparse result still shows).
  const strong = out.filter((c) => !c._weakFeature);
  return strong.length >= 3 ? strong : out;
}

export function specRequirementText(reqs = []) {
  const sym = { at_least: "≥", at_most: "≤", about: "≈" };
  return reqs.map((r) => `${r.parameter ? `${r.parameter} ` : ""}${sym[r.comparison] || "≥"} ${r.value} ${r.unit}`).join("; ");
}
