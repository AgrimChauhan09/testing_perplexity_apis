/**
 * Advanced Energy product recommendation: requirement extraction → catalogue
 * candidates of the asked product CATEGORY → datasheet verification of every
 * requirement → Full match first, else "No exact match found" with what is relaxed.
 *
 * Failure this fixes (2026-12-01): "100 W USB-C PD 3.0 GaN medical adapter, Level VII"
 * was answered with SLE33 / SLE60 (33 W / 60 W) as primary matches — the exact match
 * SLE100 was not even indexed, and nothing checked the 100 W requirement.
 *
 * Data: crawler catalogue (datasheets_AE/ae_datasheet_catalog.json: every series page
 * with category path, page title, description, datasheet GUIDs) + crawler mapping
 * (GUID → sha256 = Milvus document_id) → the candidate's own datasheet chunks.
 * Nothing is estimated: a requirement the documents do not state is "Not published".
 * Kill switch: AE_PRODUCT_FINDER=0.
 */
import fs from "node:fs";

import { currentRagProfile } from "./ragProfile.js";

const CATALOG_URL = new URL("../datasheets_AE/ae_datasheet_catalog.json", import.meta.url);
const MAPPING_URL = new URL("../datasheets_AE/ae_datasheet_mapping.json", import.meta.url);
const RAG_MILVUS_URL = new URL("../../rochester-product-discovery/src/rag/milvus/searchMilvus.js", import.meta.url).href;

export function aeProductFinderEnabled(env = process.env) {
  return !/^(0|false|off|no)$/i.test(String(env.AE_PRODUCT_FINDER ?? "1").trim());
}

// ── catalogue ───────────────────────────────────────────────────────────────
let catalogCache = { mtime: 0, pages: [] };
let mappingCache = { mtime: 0, byGuid: new Map() };

function readJsonCached(url, cache, build) {
  let mtime = 0;
  try {
    mtime = fs.statSync(url).mtimeMs;
  } catch {
    return cache;
  }
  if (cache.mtime === mtime) return cache;
  try {
    return { mtime, ...build(JSON.parse(fs.readFileSync(url, "utf8"))) };
  } catch (err) {
    console.warn("[AE finder] data unavailable:", err?.message || err);
    return cache;
  }
}

function catalogPages() {
  catalogCache = readJsonCached(CATALOG_URL, catalogCache, (c) => {
    // One entry per series page URL slug (a series filed under two categories appears twice).
    const seen = new Map();
    for (const p of c.pages || []) {
      const slug = decodeURIComponent(String(p.pageUrl || "")).replace(/\/$/, "").split("/").pop().toLowerCase();
      if (!slug) continue;
      const prev = seen.get(slug);
      const paths = [...(prev?.paths || []), (p.category?.path || []).join("/")];
      seen.set(slug, { ...(prev || p), paths, slug });
    }
    return { pages: [...seen.values()] };
  });
  return catalogCache.pages;
}

function mappingByGuid() {
  mappingCache = readJsonCached(MAPPING_URL, mappingCache, (m) => {
    const byGuid = new Map();
    for (const r of m.mapping || []) if (r.guid && r.sha256) byGuid.set(String(r.guid).toLowerCase(), r);
    return { byGuid };
  });
  return mappingCache.byGuid;
}

