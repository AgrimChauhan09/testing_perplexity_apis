/**
 * Rochester part-profile index — catalogue metadata for every part that has a
 * datasheet in Milvus (built by scripts/rochesterPartIds.mjs +
 * scripts/rochesterPartProfiles.mjs → server/data/rochester_part_profiles.jsonl).
 *
 * The 1.09M datasheet chunks have no device-category metadata, and the
 * commerce keyword search is OR-matching ("high side gate driver" → 39k Logic
 * Gates). This index answers "which parts are gate drivers / supervisors / …"
 * and "what is similar to STM806SM6F" from the catalogue's own fields
 * (Technology Group / Subcategory, Description, Package). Stock and price are
 * never taken from here — the caller fetches them live for the shortlisted ids.
 */
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Compact gzipped index (deployed; ~410k storefront parts) first, then the raw crawl output.
const DEFAULT_FILES = [
  path.join(__dirname, "data", "rochester_part_profiles.jsonl.gz"),
  path.join(__dirname, "data", "rochester_part_profiles.jsonl"),
];

let state = null; // { profiles, byKey, byGeneric, groups, mtime }

export const partKey = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Lowercase words; "High-Side" → "high-side", "highside", "high", "side". */
export function textTokens(text = "") {
  const out = new Set();
  for (const raw of String(text || "").toLowerCase().split(/[\s,;/()|]+/)) {
    const w = raw.replace(/^[^a-z0-9µ]+|[^a-z0-9µ%]+$/g, "");
    if (!w) continue;
    out.add(w);
    if (w.includes("-")) {
      out.add(w.replace(/-/g, ""));
      for (const part of w.split("-")) if (part) out.add(part);
    }
  }
  return out;
}

/** Phrase match on normalised text: "high side" matches "High-Side", "highside". */
/**
 * A term that names a part family / architecture ("68000", "80C186", "74HC4067",
 * "ADSP-21xx", "Cortex-A9", "ARM") — kept as a hard filter. Everything else
 * ("low noise", "rail-to-rail", "16-channel", "high-speed") ranks, and only
 * filters while enough parts remain (rochesterPartSource.requirementCandidates).
 */
export function isIdentifierTerm(term = "") {
  const s = String(term || "").trim();
  if (!s) return false;
  if (/^\d+(?:\.\d+)?\s*-?\s*(?:v|mv|a|ma|ua|w|mw|bit|bits|ch|channel|channels|mhz|khz|ghz|mbps|kbps|gbps|kbit|mbit|gbit|ns|us|ms|pin|pins|°c|c)$/i.test(s)) return false;
  // one token ("80C186", "ADSP-21xx", "Cortex-A9"); "single 5 V supply" is a phrase, not a family
  if (!/\s/.test(s) && /\d/.test(s) && /[a-z]/i.test(s) && s.replace(/[^a-z0-9]/gi, "").length >= 4) return true;
  if (/^\d{4,}$/.test(s)) return true;
  return /^(?:arm|cortex(?:-?[amr])?|powerpc|power\s*architecture|mips|risc-?v|x86|sparc|8051|avr|pic|msp430|coldfire|powerquicc|transputer|hotlink)$/i.test(s);
}

export function phraseIn(text = "", phrase = "") {
  const norm = (s) => ` ${String(s || "").toLowerCase().replace(/[^a-z0-9.%µ]+/g, " ").replace(/\s+/g, " ").trim()} `;
  const t = norm(text);
  const p = norm(phrase).trim();
  if (!p) return true;
  if (t.includes(` ${p} `)) return true;
  const joined = p.replace(/ /g, "");
  return joined.length >= 4 && t.replace(/ /g, "").includes(joined);
}

function profilesPath(env = process.env) {
  return env.ROCHESTER_PART_PROFILES || DEFAULT_FILES.find((f) => fs.existsSync(f)) || DEFAULT_FILES[0];
}

