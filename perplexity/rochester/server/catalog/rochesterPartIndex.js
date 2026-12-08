/**
 * Rochester part-profile index — catalogue metadata for every part that has a
 * datasheet in Milvus (built by scripts/rochesterPartIds.mjs +
 * rochester/scripts/rochesterPartProfiles.mjs → rochester/data/rochester_part_profiles.jsonl).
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
  path.join(__dirname, "..", "..", "data", "rochester_part_profiles.jsonl.gz"),
  path.join(__dirname, "..", "..", "data", "rochester_part_profiles.jsonl"),
];

let state = null; // { profiles, byKey, byGeneric, groups, mtime }

export const partKey = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Same MPN, or the same with an ordering / RoHS / packaging suffix (MAX708SEUA+ , AM27C512-55PI-G). */
export function sameOrSuffixPart(a = "", b = "") {
  const x = partKey(a);
  const y = partKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  return s.length >= 6 && l.startsWith(s) && l.length - s.length <= 4;
}

/**
 * A catalogue line spelled close to the typed MPN (long shared prefix) — never an unrelated
 * search hit: "DM54165J/883" resolved to the first live result, a SiTime oscillator.
 */
export function closeSpelling(a = "", b = "") {
  const x = partKey(a);
  const y = partKey(b);
  if (!x || !y) return false;
  let n = 0;
  while (n < Math.min(x.length, y.length) && x[n] === y[n]) n++;
  return n >= Math.max(6, Math.ceil(Math.min(x.length, y.length) * 0.7));
}

/** Pick the live catalogue product for a typed MPN: exact, else a close spelling, else none. */
export function pickLiveProduct(products = [], part = "") {
  const code = (p) => p?.fields?.ProductCode?.value ?? p?.fields?.ProductCode ?? p?.name ?? "";
  return (
    products.find((p) => partKey(code(p)) === partKey(part)) ||
    products.find((p) => sameOrSuffixPart(code(p), part)) ||
    products.find((p) => closeSpelling(code(p), part)) ||
    null
  );
}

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
/**
 * One row per company: catalogue codes (all acquired brands), the names a user
 * types, and per-brand codes ("Maxim" → MAX parts first, still within ADI).
 * Codes come from the catalogue (top ~90 by part count, 2026-11-30). A missing
 * company here made "only Microchip / Toshiba" return nothing (codes MIC / TOS).
 */