// ── categories ──────────────────────────────────────────────────────────────
// ask = words in the question; path = catalogue category path; title = series title
// filter (accessories such as PMC / PMI / PMM / blade kits are never the product).
export const AE_CATEGORIES = [
  { key: "power_shelf", label: "Power shelf", ask: /\bpower\s+shel(?:f|ves)\b|\bshel(?:f|ves)\b|\bopen\s+rack\b|\borv3\b|\bhpr\b|\brack[-\s]level\b|\bbus\s*bar\b/i, path: /power-shelves|bulk-power-shelves/, title: /shelf|system|lumadrive/i },
  { key: "psu_module", label: "PSU module", ask: /\bpsus?\b|power\s+supply\s+units?|front[-\s]end|\bm?-?crps\b|hot[-\s]?swap(?:pable)?\s+(?:psu|power\s+supply)/i, path: /ac-dc-front-end-psus|dc-dc-front-end-psu|power-shelves/, title: /psu|power\s+supply|\bcs[uv]\d|\bds\d|orv3\s+hpr$/i },
  { key: "adapter", label: "External AC-DC adapter", ask: /\badapters?\b|wall[-\s]?(?:mount|plug)|desktop\s+(?:power|supply)|external\s+power\s+suppl\w*|plug[-\s]in\s+(?:power|supply)/i, path: /external-adapters/, title: /^(?!.*\bkits?\b)/i },
  { key: "rf_generator", label: "RF generator", ask: /\brf\s+(?:power\s+)?generators?\b|plasma\s+generators?|rf\s+plasma\s+power/i, path: /rf-plasma-generators|power-delivery-systems|integrated-systems/, title: /./ },
  { key: "match_network", label: "Matching network", ask: /match(?:ing)?\s+networks?|rf\s+match(?:es)?\b|impedance\s+match/i, path: /rf-match-networks/, title: /./ },
  { key: "pyrometer", label: "Temperature measurement (pyrometer)", ask: /pyrometers?|non[-\s]?contact\s+temperature|infrared\s+(?:temperature|thermometer)|temperature\s+measurement|measur\w+\s+(?:the\s+)?temperature|thermal\s+imag\w*/i, path: /thermal-sensing/, title: /./ },
  { key: "temp_controller", label: "Temperature / power controller", ask: /temperature\s+control\w*|power\s+controllers?|\bscr\b|thyristor|heater\s+control/i, path: /scr-power-controllers/, title: /./ },
  { key: "wafer", label: "Wafer handling / e-chuck supply", ask: /\bwafer\b|e[-\s]?chuck|electrostatic\s+chuck/i, path: /e-chuck/, title: /./ },
  { key: "dc_dc", label: "DC-DC converter", ask: /\bdc[-\s]?dc\b|\bbricks?\b|point[-\s]of[-\s]load|\bpol\b/i, path: /dc-dc-conversion-products/, title: /./ },
  { key: "high_voltage", label: "High-voltage supply", ask: /high[-\s]voltage\s+(?:power\s+)?suppl\w*|\bhv\s+(?:module|supply)|\b\d+\s*kv\b/i, path: /high-voltage-power-supplies|high-voltage-amplifiers/, title: /./ },
  { key: "open_frame", label: "Open-frame PSU", ask: /open[-\s]frame/i, path: /open-frame-low-power-psus/, title: /./ },
  { key: "configurable", label: "Configurable / modular PSU", ask: /configurable|modular\s+power\s+suppl\w*/i, path: /configurable-modular-psus/, title: /./ },
  { key: "din_rail", label: "DIN-rail PSU", ask: /din[-\s]?rail/i, path: /din-rail-psus/, title: /./ },
];

// ── requirement features (question regex → product-evidence regex) ─────────
export const AE_FEATURES = [
  { key: "usb_c", label: "USB-C output", ask: /usb[-\s]?c\b|type[-\s]?c\b/i, has: /usb[-\s]?c\b|type[-\s]?c\b/i },
  { key: "usb_pd", label: "USB Power Delivery", ask: /\busb\s*pd\b|\bpd\s*3(?:\.\d)?\b|power\s+delivery/i, has: /\busb\s*pd\b|\bpd\s*3(?:\.\d)?\b|power\s+delivery|\bpd\b/i, versionAsk: /\bpd\s*(3(?:\.\d)?)|power\s+delivery\s*(3(?:\.\d)?)/i },
  { key: "gan", label: "GaN-based", ask: /\bgan\b|gallium\s+nitride/i, has: /\bgan\b|gallium\s+nitride/i },
  { key: "medical", label: "Medical-grade isolation (2×MOPP / IEC 60601-1)", ask: /medical|60601|\bmopp\b|patient/i, has: /2\s*[x×]\s*mopp|\bmopp\b|60601-1|medical\s+(?:safety\s+)?approv|medical\s+grade/i },
  { key: "bf", label: "Type BF rated", ask: /\btype\s*bf\b|\bbf\s+(?:rated|rating|applied)/i, has: /\btype\s*bf\b|\bbf\b/i },
  { key: "level_vii", label: "DoE Level VII efficiency", ask: /level\s*(?:vii|7)\b/i, has: /level\s*(?:vii|7)\b/i },
  { key: "level_vi", label: "DoE Level VI efficiency", ask: /level\s*(?:vi|6)\b(?!i)/i, has: /level\s*(?:vi|6|vii|7)\b/i },
  { key: "titanium", label: "80 PLUS Titanium efficiency", ask: /titanium/i, has: /titanium/i },
  { key: "platinum", label: "80 PLUS Platinum efficiency", ask: /platinum/i, has: /platinum|titanium/i },
  { key: "orv3", label: "OCP ORv3 compliant", ask: /\borv3\b|open\s+rack|\bocp\b/i, has: /\borv3\b|open\s+rack|\bocp\b/i },
  { key: "hot_swap", label: "Hot-swappable", ask: /hot[-\s]?swap|hot[-\s]?plug/i, has: /hot[-\s]?swap|hot[-\s]?plug/i },
  { key: "redundancy", label: "N+1 / N+N redundancy", ask: /\bn\s*\+\s*[1n]\b|redundan/i, has: /\bn\s*\+\s*[1n]\b|redundan/i },
  { key: "pmbus", label: "PMBus", ask: /pmbus/i, has: /pmbus/i },
  { key: "redfish", label: "Redfish", ask: /redfish/i, has: /redfish/i },
  { key: "modbus", label: "Modbus", ask: /modbus/i, has: /modbus/i },
  { key: "canbus", label: "CAN bus", ask: /\bcan\s*bus\b|\bcanbus\b|\bcan\s+interface/i, has: /\bcan\s*bus\b|\bcanbus\b|\bcan\b/i },
  { key: "ethernet", label: "Ethernet", ask: /ethernet/i, has: /ethernet/i },
  { key: "i2c", label: "I²C", ask: /\bi2c\b|\bi²c\b/i, has: /\bi2c\b|\bi²c\b/i },
  { key: "convection", label: "Convection cooled / fanless", ask: /convection|fanless|no\s+fan/i, has: /convection|fanless/i },
  { key: "liquid", label: "Liquid cooled", ask: /liquid[-\s]cool/i, has: /liquid[-\s]cool/i },
  { key: "three_phase", label: "3-phase AC input", ask: /3[-\s]?phase|three[-\s]phase/i, has: /3[-\s]?phase|three[-\s]phase/i },
  { key: "conduction", label: "Conduction cooled", ask: /conduction[-\s]cool/i, has: /conduction[-\s]cool/i },
  { key: "parallel", label: "Parallel operation", ask: /\bparallel/i, has: /parallel|stack(?:ing|ed)?\s+(?:shelves|units)|power\s+scaling/i },
];