export function loadPartIndex({ env = process.env, force = false } = {}) {
  const file = profilesPath(env);
  let mtime = 0;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
  if (state && !force && state.mtime === mtime) return state;
  const profiles = [];
  const buf = fs.readFileSync(file);
  const text = file.endsWith(".gz") ? zlib.gunzipSync(buf).toString("utf8") : buf.toString("utf8");
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const p = JSON.parse(line);
      if (!p?.productId || p.active === false) continue;
      p._blob = `${p.description || ""} ${p.group || ""} ${p.subcategory || ""}`;
      profiles.push(p);
    } catch {
      /* skip torn line */
    }
  }
  const byKey = new Map();
  const byGeneric = new Map();
  const groups = new Map();
  for (const p of profiles) {
    for (const k of [partKey(p.mpn), partKey(p.sku)]) if (k && !byKey.has(k)) byKey.set(k, p);
    const g = partKey(p.generic);
    if (g) {
      if (!byGeneric.has(g)) byGeneric.set(g, []);
      byGeneric.get(g).push(p);
    }
    if (p.group) groups.set(p.group, (groups.get(p.group) || 0) + 1);
  }
  state = { profiles, byKey, byGeneric, groups, mtime, file };
  console.info(`[part index] ${profiles.length} profiles, ${groups.size} technology groups from ${path.basename(file)}`);
  return state;
}

/** Catalogue technology groups (most common first) — the query resolver picks from these. */
export function technologyGroups({ min = 3 } = {}) {
  const s = loadPartIndex();
  if (!s) return [];
  return [...s.groups.entries()].filter(([, n]) => n >= min).sort((a, b) => b[1] - a[1]).map(([g]) => g);
}

/**
 * The device phrase a technology group's descriptions start with ("IGBT/MOSFET
 * Drivers" → "gate driver"), so parts filed under another group (LM5109 under
 * Operational Amplifiers, FAN7171 under Bridge Drivers) still match by description.
 */
const groupPhraseCache = new Map();
export function groupDevicePhrases(groups = [], { max = 1 } = {}) {
  const s = loadPartIndex();
  if (!s) return [];
  const out = [];
  for (const g of groups) {
    const key = String(g).toLowerCase();
    if (!groupPhraseCache.has(key)) {
      const counts = new Map();
      let total = 0;
      for (const p of s.profiles) {
        if (String(p.group).toLowerCase() !== key) continue;
        const words = String(p.description || "").toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/\s+/).filter(Boolean);
        if (words.length < 2 || /\d/.test(words[0])) continue;
        const phrase = `${words[0]} ${words[1]}`;
        counts.set(phrase, (counts.get(phrase) || 0) + 1);
        total++;
      }
      const best = [...counts.entries()].sort((a, b) => b[1] - a[1]).filter(([, n]) => total && n / total >= 0.25).map(([ph]) => ph);
      groupPhraseCache.set(key, best);
    }
    out.push(...groupPhraseCache.get(key).slice(0, max));
  }
  return [...new Set(out)];
}

/** Profile of an orderable part / SKU, else the closest catalogue part of its family. */
export function findPartProfile(part = "") {
  const s = loadPartIndex();
  const key = partKey(part);
  if (!s || key.length < 3) return null;
  if (s.byKey.has(key)) return s.byKey.get(key);
  // "STM806SM6F" typed with a suffix the catalogue spells differently: longest catalogue key that prefixes it, or the reverse.
  let best = null;
  for (const [k, p] of s.byKey) {
    if (k.length < 5) continue;
    if ((key.startsWith(k) || k.startsWith(key)) && (!best || Math.abs(k.length - key.length) < Math.abs(partKey(best.mpn).length - key.length))) best = p;
  }
  return best;
}

// Snapshot ranking hint only ("Future Stock" / on-hand reserved is not stock); answers use live stock.
/**
 * Catalogue manufacturer codes → company after acquisitions ("ANA;MAX" = Analog
 * Devices, original Maxim). "A different manufacturer" must exclude the whole company.
 */
