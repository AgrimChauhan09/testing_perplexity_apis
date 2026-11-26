/**
 * Miller MMIC catalogue reasoning (millermmic.com product data in the crawler mapping:
 * category, description, lFreq/hFreq, gain, NF, P1dB, Psat, bias, packaging, status).
 *
 * Fixes from the 2026-11-26 Perplexity-graded review:
 *  - "LNA for a 60 GHz link that covers 45–90 GHz" → treated "covers 45" as a model.
 *  - "single-biased LNA, 16 dB gain, 1–22 GHz" → recommended MML011X (1–20 GHz) and
 *    missed the exact match MML011.
 *  - MM3095 called a "power amplifier" (it is a driver amplifier); the follow-up then
 *    said no part supports 28 GHz.
 *  - MMD015T (power divider) called a "frequency divider"; "Various" rows in the
 *    product-type answer.
 * The block built here goes to the writer AND to the grounding evidence.
 */
import fs from "node:fs";
import { RAG_PROFILES, currentRagProfile } from "./ragProfile.js";

const keyOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const num = (v) => (v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(v));

let cache = { mtime: 0, parts: [] };
function catalogue() {
  const path = RAG_PROFILES.miller?.mappingPath;
  if (!path) return [];
  let mtime = 0;
  try {
    mtime = fs.statSync(path).mtimeMs;
  } catch {
    return cache.parts;
  }
  if (cache.parts.length && cache.mtime === mtime) return cache.parts;
  const seen = new Set();
  const parts = [];
  try {
    for (const r of JSON.parse(fs.readFileSync(path, "utf8")).mapping || []) {
      const pn = String(r.partNumber || r.productName || "").trim();
      if (!pn || seen.has(pn.toLowerCase())) continue;
      seen.add(pn.toLowerCase());
      const s = r.specs || {};
      const desc = String(r.description || "").trim();
      const multiplier = /multiplier/i.test(r.category || "");
      parts.push({
        pn,
        desc,
        specs: s,
        category: r.category || "",
        allCategories: r.allCategories || [],
        // multipliers list input and output bands; "covers X GHz" means the output band
        lo: num(multiplier ? s.lFreqOutput ?? s.lFreq : s.lFreq),
        hi: num(multiplier ? s.hFreqOutput ?? s.hFreq : s.hFreq),
        gain: num(s.gain),
        nf: num(s.nf),
        p1db: num(s.p1db),
        psat: num(s.psat),
        volt: s.volt != null && s.volt !== "" ? String(s.volt) : "",
        current: num(s.current),
        packaging: String(r.packaging || r.productCategory || "").trim(),
        status: String(r.status || "").trim(),
        productUrl: r.productUrl || "",
        datasheetUrl: r.datasheetUrl || "",
        tech: /\bgan\b/i.test(desc) || /^MMG/i.test(pn) ? "GaN" : "",
        singleBias: /single\s*(?:dc|voltage)?\s*bias/i.test(desc) ? true : null,
      });
    }
  } catch (err) {
    console.warn("[Miller catalogue] mapping unavailable:", err?.message || err);
  }
  cache = { mtime, parts };
  return parts;
}

// Query words → catalogue categories.
const CATEGORY_WORDS = [
  [/\blnas?\b|low[-\s]?noise/i, "Low Noise Amplifiers"],
  [/\bdriver\s+amp/i, "Driver Amplifiers"],
  [/\bpower\s+amp|\bpas?\b(?!\s*s)|transmit\s+(?:chain|amplifier)/i, "Power Amplifiers"],
  [/gain[-\s]?block/i, "Gain Block Amplifiers"],
  [/distributed/i, "Broadband Distributed Amplifiers"],
  [/\bswitch/i, "Switch"],
  [/\bmixer/i, "Mixer"],
  [/\bfilter/i, "Filter"],
  [/digital(?:ly)?[-\s](?:control(?:led)?\s+|step\s+)?attenuator/i, "Digital Control Attenuator"],
  [/\b(?:fixed\s+)?attenuator/i, "Fixed Attenuator"],
  [/phase\s+shifter/i, "Digital Control Phase Shifter"],
  [/frequency\s+divider|prescaler/i, "Frequency Divider"],
  [/power\s+(?:divider|splitter|combiner)|\bsplitter|\bdivider/i, "Divider"],
  [/\bcoupler/i, "Coupler"],
  [/equali[sz]er/i, "Equalizer"],
  [/\blimiter/i, "Limiter"],
  [/\bvco|voltage[-\s]controlled\s+oscillator/i, "VCO"],
  [/multiplier|doubler|tripler/i, "Frequency Multiplier"],
  [/true[-\s]time[-\s]delay|\bttd\b/i, "TTD-True Time Delay"],
];
const AMPLIFIER_CATEGORIES = new Set(["Low Noise Amplifiers", "Driver Amplifiers", "Power Amplifiers", "Gain Block Amplifiers", "Broadband Distributed Amplifiers"]);