const COMPANIES = [
  { fam: "ADI", codes: ["ANA", "ADI", "MAX", "MXM", "LIN", "LTC", "DAL", "DSC", "HTT", "PMI"],
    names: /\b(analog\s*devices?|adi|maxim(?:\s*integrated)?|linear\s*tech\w*|ltc|dallas|hittite)\b|^analog$/i,
    brands: [[/\bmaxim\b/i, ["MAX", "MXM"]], [/\blinear\s*tech\w*|\bltc\b/i, ["LIN", "LTC"]], [/\bdallas\b/i, ["DAL", "DSC"]], [/\bhittite\b/i, ["HTT"]]] },
  { fam: "TI", codes: ["TIS", "NSC", "BUR", "BEN", "UNI", "LMN"],
    names: /\b(texas\s*instruments?|ti|national\s*semi\w*|burr[\s-]?brown|unitrode|benchmarq|luminary)\b/i,
    brands: [[/\bnational\b/i, ["NSC"]], [/\bburr/i, ["BUR"]], [/\bunitrode\b/i, ["UNI"]], [/\bbenchmarq\b/i, ["BEN"]]] },
  { fam: "ONSEMI", codes: ["ONS", "FSC", "SNY", "CSI"],
    names: /\b(on\s*semi\w*|onsemi|fairchild|sanyo|catalyst)\b/i,
    brands: [[/\bfairchild\b/i, ["FSC"]], [/\bsanyo\b/i, ["SNY"]], [/\bcatalyst\b/i, ["CSI"]]] },
  { fam: "INFINEON", codes: ["INF", "IRF", "CYP", "SPA", "SIE", "RAM", "SIM"],
    names: /\b(infineon|international\s*rectifier|irf|cypress|spansion|siemens|ramtron|simtek)\b/i,
    brands: [[/\binternational\s*rectifier|\birf\b/i, ["IRF"]], [/\bcypress\b/i, ["CYP"]], [/\bspansion\b/i, ["SPA"]]] },
  { fam: "NXP", codes: ["NXP", "FRE", "MOT", "PHI"],
    names: /\b(nxp|freescale|motorola|philips)\b/i,
    brands: [[/\bfreescale\b/i, ["FRE"]], [/\bmotorola\b/i, ["MOT"]], [/\bphilips\b/i, ["PHI"]]] },
  { fam: "RENESAS", codes: ["RNS", "ISL", "IDT", "HAR", "XCR", "ELA", "QSI", "NEC"],
    names: /\b(renesas|intersil|idt|integrated\s*device|harris|xicor|elantec|quality\s*semi\w*|nec)\b/i,
    brands: [[/\bintersil\b/i, ["ISL"]], [/\bidt\b|integrated\s*device/i, ["IDT"]], [/\bharris\b/i, ["HAR"]]] },
  { fam: "STM", codes: ["STM"], names: /\b(st\s*micro\w*|stmicro\w*|stm|st)\b/i },
  { fam: "NEX", codes: ["NEX", "WEE"], names: /\b(nexperia|ween)\b/i },
  { fam: "MICROCHIP", codes: ["MIC", "ATM", "MCL", "SMC", "MSC", "SST"],
    names: /\b(microchip|atmel|micrel|smsc|microsemi|supertex|sst|silicon\s*storage)\b/i,
    brands: [[/\batmel\b/i, ["ATM"]], [/\bmicrel\b/i, ["MCL"]], [/\bsmsc\b/i, ["SMC"]], [/\bmicrosemi\b/i, ["MSC"]]] },
  { fam: "TOSHIBA", codes: ["TOS"], names: /\btoshiba\b/i },
  { fam: "ROHM", codes: ["ROH"], names: /\b(rohm|lapis)\b/i },
  { fam: "SKYWORKS", codes: ["SKY"], names: /\bskyworks\b/i },
  { fam: "ISSI", codes: ["ISS"], names: /\b(issi|integrated\s*silicon)\b/i },
  { fam: "SITIME", codes: ["SIT"], names: /\bsitime\b/i },
  { fam: "ALLEGRO", codes: ["ALL"], names: /\ballegro\b/i },
  { fam: "AMS", codes: ["AMS"], names: /\b(ams(?:[\s-]*osram)?|osram)\b/i },
  { fam: "INTEL", codes: ["INT", "ALT"], names: /\b(intel|altera)\b/i, brands: [[/\baltera\b/i, ["ALT"]]] },
  { fam: "AMD", codes: ["AMD", "XLX"], names: /\b(amd|advanced\s*micro\s*devices|xilinx)\b/i, brands: [[/\bxilinx\b/i, ["XLX"]]] },
  { fam: "LATTICE", codes: ["LAT", "SLB", "VAN"], names: /\b(lattice|siliconblue|vantis)\b/i },
  { fam: "MICRON", codes: ["MCN"], names: /\bmicron\b/i },
  { fam: "NISSHINBO", codes: ["NIS", "RIC"], names: /\b(nisshinbo|njr|new\s*japan\s*radio|ricoh)\b/i, brands: [[/\bricoh\b/i, ["RIC"]]] },
  { fam: "MAXLINEAR", codes: ["MXL", "SIP", "LAN"], names: /\b(maxlinear|exar|sipex|lantiq)\b/i },
  { fam: "CIRRUS", codes: ["CIR", "WOL"], names: /\b(cirrus(?:\s*logic)?|wolfson)\b/i, brands: [[/\bwolfson\b/i, ["WOL"]]] },
  { fam: "SEMTECH", codes: ["SET"], names: /\bsemtech\b/i },
  { fam: "AMPLEON", codes: ["AMP"], names: /\bampleon\b/i },
  { fam: "UBLOX", codes: ["UBL"], names: /\bu[\s-]?blox\b/i },
  { fam: "QORVO", codes: ["QVO"], names: /\b(qorvo|triquint|rfmd)\b/i },
  { fam: "ZILOG", codes: ["ZLG", "LLF"], names: /\bzilog\b/i },
  { fam: "BROADCOM", codes: ["BDC", "AVG", "PMA", "AGE", "LUC"], names: /\b(broadcom|avago|agilent|agere|lucent)\b/i },
  { fam: "WOLFSPEED", codes: ["WOS"], names: /\b(wolfspeed|cree)\b/i },
  { fam: "ABRACON", codes: ["ABR"], names: /\babracon\b/i },
  { fam: "DIODES", codes: ["PER", "DIO"], names: /\b(diodes\s*inc\w*|pericom)\b/i },
  { fam: "GSI", codes: ["GSI", "GAL"], names: /\b(gsi\s*tech\w*|galvantech)\b/i },
  // Rochester-built parts (catalogue manufacturer "Rochester Electronics", code REI).
  // Never read from free text: "Rochester" names the site in most questions —
  // applyTurnOverrides decides when the user asked for Rochester as the maker.
  { fam: "REI", codes: ["REI"], names: /^(?:rochester(?:\s*electronics)?|rei)$/i, noTextScan: true },
];
const MANUFACTURER_FAMILY = Object.fromEntries(COMPANIES.flatMap((c) => c.codes.map((code) => [code, c.fam])));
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
export function familiesForManufacturerName(name = "") {
  const out = new Set();
  const s = String(name || "").trim();
  if (!s) return out;
  for (const c of COMPANIES) if (c.names.test(s)) out.add(c.fam);
  // A catalogue code typed directly ("TIS", "ONS", "TOS").
  if (!out.size && /^[A-Z]{3}$/i.test(s) && MANUFACTURER_FAMILY[s.toUpperCase()]) out.add(MANUFACTURER_FAMILY[s.toUpperCase()]);
  return out;
}