const MANUFACTURER_FAMILY = {
  ANA: "ADI", ADI: "ADI", MAX: "ADI", MXM: "ADI", LIN: "ADI", LTC: "ADI", DAL: "ADI", DSC: "ADI", HTT: "ADI", PMI: "ADI",
  TIS: "TI", NSC: "TI", BUR: "TI", BEN: "TI", UNI: "TI",
  ONS: "ONSEMI", FSC: "ONSEMI", SNY: "ONSEMI",
  INF: "INFINEON", IRF: "INFINEON", CYP: "INFINEON", SPA: "INFINEON", SIE: "INFINEON",
  NXP: "NXP", FRE: "NXP", MOT: "NXP",
  RNS: "RENESAS", ISL: "RENESAS", IDT: "RENESAS", HAR: "RENESAS", XCR: "RENESAS", ELA: "RENESAS",
};
export function manufacturerFamilies(code = "") {
  return new Set(
    String(code || "")
      .toUpperCase()
      .split(/[;,\s]+/)
      .filter(Boolean)
      .map((c) => MANUFACTURER_FAMILY[c] || c)
  );
}
const sharesFamily = (code, families) => [...manufacturerFamilies(code)].some((f) => families.has(f));

/** User-typed manufacturer name → catalogue families ("Texas Instruments" → TI; codes are TIS / NSC / BUR …). */
const MANUFACTURER_NAME_FAMILY = [
  [/\b(texas\s*instruments?|ti|national\s*semi\w*|burr[\s-]?brown|unitrode|benchmarq)\b/i, "TI"],
  [/\b(analog\s*devices?|adi|maxim|linear\s*tech\w*|ltc|dallas|hittite)\b/i, "ADI"],
  [/\b(on\s*semi\w*|onsemi|fairchild)\b/i, "ONSEMI"],
  [/\b(infineon|international\s*rectifier|irf|cypress|spansion)\b/i, "INFINEON"],
  [/\b(nxp|freescale|motorola)\b/i, "NXP"],
  [/\b(renesas|intersil|idt|harris)\b/i, "RENESAS"],
  [/\b(st\s*micro\w*|stmicro\w*|stm|st)\b/i, "STM"],
  [/\b(nexperia)\b/i, "NEX"],
];
export function familiesForManufacturerName(name = "") {
  const out = new Set();
  for (const [re, fam] of MANUFACTURER_NAME_FAMILY) if (re.test(String(name))) out.add(fam);
  // A catalogue code typed directly ("TIS", "ONS").
  for (const f of manufacturerFamilies(String(name).trim().split(/\s+/)[0])) if (/^[A-Z]{2,4}$/.test(f) && !out.size) out.add(f);
  return out;
}
function manufacturerMatches(p, name) {
  const fams = familiesForManufacturerName(name);
  if (fams.size && sharesFamily(p.manufacturer, fams)) return true;
  return `${p.manufacturer} ${p.description}`.toLowerCase().includes(String(name).toLowerCase());
}

const isRochesterBuilt = (p) => /(?:^|[;,\s])REI(?:$|[;,\s])/i.test(String(p.manufacturer || ""));

/**
 * A must / prefer term in the description, group, subcategory or — for family
 * terms — inside the part number: "68000" ↔ "MC68000 Family", "80C186" ↔ "EN80C186XL-20",
 * "ADSP-21xx" ↔ "ADSP21xx".
 */
export function mustTermHit(p, term = "") {
  if (p._blob == null) p._blob = `${p.description || ""} ${p.group || ""} ${p.subcategory || ""}`;
  if (phraseIn(p._blob, term)) return true;
  if (!isIdentifierTerm(term)) return false;
  const key = String(term).toUpperCase().replace(/X+$/i, "").replace(/[^A-Z0-9]/g, "");
  if (key.length < 3) return false;
  const hay = `${partKey(p.mpn)} ${partKey(p.generic)} ${String(p.description || "").toUpperCase().replace(/[^A-Z0-9 ]/g, "")}`;
  return hay.includes(key);
}