// General RF classification of each catalogue category (not printed per part in the documents).
const CATEGORY_KIND = {
  "Low Noise Amplifiers": "active (DC-biased amplifier)",
  "Driver Amplifiers": "active (DC-biased amplifier)",
  "Power Amplifiers": "active (DC-biased amplifier)",
  "Gain Block Amplifiers": "active (DC-biased amplifier)",
  "Broadband Distributed Amplifiers": "active (DC-biased amplifier)",
  VCO: "active (oscillator)",
  "Frequency Multiplier": "active (needs DC bias)",
  "Frequency Divider": "active (digital frequency divider / prescaler, needs DC supply)",
  Switch: "control device — needs DC control voltages, no gain",
  "Digital Control Attenuator": "control device — needs DC supply / control bits, no gain",
  "Digital Control Phase Shifter": "control device — needs DC supply / control bits, no gain",
  "TTD-True Time Delay": "control device — needs DC control, no gain",
  Mixer: "check each datasheet (passive mixers need no DC bias; active / IQ mixers do)",
  Divider: "passive (power divider / combiner, no DC bias)",
  Coupler: "passive (no DC bias)",
  Filter: "passive (no DC bias)",
  "Fixed Attenuator": "passive (no DC bias)",
  Equalizer: "passive (no DC bias)",
  Limiter: "passive (no DC bias)",
  Capacitor: "passive",
};