// ── requirement extraction ──────────────────────────────────────────────────
const num = (s) => Number(String(s).replace(/,/g, ""));

/** Power in W from a question ("100 W", "3.6 kW", "100 kW+", "100kW"). */
export function requiredPowerW(q = "") {
  const m = String(q).match(/(\d+(?:[.,]\d+)?)\s*(k|m)?\s*w(?:atts?)?\b(\s*\+|\s+(?:or\s+more|and\s+above|plus|minimum|min))?/i);
  if (!m) return null;
  const v = num(m[1]) * (/k/i.test(m[2] || "") ? 1000 : /m/i.test(m[2] || "") ? 1e6 : 1);
  return { watts: v, atLeast: Boolean(m[3]) || /\b(?:at\s+least|minimum|min\.?|or\s+more|over|above)\s*\d/i.test(q) };
}

/** Output / bus voltage asked ("54 V architecture", "12 VDC output", "50 V bus"). */
export function requiredOutputV(q = "") {
  const s = String(q);
  const m =
    s.match(/(\d+(?:\.\d+)?)\s*v(?:dc)?\s*(?:architecture|bus|output|rail|distribution|system)/i) ||
    s.match(/(?:output|bus|architecture|rail)\s*(?:voltage)?\s*(?:of|:|=)?\s*(\d+(?:\.\d+)?)\s*v(?:dc)?\b/i) ||
    s.match(/\b(\d+(?:\.\d+)?)\s*v(?:dc)?\s+(?:native|rack|power)/i);
  return m ? num(m[1]) : null;
}

/** Input asked ("90-264 VAC", "277 VAC", "-48 VDC input", "480 VAC 3-phase"). */
export function requiredInput(q = "") {
  const s = String(q);
  const range = s.match(/(\d{2,3})\s*(?:-|–|to)\s*(\d{2,3})\s*v\s*ac/i);
  if (range) return { min: num(range[1]), max: num(range[2]), ac: true, text: range[0] };
  const ac = s.match(/(\d{2,3})\s*v\s*ac\b/i);
  if (ac) return { min: num(ac[1]), max: num(ac[1]), ac: true, text: ac[0] };
  const dc = s.match(/(-?\d{2,3})\s*v\s*dc\s+input|input\s+(?:of\s+)?(-?\d{2,3})\s*v\s*dc/i);
  if (dc) {
    const v = Math.abs(num(dc[1] || dc[2]));
    return { min: v, max: v, ac: false, text: dc[0] };
  }
  return null;
}