/**
 * The manufacturer a message asks for ("… from Texas Instruments", "only onsemi",
 * "Microchip 8-bit MCUs"), or "" — a backstop when the resolver leaves manufacturer
 * empty (seen: "replacement for STM806SM6F from Texas Instruments" → manufacturer "",
 * different_manufacturer true → ADI / Renesas parts). Exclusions ("not TI", "other than
 * onsemi") never count. Short names (TI, ST, ADI, AMD …) need a cue word around them.
 */
const MFR_NEGATION_RE = /\b(?:not|no|except|excluding|besides|other\s+than|instead\s+of|apart\s+from|rather\s+than|non|without)\s+(?:from\s+|by\s+|the\s+)?$/i;
const MFR_CUE_BEFORE_RE = /\b(?:from|by|only|of|made\s+by|manufactured\s+by|brand)\s+$/i;
const MFR_CUE_AFTER_RE = /^\s*(?:parts?|devices?|chips?|ics?|only|brand|components?)\b/i;
export function manufacturerNamedInText(text = "") {
  // Exactly one company asked for; two or more ("TI vs ADI") is not a filter.
  const found = manufacturersNamedInText(text);
  return found.length === 1 ? found[0].name : "";
}
function manufacturersNamedInText(text = "") {
  const s = String(text || "");
  const out = [];
  for (const c of COMPANIES) {
    if (c.noTextScan) continue;
    const re = new RegExp(c.names.source, c.names.flags.includes("g") ? c.names.flags : `${c.names.flags}g`);
    for (const m of s.matchAll(re)) {
      const name = m[0].trim();
      if (!name) continue;
      const before = s.slice(Math.max(0, m.index - 30), m.index);
      if (MFR_NEGATION_RE.test(before)) continue;
      const after = s.slice(m.index + m[0].length, m.index + m[0].length + 20);
      if (name.length <= 4 && !(MFR_CUE_BEFORE_RE.test(before) || MFR_CUE_AFTER_RE.test(after))) continue;
      out.push({ name, fam: c.fam });
      break;
    }
  }
  return out;
}

/** Every catalogue code of the company the user named ("Microchip" → MIC, ATM, MCL …); empty when unknown. */
export function manufacturerCodesForName(name = "") {
  const fams = familiesForManufacturerName(name);
  return COMPANIES.filter((c) => fams.has(c.fam)).flatMap((c) => c.codes);
}

/** Codes of the brand the user named inside a company ("Maxim" → MAX, MXM); empty for the company itself. */
export function brandCodesForManufacturerName(name = "") {
  const out = new Set();
  for (const c of COMPANIES) for (const [re, codes] of c.brands || []) if (re.test(String(name || ""))) codes.forEach((x) => out.add(x));
  return out;
}