// ---------------------------------------------------------------------------
// Category-specific catalogue parameters (switches, filters, attenuators, phase
// shifters, mixers, couplers, limiters, VCOs, dividers, multipliers, TTDs, amps).
// name: how users write it; keys: catalogue spec fields (first present wins);
// dir: default comparison when the user gives no comparator ("insertion loss 2 dB"
// = ≤ 2 dB, "isolation 40 dB" = ≥ 40 dB, "6-bit" = exactly 6); unit: for display.
const firstNum = (v) => {
  const m = String(v ?? "").replace(/&plusmn;|&#177;|±/g, "").match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
};
const lastNum = (v) => {
  const all = String(v ?? "").match(/-?\d+(?:\.\d+)?/g);
  return all ? Number(all[all.length - 1]) : null;
};
const bestNegative = (v) => {
  const all = (String(v ?? "").match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
  return all.length ? Math.min(...all) : null;
};
export const SPEC_DEFS = [
  { id: "il", label: "insertion loss", unit: "dB", dir: "max", name: /insertion\s+loss|\bil\b/i, keys: ["insertionloss"], read: (v) => Math.abs(firstNum(v)) },
  { id: "iso", label: "isolation", unit: "dB", dir: "min", name: /(?<!lo[-\s]?(?:rf|if)\s)isolation/i, keys: ["isolation", "isolationLorf"], read: (v) => Math.abs(firstNum(v)) },
  { id: "sw", label: "switching speed", unit: "ns", dir: "max", name: /switching\s+(?:speed|time)|switch(?:es)?\s+in\s+(?=\d)/i, keys: ["switchingspeed", "switchingtime"], read: firstNum },
  { id: "pin", label: "input power handling", unit: "dBm", dir: "min", name: /power\s+handling|handles?\s+(?=\d)|max(?:imum)?\s+input\s+power|input\s+power\s+(?:handling|rating|max)|survive|withstand/i, keys: ["powerInputMax", "maximuminputpower", "inputpower", "power", "inputpowerMax"], read: firstNum },
  { id: "iip3", label: "IIP3", unit: "dBm", dir: "min", name: /\biip3\b|input\s+ip3|input\s+third[-\s]order/i, keys: ["iip3"], read: firstNum },
  { id: "oip3", label: "OIP3", unit: "dBm", dir: "min", name: /\boip3\b|output\s+ip3|\bip3\b|third[-\s]order\s+intercept/i, keys: ["oip3"], read: firstNum },
  { id: "rl", label: "return loss", unit: "dB", dir: "min", name: /return\s+loss/i, keys: ["returnloss"], read: (v) => Math.abs(firstNum(v)) },
  { id: "vswr", label: "VSWR", unit: ":1", dir: "max", name: /\bvswr\b/i, keys: ["vswr"], read: firstNum },
  { id: "att", label: "attenuation value", unit: "dB", dir: "exact", tol: 0.01, name: /(?:fixed\s+)?attenuat(?:ion|or)\s+(?:value|of)|\d+(?:\.\d+)?\s*dB\s+(?:fixed\s+)?(?:pad|attenuator)/i, keys: ["attenuation"], read: firstNum, cats: ["Fixed Attenuator"] },
  { id: "attr", label: "attenuation range", unit: "dB", dir: "min", name: /\d+(?:\.\d+)?\s*dB\s+(?:attenuation\s+)?range|attenuation\s+range|range\s+of\s+(?=\d)/i, keys: ["attenuationrange"], read: firstNum },
  { id: "step", label: "step size / LSB", unit: "dB", dir: "max", name: /\bstep(?:\s+size)?\b|\blsb\b|resolution/i, keys: ["step"], read: firstNum, cats: ["Digital Control Attenuator"] },
  { id: "bits", label: "control bits", unit: "bit", dir: "exact", tol: 0, name: /\d+\s*[-\s]?bits?\b|control\s+bits/i, keys: ["controlbits"], read: firstNum },
  { id: "phr", label: "phase range", unit: "°", dir: "min", name: /\d+(?:\.\d+)?\s*(?:°|deg(?:rees?)?)\s+(?:phase|range|coverage)|phase\s+range/i, keys: ["phaserange"], read: lastNum },
  { id: "pha", label: "RMS phase error", unit: "°", dir: "max", name: /rms\s+phase|phase\s+(?:error|accuracy)/i, keys: ["accuracyrms"], read: firstNum },
  { id: "atta", label: "RMS attenuation error", unit: "dB", dir: "max", name: /rms\s+attenuation|attenuation\s+(?:error|accuracy)/i, keys: ["attenuationrms"], read: firstNum },
  { id: "cpl", label: "coupling", unit: "dB", dir: "exact", tol: 1, name: /\d+(?:\.\d+)?\s*dB\s+(?:directional\s+)?coupler|coupling/i, keys: ["coupling"], read: (v) => Math.abs(firstNum(v)) },
  { id: "cl", label: "conversion loss", unit: "dB", dir: "max", name: /conversion\s+loss/i, keys: ["conversionloss"], read: (v) => Math.abs(firstNum(v)) },
  { id: "if", label: "IF upper frequency", unit: "GHz", dir: "min", name: /\bif\s+(?:bandwidth|range|frequency|up\s+to|to)|\bif\s+(?:of\s+)?(?:dc\s*[-–]\s*)?(?=\d)/i, keys: ["ifHFreq"], read: firstNum },
  { id: "pout", label: "output power", unit: "dBm", dir: "min", name: /output\s+power|\bpout\b/i, keys: ["outputpower"], read: firstNum, cats: ["VCO", "Frequency Divider", "Frequency Multiplier"] },
  { id: "pn", label: "phase noise", unit: "dBc/Hz", dir: "max", name: /phase\s+noise/i, keys: ["phasenoise"], read: bestNegative },
  { id: "div", label: "divide ratio", unit: "", dir: "exact", tol: 0, name: /divide[-\s]by[-\s]?(?=\d)|÷\s*(?=\d)|division\s+ratio|divide\s+ratio|prescaler/i, keys: ["dividerratio"], read: firstNum },
  { id: "dly", label: "delay range", unit: "ps", dir: "min", name: /\d+(?:\.\d+)?\s*ps\b|delay\s+range/i, keys: ["delayrange"], read: lastNum },
  { id: "lim", label: "limiting (flat leakage) level", unit: "dBm", dir: "max", name: /limit(?:ing)?\s+(?:level|power|threshold)|flat\s+leakage|leakage\s+power/i, keys: ["limitpower"], read: firstNum },
  { id: "pae", label: "PAE", unit: "%", dir: "min", name: /\bpae\b|power[-\s]added\s+efficiency|efficiency/i, keys: ["paePercent"], read: firstNum },
  { id: "gf", label: "gain flatness", unit: "± dB", dir: "max", name: /gain\s+flatness/i, keys: ["gainflatness"], read: (v) => Math.abs(firstNum(v)) },
  { id: "cur", label: "supply current", unit: "mA", dir: "max", name: /current\s+(?:consumption|draw)|supply\s+current|\bidq\b|low[-\s]current|(?<=\d)\s*mA\b/i, keys: ["current"], read: firstNum },
];

// "insertion loss below 2 dB", "40 dB isolation", "6-bit", "handles 40 dBm":
// a number near the parameter name, its comparator, else the parameter's default.
const MAX_WORDS = /\b(below|under|less\s+than|lower\s+than|max(?:imum)?(?:\s+of)?|at\s+most|up\s+to|no\s+more\s+than|within|better\s+than)\b|<=?|≤/i;
const MIN_WORDS = /\b(above|over|more\s+than|greater\s+than|higher\s+than|at\s+least|min(?:imum)?(?:\s+of)?|exceeding)\b|>=?|≥/i;
function parseSpecRequirements(q = "") {
  const out = [];
  for (const def of SPEC_DEFS) {
    const m = q.match(def.name);
    if (!m) continue;
    const at = m.index;
    // 1) the number is part of the name ("6-bit", "20 dB coupler", "31.5 dB range")
    // 2) it stands right before the name ("40 dB isolation", "0.5 dB step")
    // 3) it follows the name ("insertion loss below 2 dB")
    const before = q.slice(Math.max(0, at - 30), at);
    const after = q.slice(at + m[0].length, at + m[0].length + 45);
    let numMatch = m[0].match(/(-?\d+(?:\.\d+)?)/);
    let ctx = m[0];
    if (!numMatch) {
      const b = before.match(/(-?\d+(?:\.\d+)?)\s*(?:dB[mc]?|dBc\/Hz|ns|ps|mA|°|deg|%)\s*(?:of\s+)?$/i);
      if (b) {
        numMatch = b;
        ctx = `${before}${m[0]}`;
      }
    }
    if (!numMatch) {
      const a = after.match(/^[^0-9\n]{0,30}?(-?\d+(?:\.\d+)?)/);
      if (a) {
        numMatch = a;
        ctx = `${m[0]}${after.slice(0, a.index + a[0].length)}`;
      }
    }
    if (!numMatch) continue;
    const value = Number(numMatch[1]);
    let op = def.dir;
    if (def.dir !== "exact") {
      if (MAX_WORDS.test(ctx)) op = "max";
      else if (MIN_WORDS.test(ctx)) op = "min";
    }
    // phase noise is negative: "below -100 dBc/Hz" = better than -100
    out.push({ def, value: def.id === "pn" && value > 0 ? -value : value, op });
  }
  return out;
}

// Sub-types the catalogue description / type field carries.
const SUBTYPES = [
  { re: /low[-\s]?pass/i, test: (p) => /low\s*pass/i.test(p.desc), label: "low-pass" },
  { re: /high[-\s]?pass/i, test: (p) => /high\s*pass/i.test(p.desc), label: "high-pass" },
  { re: /band[-\s]?pass/i, test: (p) => /band\s*pass/i.test(p.desc), label: "band-pass" },
  { re: /absorptive|non[-\s]?reflective|terminated/i, test: (p) => /absorptive/i.test(p.specs?.type || p.desc), label: "absorptive" },
  { re: /\breflective\b/i, test: (p) => /^reflective/i.test(p.specs?.type || "") || /\breflective/i.test(p.desc), label: "reflective" },
  { re: /\biq\s+mixer|i\/q\s+mixer|image[-\s]reject/i, test: (p) => /\biq\b/i.test(p.desc), label: "IQ mixer" },
  { re: /\bpin[-\s]diode/i, test: (p) => /pin\s+diode/i.test(p.desc), label: "PIN-diode" },
  { re: /\bqfn\b|packaged|surface[-\s]mount|\bsmt\b/i, test: (p) => /qfn/i.test(`${p.desc} ${p.packaging} ${p.pn}`) || /Q\d[A-Z]$/i.test(p.pn), label: "QFN package" },
  { re: /\bbare\s+die\b|\bdie\b|\bchip\b(?!\s+size)/i, test: (p) => /die/i.test(p.packaging) && !/qfn/i.test(p.desc), label: "die" },
  { re: /\bflanged\b/i, test: (p) => /flange/i.test(p.desc), label: "flanged" },
  { re: /\bpulsed?\b/i, test: (p) => /pulse/i.test(p.desc), label: "pulsed" },
  { re: /\btwo[-\s]channel|dual[-\s]channel|2[-\s]channel/i, test: (p) => num(p.specs?.channel) === 2 || /2 channel/i.test(p.desc), label: "2-channel" },
];

const specValue = (p, def) => {
  for (const k of def.keys) {
    const v = p.specs?.[k];
    if (v != null && v !== "" && !(String(v).trim() === "0.00" && k !== "attenuation")) {
      const n = def.read(v);
      if (n != null && !Number.isNaN(n)) return n;
    }
  }
  return null;
};

/** Requirements stated in an RF question. */
export function parseRfRequirements(text = "") {
  const q = String(text || "");
  const req = { categories: [], lo: null, hi: null, point: null, gain: null, gainOp: "around", nfMax: null, p1dbMin: null, psatMin: null, singleBias: false, tech: "" };
  for (const [rx, cat] of CATEGORY_WORDS) if (rx.test(q) && !req.categories.includes(cat)) req.categories.push(cat);
  // "Divider" also matched by "frequency divider": keep only the specific one
  if (req.categories.includes("Frequency Divider")) req.categories = req.categories.filter((c) => c !== "Divider");
  if (req.categories.includes("Digital Control Attenuator") && !/\bfixed\b/i.test(q)) req.categories = req.categories.filter((c) => c !== "Fixed Attenuator");
  // the IF band of a mixer ("IF DC–6 GHz") and a multiplier's input band are not the RF band
  const rf = q.replace(/\bIF\b[^,.;?]*?GHz/gi, " ").replace(/\binput\s+(?:frequency\s+)?\d+(?:\.\d+)?\s*(?:–|—|-|to)\s*\d+(?:\.\d+)?\s*GHz/gi, " ");
  const range = rf.match(/(\d+(?:\.\d+)?)\s*(?:GHz)?\s*(?:–|—|-|to)\s*(\d+(?:\.\d+)?)\s*GHz/i);
  if (range && Number(range[1]) < Number(range[2])) {
    req.lo = Number(range[1]);
    req.hi = Number(range[2]);
  } else {
    const upTo = rf.match(/(?:up\s+to|upto|to)\s+(\d+(?:\.\d+)?)\s*GHz/i);
    const point = rf.match(/(\d+(?:\.\d+)?)\s*GHz/i);
    if (upTo) req.point = Number(upTo[1]);
    else if (point) req.point = Number(point[1]);
  }
  const gain = q.match(/(at\s+least|min(?:imum)?|>=?|≥|over|above|around|about|approx(?:imately)?|~)?\s*(\d+(?:\.\d+)?)\s*dB\s+(?:of\s+)?(?:small[-\s]signal\s+)?gain/i) || q.match(/gain\s+(?:of\s+)?(at\s+least|min(?:imum)?|>=?|≥|over|above|around|about|~)?\s*(\d+(?:\.\d+)?)\s*dB/i);
  if (gain) {
    req.gain = Number(gain[2]);
    req.gainOp = gain[1] && /least|min|>|≥|over|above/i.test(gain[1]) ? "min" : "around";
  }
  const nf = q.match(/noise\s+figure\s+(?:of\s+)?(?:below|under|less\s+than|<=?|≤|max(?:imum)?(?:\s+of)?|at\s+most)?\s*(\d+(?:\.\d+)?)\s*dB/i) || q.match(/\bnf\s*(?:<=?|≤|below|under)\s*(\d+(?:\.\d+)?)/i);
  if (nf) req.nfMax = Number(nf[1]);
  const p1 = q.match(/p1\s?db[^0-9]{0,20}(\d+(?:\.\d+)?)\s*dBm/i);
  if (p1) req.p1dbMin = Number(p1[1]);
  const ps = q.match(/(?:psat|saturated|output\s+power)[^0-9]{0,20}(\d+(?:\.\d+)?)\s*dBm/i) || q.match(/(\d+(?:\.\d+)?)\s*dBm\s+(?:psat|saturated|output)/i);
  if (ps) req.psatMin = Number(ps[1]);
  const w = q.match(/(\d+(?:\.\d+)?)\s*W\b(?:\s+(?:output|psat|power))?/);
  if (w && !req.psatMin && /power|output|psat/i.test(q)) req.psatMin = Math.round(10 * Math.log10(Number(w[1]) * 1000) * 10) / 10;
  req.singleBias = /single[-\s]?(?:dc\s*)?(?:bias|biased|supply|voltage)|self[-\s]?biased/i.test(q);
  const tech = q.match(/\b(GaN|GaAs|InP)\b/i);
  if (tech) req.tech = tech[1].replace(/gan/i, "GaN").replace(/gaas/i, "GaAs");
  req.specs = parseSpecRequirements(q);
  req.subtypes = SUBTYPES.filter((t) => t.re.test(q));
  // VCO / multiplier / frequency-divider "output power" is Pout, not an amplifier's Psat
  if (req.categories.some((c) => /VCO|Multiplier|Frequency Divider/.test(c))) req.psatMin = null;
  return req;
}

const hasRequirements = (r) =>
  r.lo != null || r.point != null || r.gain != null || r.nfMax != null || r.p1dbMin != null || r.psatMin != null || r.singleBias || (r.specs || []).length > 0 || (r.subtypes || []).length > 0;

function checkPart(p, req) {
  const checks = [];
  if (req.lo != null) {
    const ok = p.lo != null && p.hi != null && p.lo <= req.lo && p.hi >= req.hi;
    checks.push({ ok: p.lo == null ? null : ok, label: `${req.lo}–${req.hi} GHz coverage (${fmtRange(p)})` });
  } else if (req.point != null) {
    const ok = p.lo != null && p.hi != null && p.lo <= req.point && p.hi >= req.point;
    checks.push({ ok: p.lo == null ? null : ok, label: `${req.point} GHz in band (${fmtRange(p)})` });
  }
  if (req.gain != null) {
    const ok = p.gain == null ? null : req.gainOp === "min" ? p.gain >= req.gain : Math.abs(p.gain - req.gain) <= 2;
    checks.push({ ok, label: `gain ${req.gainOp === "min" ? "≥" : "≈"} ${req.gain} dB (${p.gain ?? "?"} dB)` });
  }
  if (req.nfMax != null) checks.push({ ok: p.nf == null ? null : p.nf <= req.nfMax, label: `NF ≤ ${req.nfMax} dB (${p.nf ?? "?"} dB)` });
  if (req.p1dbMin != null) checks.push({ ok: p.p1db == null ? null : p.p1db >= req.p1dbMin, label: `P1dB ≥ ${req.p1dbMin} dBm (${p.p1db ?? "?"} dBm)` });
  if (req.psatMin != null) checks.push({ ok: p.psat == null ? null : p.psat >= req.psatMin, label: `Psat ≥ ${req.psatMin} dBm (${p.psat ?? "?"} dBm)` });
  if (req.singleBias) checks.push({ ok: p.singleBias, label: `single DC bias (${p.singleBias ? "yes, per catalogue" : "not stated"})` });
  if (req.tech) checks.push({ ok: req.tech === "GaN" ? p.tech === "GaN" : p.tech !== "GaN" ? null : false, label: `${req.tech} (${p.tech || "not GaN per catalogue"})` });
  for (const r of req.specs || []) {
    // e.g. "step" only means something for digital attenuators
    if (r.def.cats && !r.def.cats.includes(p.category) && !req.categories.some((c) => r.def.cats.includes(c))) continue;
    const v = specValue(p, r.def);
    const sym = r.op === "max" ? "≤" : r.op === "min" ? "≥" : "=";
    let ok = null;
    if (v != null) ok = r.op === "max" ? v <= r.value : r.op === "min" ? v >= r.value : Math.abs(v - r.value) <= (r.def.tol ?? 0.01);
    checks.push({ ok, label: `${r.def.label} ${sym} ${r.value}${r.def.unit ? ` ${r.def.unit}` : ""} (${v ?? "not listed"}${v != null && r.def.unit ? ` ${r.def.unit}` : ""})` });
  }
  for (const t of req.subtypes || []) checks.push({ ok: t.test(p) ? true : false, label: t.label });
  return checks;
}

const fmtRange = (p) => (p.lo != null && p.hi != null ? `${p.lo}–${p.hi} GHz` : "range not listed");
function partLine(p) {
  const bits = [
    fmtRange(p),
    p.gain != null ? `gain ${p.gain} dB` : "",
    p.nf != null ? `NF ${p.nf} dB` : "",
    p.p1db != null ? `P1dB ${p.p1db} dBm` : "",
    p.psat != null ? `Psat ${p.psat} dBm` : "",
    // the category's own parameters (insertion loss, isolation, bits, phase range …)
    ...SPEC_DEFS.filter((d) => !["oip3", "pae", "gf"].includes(d.id) || AMPLIFIER_CATEGORIES.has(p.category))
      .map((d) => {
        const v = specValue(p, d);
        if (v == null || d.id === "cur") return "";
        const raw = d.keys.map((k) => p.specs?.[k]).find((x) => x != null && x !== "");
        // ranges / multi-value fields as printed ("5.625-360", "-71/-95", "1.5~190.5")
        const shown = /[~/]|\d-\d/.test(String(raw)) ? String(raw).replace(/&plusmn;/g, "±") : `${v}`;
        return `${d.label} ${shown}${d.unit && d.unit !== ":1" ? ` ${d.unit}` : ""}`;
      })
      .filter(Boolean)
      .slice(0, 7),
    p.specs?.type ? `${p.specs.type} type` : "",
    p.volt ? `${String(p.volt).replace(/^\+?/, "+")} V${p.current != null ? ` / ${p.current} mA` : ""}` : "",
    p.packaging ? `${p.packaging}` : "",
    p.status ? p.status.toLowerCase() : "",
  ].filter(Boolean);
  const also = (p.allCategories || []).filter((c) => c !== p.category);
  return `- ${p.pn} — ${p.desc || p.category} (category: ${p.category}${also.length ? `; also listed under ${also.join(", ")}` : ""}${p.tech ? `; ${p.tech}` : ""}): ${bits.join(", ")}`;
}

function lastUserText(messages = []) {
  const prior = Array.isArray(messages) ? messages.slice(0, -1) : [];
  for (let i = prior.length - 1; i >= 0; i--) if (prior[i]?.role === "user") return typeof prior[i].content === "string" ? prior[i].content : "";
  return "";
}
function lastAssistantText(messages = []) {
  const prior = Array.isArray(messages) ? messages.slice(0, -1) : [];
  for (let i = prior.length - 1; i >= 0; i--) if (prior[i]?.role === "assistant") return typeof prior[i].content === "string" ? prior[i].content : "";
  return "";
}

/** Catalogue parts named in a text ("MML011", "MM3095"), longest match first. */
export function millerPartsIn(text = "") {
  const parts = catalogue();
  const out = [];
  for (const m of String(text).matchAll(/\b(MM[A-Z0-9-]{2,14})\b/gi)) {
    const t = m[1].toUpperCase();
    const p = parts.find((x) => x.pn.toUpperCase() === t);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

const OVERVIEW_RE = /\b(what|which)\s+(?:types?|kinds?|categories|products?)\b[^?]{0,40}\b(?:offer|make|sell|have|provide|available)|\bproduct\s+(?:types?|categories|lines?|portfolio|range)\b|\bpassive\b[^?]{0,40}\bactive\b|\bactive\b[^?]{0,40}\bpassive\b/i;

/**
 * { block, candidates, recommended } for a Miller turn. candidates: parts for
 * retrieval (best first).
 */
export function buildMillerCatalogBlock({ question = "", userQuery = "", messages = [] } = {}) {
  const out = { block: "", candidates: [], recommended: [], lead: "" };
  if (currentRagProfile().id !== "miller") return out;
  const parts = catalogue();
  if (!parts.length) return out;
  const q = String(userQuery || question || "");
  const lines = [];

  // 1) Category overview + passive / active (product-type questions)
  if (OVERVIEW_RE.test(q) || OVERVIEW_RE.test(question)) {
    const byCat = new Map();
    for (const p of parts) byCat.set(p.category, [...(byCat.get(p.category) || []), p]);
    lines.push(
      "MILLER MMIC CATALOGUE CATEGORIES (millermmic.com product data — answer product-type questions from this list; do not invent example parts, ranges or packages; never write 'Various'):"
    );
    for (const [cat, ps] of [...byCat].sort((a, b) => b[1].length - a[1].length)) {
      const los = ps.map((p) => p.lo).filter((v) => v != null);
      const his = ps.map((p) => p.hi).filter((v) => v != null);
      const range = los.length && his.length ? `${Math.min(...los)}–${Math.max(...his)} GHz` : "range not listed";
      const rec = ps.filter((p) => /recommended/i.test(p.status));
      const ex = (rec.length ? rec : ps.filter((p) => !/obsolete/i.test(p.status)).length ? ps.filter((p) => !/obsolete/i.test(p.status)) : ps).slice(0, 3).map((p) => p.pn);
      lines.push(`- ${cat}: ${ps.length} parts, ${range}${ex.length ? `, e.g. ${ex.join(", ")}` : ""}. Type: ${CATEGORY_KIND[cat] || "see datasheet"}.`);
    }
    lines.push(
      "Note: 'Divider' = power dividers / combiners (passive). 'Frequency Divider' is a separate category of active dividers. The passive / active type above is the general RF classification of each category — say so, and check a part's datasheet bias section before calling that part passive."
    );
  }

  // 2) Requirements → catalogue match (selection questions)
  let req = parseRfRequirements(q);
  if (!req.categories.length) {
    // Follow-ups keep the thread's selection: "what is the max supported frequency?" keeps
    // the product type; "what about isolation above 50 dB?" keeps type, band and the
    // earlier limits, with the new limit added (or replacing the same parameter).
    const prev = parseRfRequirements(lastUserText(messages));
    if (prev.categories.length) {
      const refine = hasRequirements(req) || /^\s*(?:and|what\s+about|how\s+about|with|only|instead|now|also|any|same|but)\b/i.test(q);
      req = { ...req, categories: prev.categories };
      if (refine) {
        if (req.lo == null && req.point == null) Object.assign(req, { lo: prev.lo, hi: prev.hi, point: prev.point });
        for (const k of ["gain", "gainOp", "nfMax", "p1dbMin", "psatMin", "tech"]) if (req[k] == null || req[k] === "") req[k] = prev[k];
        req.singleBias = req.singleBias || prev.singleBias;
        const ids = new Set((req.specs || []).map((x) => x.def.id));
        req.specs = [...(req.specs || []), ...(prev.specs || []).filter((x) => !ids.has(x.def.id))];
        const st = new Set((req.subtypes || []).map((t) => t.label));
        req.subtypes = [...(req.subtypes || []), ...(prev.subtypes || []).filter((t) => !st.has(t.label))];
      }
    }
  }
  const named = millerPartsIn(q);
  if (hasRequirements(req) && !named.length) {
    let pool = parts;
    if (req.categories.length) {
      const primary = parts.filter((p) => req.categories.includes(p.category));
      const listed = parts.filter((p) => !req.categories.includes(p.category) && p.allCategories.some((c) => req.categories.includes(c)));
      pool = [...primary, ...listed];
    }
    const scored = pool.map((p) => {
      const checks = checkPart(p, req);
      const fails = checks.filter((c) => c.ok === false).length;
      const unknown = checks.filter((c) => c.ok == null).length;
      const primary = !req.categories.length || req.categories.includes(p.category);
      // closeness: gain distance, NF, band width (tighter band first), recommended status
      const gainDist = req.gain != null && p.gain != null ? Math.abs(p.gain - req.gain) : 0;
      const width = p.lo != null && p.hi != null ? p.hi - p.lo : 999;
      const rank = fails * 100 + unknown * 10 + (primary ? 0 : 5) + gainDist + (p.nf || 0) * 0.5 + (/obsolete|not recommended/i.test(p.status) ? 50 : 0) + width * 0.001;
      return { p, checks, fails, unknown, primary, rank };
    });
    scored.sort((a, b) => a.rank - b.rank);
    const meets = scored.filter((s) => s.fails === 0 && s.unknown === 0).slice(0, 6);
    // A near miss must still be in the right frequency region (half the asked band, or
    // the asked point within its band ±20 %) — a 1–4 GHz LNA is no alternative at 45–90 GHz.
    const inRegion = (p) => {
      if (p.lo == null || p.hi == null) return false;
      if (req.lo != null) return Math.min(p.hi, req.hi) - Math.max(p.lo, req.lo) >= 0.5 * (req.hi - req.lo);
      if (req.point != null) return p.lo <= req.point * 1.2 && p.hi >= req.point * 0.8;
      return true;
    };
    const near = scored.filter((s) => (s.fails === 1 || (s.fails === 0 && s.unknown > 0)) && inRegion(s.p)).slice(0, 4);
    out.recommended = meets.map((s) => s.p);
    out.candidates = [...meets, ...near].map((s) => s.p).slice(0, 6);
    const reqText = [
      req.categories.length ? req.categories.join(" / ") : "",
      req.lo != null ? `covers ${req.lo}–${req.hi} GHz` : req.point != null ? `operates at ${req.point} GHz` : "",
      req.gain != null ? `gain ${req.gainOp === "min" ? "≥" : "≈"} ${req.gain} dB` : "",
      req.nfMax != null ? `NF ≤ ${req.nfMax} dB` : "",
      req.p1dbMin != null ? `P1dB ≥ ${req.p1dbMin} dBm` : "",
      req.psatMin != null ? `Psat ≥ ${req.psatMin} dBm` : "",
      req.singleBias ? "single DC bias" : "",
      req.tech || "",
      ...(req.specs || []).map((x) => `${x.def.label} ${x.op === "max" ? "≤" : x.op === "min" ? "≥" : "="} ${x.value}${x.def.unit ? ` ${x.def.unit}` : ""}`),
      ...(req.subtypes || []).map((t) => t.label),
    ].filter(Boolean);
    lines.push(
      `CATALOGUE MATCH for: ${reqText.join(", ")} (millermmic.com product-page data; check each part against its datasheet in the sources and quote the datasheet values — product-page figures can differ from datasheet typ / max):`
    );
    if (meets.length) {
      lines.push("MEETS ALL STATED REQUIREMENTS (recommend from these first, best first):", ...meets.map((s) => partLine(s.p)));
    } else {
      lines.push("NO catalogue part meets every stated requirement — say so in the first sentence, then give the closest alternatives and what each misses.");
    }
    if (near.length) {
      lines.push(
        "CLOSE ALTERNATIVES (do NOT call these a fit; say what differs):",
        ...near.map((s) => `${partLine(s.p)} — misses: ${s.checks.filter((c) => c.ok !== true).map((c) => c.label).join("; ")}`)
      );
    }
  }

  // 3) Identity of parts named now or in the previous answer (category, product-page values)
  const threadParts = named.length ? named : millerPartsIn(lastAssistantText(messages)).slice(0, 6);
  if (threadParts.length) {
    lines.push(
      "PART IDENTITY (millermmic.com catalogue — authoritative product type; a 'Driver Amplifier' is NOT a power amplifier even if the website also lists it under Power Amplifiers; the numbers are the PRODUCT-PAGE values — when asked to compare datasheet vs product page, compare them with the datasheet values in the sources):",
      ...threadParts.map(partLine)
    );
  }

  // 4) Technology / maximum frequency questions (GaN vs GaAs)
  if (/\b(gan|gaas|technolog\w*|process)\b/i.test(q) || /max(?:imum)?\s+(?:supported\s+)?frequency|highest\s+frequency/i.test(q)) {
    const cats = req.categories.length ? req.categories : [...AMPLIFIER_CATEGORIES];
    const pool = parts.filter((p) => cats.includes(p.category) && p.hi != null);
    const summarize = (ps) => {
      const best = [...ps].sort((a, b) => b.hi - a.hi)[0];
      return best ? `${ps.length} parts, highest frequency ${best.hi} GHz (${best.pn}, ${fmtRange(best)})` : "none listed";
    };
    const gan = pool.filter((p) => p.tech === "GaN");
    const other = pool.filter((p) => p.tech !== "GaN");
    lines.push(
      `TECHNOLOGY SUMMARY for ${cats.join(" / ")} (catalogue: 'GaN' when the product description says GaN or the part is an MMG… GaN part; the rest are not marked GaN in the catalogue — their datasheets state the process, usually GaAs):`,
      `- GaN: ${summarize(gan)}`,
      `- Not GaN (GaAs per datasheets): ${summarize(other)}`
    );
    const target = req.point ?? parseRfRequirements(lastUserText(messages)).point;
    const bestOf = (ps) => [...ps].sort((a, b) => b.hi - a.hi)[0];
    const g = bestOf(gan);
    const o = bestOf(other);
    let answer = `ANSWER FIRST (from the catalogue, do not contradict it): ${gan.length && other.length ? "Both GaN and GaAs" : gan.length ? "GaN" : "GaAs"} ${cats.join(" / ").toLowerCase()} are available. Highest frequency: GaN up to ${g ? `${g.hi} GHz (${g.pn})` : "—"}; GaAs up to ${o ? `${o.hi} GHz (${o.pn})` : "—"}.`;
    if (target != null) {
      // narrow bands built around the target first (MMP132 27–30 GHz before MMP108 18–40 GHz)
      const cover = pool.filter((p) => p.lo <= target && p.hi >= target).sort((a, b) => a.hi - a.lo - (b.hi - b.lo));
      const cg = cover.filter((p) => p.tech === "GaN");
      const ca = cover.filter((p) => p.tech !== "GaN");
      answer += ` At ${target} GHz: GaAs ${ca.length ? ca.slice(0, 5).map((p) => p.pn).join(", ") : "none"}; GaN ${cg.length ? cg.slice(0, 5).map((p) => p.pn).join(", ") : "none"}.`;
      lines.push(
        `- Parts covering ${target} GHz in ${cats.join(" / ")}: ${cover.length ? cover.slice(0, 10).map((p) => `${p.pn} (${p.desc}, ${fmtRange(p)}, ${p.tech || "GaAs"})`).join("; ") : "none"}.`,
        "Stay consistent with the previous answer: if it recommended a part, say how it relates to this summary (e.g. it is a driver amplifier, GaAs)."
      );
      // their datasheets are the evidence for this follow-up (both technologies)
      if (!out.candidates.length) out.candidates = [...ca.slice(0, 2), ...cg.slice(0, 2)];
    }
    lines.push(answer);
    out.lead = answer.replace(/^ANSWER FIRST \(from the catalogue, do not contradict it\): /, "");
  }

  out.block = lines.join("\n");
  return out;
}