export function extractAeRequirements(q = "") {
  const text = String(q || "");
  const power = requiredPowerW(text);
  const outputV = requiredOutputV(text);
  const input = requiredInput(text);
  let category = AE_CATEGORIES.find((c) => c.ask.test(text)) || null;
  // "power shelf" beats "PSU" when both words appear; 10 kW+ rack power is shelf-level.
  if (/\bpower\s+shel(?:f|ves)\b|\bshel(?:f|ves)\b/i.test(text)) category = AE_CATEGORIES.find((c) => c.key === "power_shelf");
  else if (!category && power?.watts >= 10_000 && /\b(?:ai|ml|gpu|data\s*cent(?:er|re)|rack|hyperscale)\b/i.test(text)) category = AE_CATEGORIES.find((c) => c.key === "power_shelf");
  const features = AE_FEATURES.filter((f) => f.ask.test(text)).filter((f, _, all) => !(f.key === "level_vi" && all.some((x) => x.key === "level_vii")) && !(f.key === "platinum" && all.some((x) => x.key === "titanium")));
  const pdVersion = (text.match(AE_FEATURES.find((f) => f.key === "usb_pd").versionAsk) || []).slice(1).find(Boolean) || "";
  const application =
    /\bmedical\b|patient|60601/i.test(text) ? "Medical" : /\b(?:ai|ml|gpu|data\s*cent(?:er|re)|hyperscale)\b/i.test(text) ? "AI / data center" : /semiconductor|wafer|plasma/i.test(text) ? "Semiconductor" : /industrial/i.test(text) ? "Industrial" : "";
  return { category, power, outputV, input, features, pdVersion, application };
}

export function hasRequirements(req) {
  return Boolean(req && (req.category || req.power || req.outputV) && (req.power || req.outputV || req.features.length || req.input));
}

// ── product facts ───────────────────────────────────────────────────────────
/** Rated power of a series from its page title / description ("100 W", "33 kW", "3.6 kW", "15 kW (N + 1)"). */
export function productPowerW(page = {}) {
  const from = (s) => {
    const all = [...String(s || "").matchAll(/(\d+(?:\.\d+)?)\s*(k)?\s*w\b/gi)].map((m) => num(m[1]) * (m[2] ? 1000 : 1));
    return all.length ? Math.max(...all) : null;
  };
  return from(page.pageTitle) ?? from(page.seriesTitle) ?? from(page.description);
}

const WATT_RE = /(\d+(?:\.\d+)?)\s*(k)?\s*w\b/gi;
function maxWattsIn(text = "") {
  const all = [...String(text).matchAll(WATT_RE)].map((m) => num(m[1]) * (m[2] ? 1000 : 1)).filter((v) => v > 0 && v < 2e6);
  return all.length ? Math.max(...all) : null;
}

// Lines that print a voltage which is NOT the output setpoint: protection thresholds,
// input / bus-sense pins, start-up sequences ("will never exceed 54 V (fast OVP)").
const NOT_OUTPUT_LINE = /\bovp\b|over[-\s]?voltage|protection|exceed|shut\s*(?:s\s*)?(?:down|off)|surge|withstand|isolation|hi-?pot|transient|start[-\s]?up|transition|still\s+alive|\bp\d+v_in\b|power\s+in\b|input|undervoltage|\buvp\b|ac\s+line/i;
const MODEL_TOKEN_RE = /\b[A-Z]{2,}[A-Z]*\d{3,}[A-Z0-9-]*\b/g;

/**
 * Output voltage evidence for one series: a line printing the value (or a trim /
 * setpoint range covering it) that is not a protection / input line and does not
 * belong to another model (a CSU3200 TRN lists the CSU3600AT's 54 V).
 * → { met, ev } | { busClass, ev } (48–54 V DC rack-bus class, other nominal) | { met:false }
 */
function voltageEvidence(text = "", want, page = {}) {
  const own = String(page.slug || page.series || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5);
  const lines = String(text)
    .split("\n")
    .filter((l) => !NOT_OUTPUT_LINE.test(l))
    .filter((l) => {
      const models = l.match(MODEL_TOKEN_RE) || [];
      return !models.length || !own || models.some((m) => m.toLowerCase().replace(/[^a-z0-9]/g, "").startsWith(own));
    });
  const exact = new RegExp(`(?<![\\d.])${String(want).replace(".", "\\.")}(?:\\.0+)?\\s*v(?:dc|olts?)?\\b`, "i");
  for (const l of lines) if (exact.test(l)) return { met: true, ev: l.replace(/\s+/g, " ").trim().slice(0, 160) };
  for (const l of lines) {
    for (const r of l.matchAll(/(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)\s*v(?:dc)?\b/gi)) {
      const a = Math.min(num(r[1]), num(r[2]));
      const b = Math.max(num(r[1]), num(r[2]));
      if (a <= want && want <= b && b - a <= want) return { met: true, ev: l.replace(/\s+/g, " ").trim().slice(0, 160) };
    }
  }
  // 48–54 V DC rack bus (ORv3 "50 V" shelves): same bus class, but not the asked setpoint.
  if (want >= 48 && want <= 54) {
    for (const l of lines) {
      const m = l.match(/(?<![\d.])(4[89]|5[0-4])(?:\.\d+)?\s*v(?:dc)?\b/i);
      if (m && /output|nominal|bus|vdc|\bat\s+\d/i.test(l)) return { busClass: true, ev: `48–54 V-class bus output: "${l.replace(/\s+/g, " ").trim().slice(0, 120)}"` };
    }
  }
  return { met: false };
}