function manufacturerMatches(p, name) {
  const fams = familiesForManufacturerName(name);
  if (fams.size) return sharesFamily(p.manufacturer, fams);
  // Unknown company: its name in the code / description (never everything, never nothing silently).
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

const RELEVANCE_RANKS = 25;
const inStockSnapshot = (p) => /^in stock/i.test(String(p.stockingOption || "").trim());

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
  // "Maxim supervisors": all of ADI qualifies, original Maxim parts rank first.
  const brandCodes = brandCodesForManufacturerName(q.manufacturer);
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
    // The user named the group ("8-bit", "EPROM"): a description match outside it is not enough.
    if (q.strictGroups && groups.size && !inGroup) continue;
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
    if (brandCodes.size && String(p.manufacturer || "").toUpperCase().split(/[;,\s]+/).some((c) => brandCodes.has(c))) score += 4;
    // Datasheet relevance to the user's own words outweighs stock (+2): the top
    // document gets +6, falling to 0 at rank 25 (q.docRelevance: Milvus doc ranking).
    let rel = null;
    let relBonus = 0;
    if (q.docRelevance?.size) {
      for (const d of p.documentIds || []) {
        const r = q.docRelevance.get(d);
        if (r && (!rel || r.rank < rel.rank)) rel = r;
      }
      // Few ranked documents (4 Renesas regulator datasheets, none rad-hard): rank 1 means little.
      if (rel) relBonus = Math.max(0, 6 * (1 - (rel.rank - 1) / RELEVANCE_RANKS)) * Math.min(1, q.docRelevance.size / 15);
      score += relBonus;
    }
    const stockBonus = q.preferInStock !== false && inStockSnapshot(p) ? 2 : 0;
    score += stockBonus;
    if (p.datasheetUrl) score += 0.5;
    scored.push({ p, score, desc, rel, stockBonus, relBonus });
  }
  // Ties: datasheet relevance, then a datasheet at all, then in stock — stock VOLUME only last
  // (1.8M pcs of a general-purpose part is not a better match than 222 pcs of the right one).
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (a.rel?.rank ?? 1e9) - (b.rel?.rank ?? 1e9) ||
      (b.p.documentIds?.length ? 1 : 0) - (a.p.documentIds?.length ? 1 : 0) ||
      (inStockSnapshot(b.p) ? 1 : 0) - (inStockSnapshot(a.p) ? 1 : 0) ||
      (b.p.onHandSnapshot || 0) - (a.p.onHandSnapshot || 0)
  );
  // Variety: a few orderable variants per family, not 10 packaging options of one die.
  // Relevance decides WHICH device (family order = its best member); stock decides WHICH
  // orderable variant of that device is shown (AD590KF/883B 38,856 pcs before AD590LH 2 pcs —
  // same die, same datasheet relevance).
  const perFamily = q.perFamily || 2;
  const families = new Map();
  for (const s of scored) {
    const fam = partKey(s.p.generic) || partKey(s.p.mpn);
    if (!families.has(fam)) families.set(fam, []);
    families.get(fam).push(s);
  }
  // Inside a family the datasheets differ (AD590KF/883B mil spec vs AD590): neither their
  // relevance nor stock picks the variant first — the request (package, description) does.
  const withoutStock = (s) => s.score - (s.stockBonus || 0) - (s.relBonus || 0);
  const out = [];
  for (const members of families.values()) {
    members.sort(
      (a, b) =>
        withoutStock(b) - withoutStock(a) ||
        (inStockSnapshot(b.p) ? 1 : 0) - (inStockSnapshot(a.p) ? 1 : 0) ||
        (b.p.onHandSnapshot || 0) - (a.p.onHandSnapshot || 0)
    );
    for (const { p, score, desc, rel } of members.slice(0, perFamily)) {
      out.push({ ...p, _score: score, ...(desc ? { _desc: desc } : {}), ...(rel ? { _relevance: rel } : {}) });
      if (out.length >= (q.limit || 30)) return out;
    }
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
  { limit = 12, preferInStock = true, originalProfile = null, excludeKeys = [], excludeManufacturers = [], manufacturer = "", profiles = null } = {}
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
    // "a replacement for X from TI": only that company's parts.
    if (manufacturer && !manufacturerMatches(p, manufacturer)) continue;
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