const inStockSnapshot =(p) => /^in stock/i.test(String(p.stockingOption || "").trim());

/**
 * Candidate parts for a resolved requirement.
 * @param {{ groups?: string[], deviceTerms?: string[], mustTerms?: string[], anyTerms?: string[],
 *   packageHint?: string, manufacturer?: string, excludeKeys?: string[], preferInStock?: boolean, limit?: number,
 *   perFamily?: number }} q
 */
export function findPartsByRequirement(q = {}) {
  // q.profiles: a candidate pool from another source (MongoDB / live search); else the in-memory index.
  const profiles = q.profiles || loadPartIndex()?.profiles;
  if (!profiles) return [];
  const groups = new Set((q.groups || []).map((g) => String(g).toLowerCase()));
  const device = (q.deviceTerms || []).filter(Boolean);
  const must = (q.mustTerms || []).filter(Boolean);
  const mustIds = must.filter(isIdentifierTerm);
  const mustWords = must.filter((m) => !isIdentifierTerm(m));
  const any = (q.anyTerms || []).filter(Boolean);
  const exclude = new Set((q.excludeKeys || []).map(partKey));
  const excludeMfr = new Set((q.excludeManufacturers || []).flatMap((m) => [...manufacturerFamilies(m)]));
  const mfr = String(q.manufacturer || "").toLowerCase();
  const pkg = String(q.packageHint || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!groups.size && !device.length) return [];
  const scored = [];
  for (const p of profiles) {
    if (p._blob == null) p._blob = `${p.description || ""} ${p.group || ""} ${p.subcategory || ""}`;
    // Datasheet-verified requirements (600 V …) need a datasheet in Milvus.
    if (q.requireDocs && !p.documentIds?.length) continue;
    if (exclude.has(partKey(p.mpn))) continue;
    if (excludeMfr.size && sharesFamily(p.manufacturer, excludeMfr)) continue;
    // Resolver "groups" are sometimes catalogue subcategories ("Optocouplers/Photo Ics").
    const inGroup = groups.size && (groups.has(String(p.group).toLowerCase()) || groups.has(String(p.subcategory).toLowerCase()));
    // Catalogue grouping is noisy (LM5109 half-bridge driver filed under Operational Amplifiers):
    // the device phrase in the description qualifies a part too.
    const deviceHit = device.some((d) => phraseIn(p.description, d));
    if (!inGroup && !deviceHit) continue;
    // Family terms are alternatives ("80C186" or "80C188"); descriptive terms all apply.
    if (mustIds.length && !mustIds.some((m) => mustTermHit(p, m))) continue;
    if (mustWords.length && !mustWords.every((m) => mustTermHit(p, m))) continue;
    // Rochester-built (REI) parts are licensed continuations of the original maker's
    // devices (MC68020 from Motorola, 80C186 from Intel): a family term qualifies them.
    if (mfr && !manufacturerMatches(p, mfr) && !(isRochesterBuilt(p) && must.some(isIdentifierTerm))) continue;
    // Catalogue-description spec check (regulators: "Fixed 1 REG 3.3V 500mA"):
    // false = contradicts the request, "confirmed" = matches, else unknown.
    const desc = typeof q.descriptionCheck === "function" ? q.descriptionCheck(p) : null;
    if (desc === false) continue;
    // In the group already qualifies; the device phrase then only adds a little — otherwise
    // "Op Amp Standard" (+3) outranked the requested "rail-to-rail" parts (+anyTerms).
    let score = (inGroup ? 3 : 0) + (deviceHit ? (inGroup ? 1 : 3) : 0) + (desc === "confirmed" ? 4 : 0);
    for (const a of any) if (mustTermHit(p, a)) score += q.anyWeight || 1.5;
    // A different device kind filed in the same group (isolated gate drivers among optocouplers).
    for (const a of q.avoidTerms || []) if (phraseIn(p._blob, a)) score -= 6;
    if (pkg && String(p.package).toLowerCase().replace(/[^a-z0-9]/g, "").includes(pkg)) score += 2;
    if (q.preferInStock !== false && inStockSnapshot(p)) score += 2;
    if (p.datasheetUrl) score += 0.5;
    scored.push({ p, score, desc });
  }
  scored.sort((a, b) => b.score - a.score || (b.p.onHandSnapshot || 0) - (a.p.onHandSnapshot || 0));
  // Variety: a few orderable variants per family, not 10 packaging options of one die.
  const perFamily = q.perFamily || 2;
  const seen = new Map();
  const out = [];
  for (const { p, score, desc } of scored) {
    const fam = partKey(p.generic) || partKey(p.mpn);
    const n = seen.get(fam) || 0;
    if (n >= perFamily) continue;
    seen.set(fam, n + 1);
    out.push({ ...p, _score: score, ...(desc ? { _desc: desc } : {}) });
    if (out.length >= (q.limit || 30)) break;
  }
  return out;
}