function lineAround(text, idx) {
  const s = String(text);
  const a = s.lastIndexOf("\n", idx) + 1;
  const b = s.indexOf("\n", idx);
  return s.slice(a, b < 0 ? undefined : b).replace(/\s+/g, " ").trim().slice(0, 160);
}

export function docsForPage(page) {
  const by = mappingByGuid();
  const guids = [...(page.datasheets || []).map((d) => d.guid), ...(page.documents || []).filter((d) => /datasheet|technicalreference/i.test(d.type || "")).map((d) => d.guid)];
  const out = [];
  for (const g of guids) {
    const r = by.get(String(g || "").toLowerCase());
    if (r && !out.some((x) => x.sha256 === r.sha256)) out.push(r);
  }
  return out;
}

const textCache = new Map(); // sha256 → { at, text, pages }
export async function datasheetText(docs) {
  const now = Date.now();
  const need = docs.map((d) => d.sha256).filter((id) => !(textCache.get(id) && now - textCache.get(id).at < 600_000));
  if (need.length) {
    try {
      const { loadDocumentRowsMilvus } = await import(RAG_MILVUS_URL);
      const rows = await loadDocumentRowsMilvus(need, { target: currentRagProfile().milvusTarget });
      const by = new Map(need.map((id) => [id, []]));
      for (const r of rows) by.get(r.metadata?.documentId)?.push(r);
      for (const [id, list] of by) {
        list.sort((a, b) => (a.metadata?.chunkIndex ?? 0) - (b.metadata?.chunkIndex ?? 0));
        textCache.set(id, { at: now, text: list.map((r) => r.text || "").join("\n") });
      }
    } catch (err) {
      console.warn("[AE finder] datasheet load failed:", err?.message || err);
    }
  }
  return docs.map((d) => textCache.get(d.sha256)?.text || "").join("\n");
}

// ── matching ────────────────────────────────────────────────────────────────
const ACCESSORY_RE = /\b(?:pmc|pmi|pmm|pdu|kits?|blade\s+kits?|accessor\w*|cables?|brackets?|software|controller\s+module)\b/i;

function inCategory(page, cat) {
  if (!cat) return true;
  const paths = page.paths || [(page.category?.path || []).join("/")];
  if (!paths.some((p) => cat.path.test(p))) return false;
  const title = `${page.seriesTitle || ""} ${page.pageTitle || ""}`;
  if (!cat.title.test(page.seriesTitle || page.pageTitle || "")) return false;
  if (cat.key === "power_shelf" && !/shelf|system|lumadrive/i.test(title)) return false;
  if (cat.key === "psu_module" && /shelf/i.test(page.seriesTitle || "")) return false;
  return !ACCESSORY_RE.test(page.seriesTitle || "");
}

/** Check one candidate against every requirement. status: met | not_met | not_published. */
function checkCandidate(page, req, dsText = "") {
  const catText = `${page.seriesTitle || ""}\n${page.pageTitle || ""}\n${page.description || ""}`;
  const all = `${catText}\n${dsText}`;
  const checks = [];
  if (req.category) checks.push({ key: "category", label: `Product type: ${req.category.label}`, status: "met", value: (page.paths || [])[0]?.split("/").slice(0, 2).join(" / ") || "" });
  let parallel = null;
  if (req.power) {
    const rated = productPowerW(page) ?? maxWattsIn(dsText.slice(0, 4000));
    const want = req.power.watts;
    const label = `Output power ${want >= 1000 ? `${want / 1000} kW` : `${want} W`}${req.power.atLeast ? "+" : ""}`;
    if (rated == null) checks.push({ key: "power", label, status: "not_published" });
    else if (rated >= want * 0.98 && (req.power.atLeast || rated <= want * 1.2 || req.category?.key === "power_shelf")) checks.push({ key: "power", label, status: "met", value: fmtW(rated) });
    else if (rated >= want * 0.98) checks.push({ key: "power", label, status: "met", value: `${fmtW(rated)} (higher rating than asked)` , oversized: true });
    else if (req.category?.key === "power_shelf" && /parallel|stack(?:ing|ed)?|power\s+scaling|multiple\s+shelves/i.test(all)) {
      const n = Math.ceil(want / rated);
      parallel = n;
      checks.push({ key: "power", label, status: "met", value: `${fmtW(rated)} per shelf → ${n} × in parallel = ${fmtW(n * rated)}` });
    } else checks.push({ key: "power", label, status: "not_met", value: `${fmtW(rated)} (below ${fmtW(want)})` });
  }
  if (req.outputV) {
    const ev = voltageEvidence(all, req.outputV, page);
    const only12 = !ev.met && !ev.busClass && /\b12\s*v(?:dc)?\b/i.test(all);
    const label = `Output voltage ${req.outputV} V (native)`;
    if (ev.met) checks.push({ key: "outputV", label, status: "met", value: ev.ev });
    else if (ev.busClass) checks.push({ key: "outputV", label, status: "partial", value: `${ev.ev}; native ${req.outputV} V setpoint not published` });
    else checks.push({ key: "outputV", label, status: only12 ? "not_met" : "not_published", value: only12 ? "12 V output only in the documents" : "" });
  }
  if (req.input) {
    let status = "not_published";
    let value = "";
    for (const r of all.matchAll(/(\d{2,3})\s*(?:-|–|to)\s*(\d{2,3})\s*v\s*ac/gi)) {
      const a = num(r[1]);
      const b = num(r[2]);
      value = r[0];
      status = a <= req.input.min && req.input.max <= b ? "met" : status === "met" ? "met" : "not_met";
      if (status === "met") break;
    }
    if (status !== "met" && new RegExp(`\\b${req.input.min}\\s*v\\s*${req.input.ac ? "ac" : "dc"}`, "i").test(all)) status = "met";
    checks.push({ key: "input", label: `Input ${req.input.text}`, status, value });
  }
  for (const f of req.features) {
    const m = all.match(f.has);
    let status = m ? "met" : "not_published";
    let value = m ? lineAround(all, m.index) : "";
    if (f.key === "usb_pd" && m && req.pdVersion) {
      const v = all.match(/\bpd\s*(3(?:\.\d)?)|power\s+delivery\s*(?:rev(?:ision)?\.?\s*)?(3(?:\.\d)?)/i);
      if (!v) {
        status = "not_published";
        value = `USB PD stated; version ${req.pdVersion} not published`;
      }
    }
    checks.push({ key: f.key, label: f.key === "usb_pd" && req.pdVersion ? `USB PD ${req.pdVersion}` : f.label, status, value });
  }
  const met = checks.filter((c) => c.status === "met").length;
  const partial = checks.filter((c) => c.status === "partial").length;
  const notMet = checks.filter((c) => c.status === "not_met").length;
  const full = checks.length > 0 && met === checks.length;
  const powerCheck = checks.find((c) => c.key === "power");
  // 100 kW+ AI / ML rack power: the ORv3 HPR power-shelf family is the AE answer
  // (33 kW shelves in parallel) — preferred over industrial shelves with the same numbers.
  const preferred =
    req.category?.key === "power_shelf" &&
    req.application === "AI / data center" &&
    (page.paths || []).some((p) => /orv3-high-power-rack/.test(p)) &&
    powerCheck?.status === "met";
  return { page, checks, met, partial, notMet, full, parallel, preferred, oversized: Boolean(powerCheck?.oversized), score: met * 2 + partial - notMet * 3 };
}

const fmtW = (w) => (w >= 1000 ? `${Math.round((w / 1000) * 10) / 10} kW` : `${w} W`);

/**
 * Ranked candidates for a recommendation turn, or null when the question carries no
 * usable requirements / category.
 */
export async function findAeProducts(query = "", { max = 5 } = {}) {
  if (!aeProductFinderEnabled() || currentRagProfile()?.id !== "ae") return null;
  const req = extractAeRequirements(query);
  if (!hasRequirements(req)) return null;
  let pages = catalogPages().filter((p) => inCategory(p, req.category));
  if (!pages.length) return { req, ranked: [], full: [], note: "no catalogue series in this category" };
  // Pre-rank on catalogue text (cheap), then verify the top ones on their datasheets.
  const pre = pages.map((p) => checkCandidate(p, req)).sort((a, b) => b.score - a.score || b.met - a.met);
  const top = pre.slice(0, 10);
  const verified = [];
  for (const c of top) {
    const docs = docsForPage(c.page);
    const ds = docs.length ? await datasheetText(docs.slice(0, 3)) : "";
    const v = checkCandidate(c.page, req, ds);
    v.docs = docs;
    v.verifiedOnDatasheet = Boolean(ds);
    verified.push(v);
  }
  verified.sort(
    (a, b) =>
      Number(b.preferred) - Number(a.preferred) ||
      Number(b.full) - Number(a.full) ||
      Number(a.oversized) - Number(b.oversized) ||
      b.score - a.score ||
      b.met - a.met
  );
  const full = verified.filter((v) => v.full);
  // Best: the preferred family when it applies (shown with any partial row), else the first full match.
  const best = verified.find((v) => v.preferred) || full[0] || null;
  return { req, ranked: verified.slice(0, max), full, best };
}