const SPEC_TOKEN_RE = /(\d+(?:\.\d+)?)\s*(v|a|ma|ua|µa|w|mw|ohm|Ω|k|m|mhz|khz|ghz|%|ns|us|ms|bit|ch|°c)\b/gi;
export function specTokens(text = "") {
  const out = new Set();
  for (const m of String(text).matchAll(SPEC_TOKEN_RE)) out.add(`${Number(m[1])}${m[2].toLowerCase()}`);
  return out;
}
/** Same unit and within 1 % ("2.925v" ≈ "2.93v" — catalogue descriptions round differently). */
function nearSpec(token, set) {
  const m = /^(\d+(?:\.\d+)?)(.+)$/.exec(token);
  if (!m) return false;
  const v = Number(m[1]);
  for (const t of set) {
    const n = /^(\d+(?:\.\d+)?)(.+)$/.exec(t);
    if (n && n[2] === m[2] && v > 0 && Math.abs(Number(n[1]) - v) / v <= 0.01) return true;
  }
  return false;
}

/** First 3-5 digit run after the letter prefix: "STM806SM6F" → "806", "LM317T" → "317". */
export function coreNumber(mpn = "") {
  return (String(mpn).toUpperCase().match(/^[A-Z]{1,5}(\d{3,5})/) || [])[1] || "";
}

export function packageFamily(pkg = "") {
  const m = String(pkg).toUpperCase().match(/(SOIC|SOP|SSOP|TSSOP|MSOP|QFN|DFN|QFP|LQFP|TQFP|BGA|DIP|PDIP|SOT|TO|SC|LCC|PLCC|CDIP|CERDIP|CFP|SON|WSON|VSON|UQFN|WLCSP|DPAK|D2PAK)[- ]?\d*/);
  return m ? m[1] : "";
}

/**
 * Drop-in / functional replacement candidates for a part: same technology
 * group (or same device words), ranked by shared description words, the same
 * spec values (2.925V threshold, 8-pin) and package family; in-stock first.
 */
/** Profile from a live catalogue product record (parts whose datasheet is not in Milvus are not in the index). */
export function profileFromCatalogProduct(p = {}) {
  const f = p.fields || {};
  const v = (k) => {
    const x = f[k];
    return String((x && typeof x === "object" && "value" in x ? x.value : x) ?? "").trim();
  };
  return {
    productId: p.id,
    mpn: v("ProductCode"),
    generic: v("ProductGeneric__c"),
    sku: v("StockKeepingUnit"),
    manufacturer: v("Manufacturer__c"),
    description: v("Description"),
    category: v("TechnologyCategory__c"),
    subcategory: v("TechnologySubcategory__c"),
    group: v("TechnologyGroup__c"),
    package: v("PackageType__c"),
    pins: Number(v("PackagePinCount__c")) || null,
    stockingOption: v("StockingOptions__c"),
    datasheetUrl: v("DataSheetURL__c"),
    live: true,
  };
}

export function findReplacementCandidates(
  part = "",
  { limit = 12, preferInStock = true, originalProfile = null, excludeKeys = [], excludeManufacturers = [], profiles = null } = {}
) {
  const pool = profiles || loadPartIndex()?.profiles;
  const orig = originalProfile || (profiles ? null : findPartProfile(part));
  if (!pool || !orig) return { original: null, candidates: [] };
  const origWords = new Set([...textTokens(orig.description)].filter((w) => w.length >= 3 && !/^\d/.test(w)));
  const origSpecs = specTokens(orig.description);
  const origPkg = packageFamily(orig.package);
  const origKey = partKey(orig.mpn);
  const origCore = coreNumber(orig.mpn);
  const skip = new Set(excludeKeys.map(partKey));
  const skipMfr = new Set(excludeManufacturers.flatMap((m) => [...manufacturerFamilies(m)]));
  const scored = [];
  for (const p of pool) {
    const k = partKey(p.mpn);
    if (k === origKey || skip.has(k)) continue;
    if (skipMfr.size && sharesFamily(p.manufacturer, skipMfr)) continue;
    const sameGroup = orig.group && p.group === orig.group;
    const sameSub = orig.subcategory && p.subcategory === orig.subcategory;
    if (!sameGroup && !sameSub) continue;
    const words = textTokens(p.description);
    let shared = 0;
    for (const w of origWords) if (words.has(w)) shared++;
    const wordSim = origWords.size ? shared / origWords.size : 0;
    if (wordSim < 0.34) continue;
    const specs = specTokens(p.description);
    let specHits = 0;
    for (const t of origSpecs) if (specs.has(t) || nearSpec(t, specs)) specHits++;
    // Same unit, different value (1.1V vs the original 2.925V threshold): not the same part.
    let specMiss = 0;
    for (const t of origSpecs) {
      const unit = t.replace(/^[\d.]+/, "");
      if (!(specs.has(t) || nearSpec(t, specs)) && [...specs].some((x) => x.replace(/^[\d.]+/, "") === unit)) specMiss++;
    }
    const samePkg = origPkg && packageFamily(p.package) === origPkg;
    const samePins = orig.pins && p.pins === orig.pins;
    const sameFamily = partKey(p.generic) && partKey(p.generic) === partKey(orig.generic);
    // Second sources keep the core number: STM806 ↔ MAX806, LM317 ↔ LT317 / NCV317.
    const sameCore = Boolean(origCore) && coreNumber(p.mpn) === origCore;
    let score = (sameGroup ? 3 : 1) + wordSim * 4 + specHits * 3 - specMiss * 2 + (samePkg ? 2 : 0) + (samePins ? 1 : 0) + (sameCore ? 3 : 0);
    if (preferInStock && inStockSnapshot(p)) score += 2.5;
    scored.push({
      p,
      score,
      match: { sameGroup, samePackageFamily: Boolean(samePkg), samePinCount: Boolean(samePins), sharedSpecs: specHits, sameFamily: Boolean(sameFamily), sameCoreNumber: sameCore },
    });
  }
  scored.sort((a, b) => b.score - a.score);
  const seen = new Map();
  const candidates = [];
  for (const { p, score, match } of scored) {
    const fam = partKey(p.generic) || partKey(p.mpn);
    const n = seen.get(fam) || 0;
    if (n >= 2) continue;
    seen.set(fam, n + 1);
    candidates.push({ ...p, _score: score, _match: match });
    if (candidates.length >= limit) break;
  }
  return { original: orig, candidates };
}