// ── rendering ───────────────────────────────────────────────────────────────
const STATUS = { met: "✅ Met", partial: "◐ Partial", not_met: "❌ Not met", not_published: "Not published" };
// Evidence lines come from PDF tables: collapse empty cells ("| | | 2 x MOPP | |").
// Markdown control characters from PDF text must not reach the table: an unmatched
// "[" ("®/[EC/UL/EN60601-1") made the UI's streaming parser open a link that never
// closed, and every line after it (rows, bullets, headings) collapsed into one paragraph.
const cell = (v) =>
  String(v ?? "")
    .replace(/[[\]<>`*_#~\\]/g, "")
    .replace(/\|/g, "/")
    .replace(/\s+/g, " ")
    .replace(/(?:\s*\/\s*){2,}/g, " / ")
    .replace(/^\s*\/\s*|\s*\/\s*$/g, "")
    .trim();
const safeUrl = (u) => String(u || "").replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20");
const nameOf = (c) => cell((c.page.seriesTitle || c.page.series || "").replace(/\s+Series$/i, "") + (/series/i.test(c.page.seriesTitle || "") ? " Series" : ""));

/** Table-cell value: "100 W", "33 kW × 4 = 132 kW", "50 V class", "48 to 60 VDC". */
function shortValue(k) {
  const v = cell(k.value);
  if (k.key === "power") {
    const par = v.match(/^(\S+ k?W) per shelf → (\d+) × in parallel = (\S+ k?W)/);
    if (par) return `${par[1]} × ${par[2]} = ${par[3]}`;
    return v.replace(/\s*\(.*$/, (m) => (/higher rating/.test(m) ? " (higher rating)" : /below/.test(m) ? "" : m)).slice(0, 40);
  }
  if (k.key === "outputV") {
    if (/12 V output only/.test(v)) return "12 V only";
    const range = v.match(/\d+(?:\.\d+)?\s*(?:to|-|–)\s*\d+(?:\.\d+)?\s*V(?:DC)?/i);
    if (k.status === "partial") return `${(v.match(/"[^"]*?(\d+(?:\.\d+)?\s*(?:to|-|–)\s*\d+(?:\.\d+)?\s*V\w*|\d+(?:\.\d+)?\s*V\w*)/i) || [])[1] || "48–54 V class"}; ${k.label.match(/\d+(?:\.\d+)?\s*V/)?.[0] || ""} not published`.trim();
    if (range) return range[0];
    return (v.match(/\d+(?:\.\d+)?\s*V(?:DC)?\b/i) || [""])[0];
  }
  return v.slice(0, 40);
}

/** Server verdict + requirement table (prepended to the answer). */
export function renderAeFinderSummary(result) {
  if (!result?.ranked?.length) return "";
  const { req, ranked } = result;
  const lines = [];
  const best = result.best || result.full?.[0];
  if (best) {
    const n = best.parallel ? ` (${best.parallel} shelves in parallel)` : "";
    if (best.full) {
      lines.push(`**Best match / Full match: Advanced Energy ${nameOf(best)}**${n} — it meets every stated requirement in the ${best.verifiedOnDatasheet ? "datasheet" : "catalogue"}.`);
    } else {
      const gaps = best.checks.filter((k) => k.status !== "met").map((k) => `${cell(k.label)}: ${(k.value && shortValue(k)) || STATUS[k.status]}`);
      lines.push(
        `**Best match: Advanced Energy ${nameOf(best)}**${n} — the AE power-shelf family for 100 kW+ AI / ML racks. Not every requirement is met as stated: ${gaps.join("; ")}.`
      );
    }
  } else {
    lines.push(`**No exact match found.** No ${req.category ? req.category.label.toLowerCase() : "Advanced Energy product"} in the indexed AE catalogue meets every stated requirement; the closest alternatives are listed with the requirements they relax.`);
  }
  const shown = best ? [best, ...ranked.filter((c) => c !== best).slice(0, 2)] : ranked.slice(0, 3);
  lines.push("");
  lines.push(`| Requirement | ${shown.map((c) => `${cell(nameOf(c))}${c.full ? " (Full match)" : " (Partial)"}`).join(" | ")} |`);
  lines.push(`|---|${shown.map(() => "---").join("|")}|`);
  const keys = [...new Map(shown.flatMap((c) => c.checks).map((k) => [k.key, k.label])).entries()];
  for (const [key, label] of keys) {
    lines.push(
      `| ${cell(label)} | ${shown
        .map((c) => {
          const k = c.checks.find((x) => x.key === key);
          if (!k) return "Not published";
          // Short cells: the value only where it is a number (power / voltage / input);
          // feature rows show the status — long datasheet lines broke the table layout.
          const short = ["power", "outputV", "input"].includes(k.key) && k.value ? shortValue(k) : "";
          return cell(`${STATUS[k.status]}${short ? ` — ${short}` : ""}`);
        })
        .join(" | ")} |`
    );
  }
  for (const c of shown.filter((x) => !x.full)) {
    const relaxed = c.checks.filter((k) => k.status !== "met").map((k) => `${k.label}${k.status === "not_published" ? " (not published)" : ""}`);
    if (relaxed.length) lines.push(``, `- **${nameOf(c)}** relaxes: ${relaxed.join("; ")}.`);
  }
  if (req.category?.key === "power_shelf") {
    lines.push("", "- Individual PSUs are modules inside a shelf — they are not shown as a complete power-shelf solution.");
  }
  return lines.join("\n");
}

/** Writer block: the server ranking is binding. */
export function aeFinderWriterBlock(result) {
  if (!result?.ranked?.length) return "";
  const { ranked, req } = result;
  const best = result.best || result.full?.[0];
  const rows = ranked.slice(0, 4).map((c) => `- ${nameOf(c)}: ${c.full ? "FULL MATCH" : "partial"}${c === best ? " (BEST)" : ""}${c.parallel ? ` (${c.parallel} in parallel)` : ""} —${c.checks.map((k) => `${k.label}: ${STATUS[k.status]}${k.value ? ` (${k.value})` : ""}`).join("; ")}`);
  return [
    "PRODUCT MATCH (server-verified against the AE catalogue and each series' own datasheet — binding):",
    `Requirements: ${[req.category?.label, ...(req.power ? [`${fmtW(req.power.watts)}${req.power.atLeast ? "+" : ""}`] : []), ...(req.outputV ? [`${req.outputV} V output`] : []), ...(req.input ? [`input ${req.input.text}`] : []), ...req.features.map((f) => f.label), req.application].filter(Boolean).join(", ")}`,
    ...rows,
    best && !best.full
      ? `Present ${nameOf(best)} as the Best match (AE's power-shelf family for this application${best.parallel ? `, ${best.parallel} shelves in parallel` : ""}) and state plainly which requirement it meets only partially, with the exact datasheet value. Individual PSUs are modules of a shelf, never the complete solution. Mention fully matching alternatives only as alternatives.`
      : best
      ? `Present ${nameOf(best)} as the Best match / Full match and explain how it meets EVERY requirement with the datasheet value and page. Do not present any partial match as a primary recommendation; you may mention partial ones only as alternatives with what they miss. A product with lower rated power than asked is never a match.`
      : `No candidate meets every requirement: say "No exact match found" first, then give the closest alternatives and state for each which requirement is relaxed.`,
    "A requirement shown as Not published must be written as \"Not published\" — never estimate it. Do not repeat the requirement table (it is shown above your text); write the explanation, the per-requirement evidence with pages, and design notes. Never name a product, model number, price or availability that is not in the sources.",
  ].join("\n");
}

/**
 * Evidence for the writer: the best candidates' OWN datasheet chunks (one scoped search
 * per series, interleaved), so every "Met" row can be cited with its page.
 */
export async function aeFinderEvidence(result, query = "", { perProduct = 3, products = 3 } = {}) {
  const cands = [result?.best, ...(result?.ranked || [])].filter(Boolean).filter((c, i, a) => a.indexOf(c) === i && c.docs?.length).slice(0, products);
  if (!cands.length) return { rows: [], ms: 0, error: null };
  const t0 = Date.now();
  try {
    const [{ searchDatasheetChunks }, { aeMilvusRowToSearchResult }] = await Promise.all([import(RAG_MILVUS_URL), import("./aeMilvusRag.js")]);
    const lists = await Promise.all(
      cands.map((c) =>
        searchDatasheetChunks({ query, documentIds: c.docs.map((d) => d.sha256), topK: perProduct, target: currentRagProfile().milvusTarget })
          .then((o) => (o.results || []).map(aeMilvusRowToSearchResult).map((r) => ({ ...r, title: `[${nameOf(c)}] ${r.title}` })))
          .catch(() => [])
      )
    );
    const rows = [];
    for (let i = 0; i < perProduct; i++) for (const l of lists) if (l[i]) rows.push(l[i]);
    return { rows, ms: Date.now() - t0, error: null, series: null, mpnFiltered: true };
  } catch (err) {
    return { rows: [], ms: Date.now() - t0, error: err?.message || String(err) };
  }
}

/** Recommendation turn? (tool mode, classifier intent, or recommend / find wording). */
export function isAeRecommendationTurn(query = "", intent = null, toolMode = "") {
  if (toolMode === "product_recommendation") return true;
  if (intent?.intent === "product_discovery") return true;
  return /\b(?:recommend|suggest|which\s+(?:ae\s+|advanced\s+energy\s+)?(?:product|series|model|psu|adapter|shelf|power\s+supply)|best\s+(?:ae\s+)?(?:product|option|fit|match)|looking\s+for|i\s+need\s+an?)\b/i.test(String(query));
}
