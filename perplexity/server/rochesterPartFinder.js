/**
 * Part finder for Rochester chat turns resolved by the Conversational Query
 * Resolution Layer (rochesterIntentClassifier.js → intent.resolution):
 *   - task "find_parts"   "List some high side gate drivers with available stock"
 *   - task "replacement"  "I need a replacement for STM806SM6F"
 * Candidates come from the part-profile index (catalogue Technology Group /
 * Description / Package for every part with a datasheet in Milvus); stock and
 * price are always the LIVE catalogue values for the shortlisted ids. No web
 * search and no datasheet-chunk keyword guessing on these turns.
 */
import { fetchRochesterCatalogProducts, fetchRochesterCatalogRowsByIds } from "./rochesterCatalog.js";
import { isIdentifierTerm, partKey, profileFromCatalogProduct } from "./rochesterPartIndex.js";
export { isIdentifierTerm };
import {
  deviceGroupPhrases,
  getPartProfile,
  partSourceMode,
  partSourceReady,
  replacementCandidates,
  requirementCandidates,
} from "./rochesterPartSource.js";
import { rankAttributeForQuery, readAttributeFromDatasheets, specRequirementText, verifySpecRequirements } from "./rochesterSpecVerify.js";

const pick = (snippet, label) => (String(snippet || "").match(new RegExp(`^${label}:\\s*(.+)$`, "mi")) || [])[1]?.trim() || "";

function liveFacts(row) {
  const s = row?.snippet || "";
  const stockTxt = pick(s, "Total inventory on hand");
  const stock = stockTxt === "" ? null : Number(String(stockTxt).replace(/[^0-9]/g, ""));
  return {
    mpn: pick(s, "Manufacturer OPN"),
    // "ANA; original manufacturer Analog" → "Analog"
    manufacturer: (() => {
      const m = pick(s, "Manufacturer");
      return (m.match(/original manufacturer\s+(.+)$/i) || [])[1]?.trim() || m;
    })(),
    description: pick(s, "Description"),
    package: pick(s, "Package"),
    availability: pick(s, "Availability"),
    stock: Number.isFinite(stock) ? stock : null,
    unitPrice: pick(s, "Unit price"),
    priceTiers: pick(s, "Price tiers"),
    lifecycle: pick(s, "Manufacturer life cycle"),
    url: row.url,
  };
}

const cell = (v) => String(v || "—").replace(/\|/g, "/").replace(/\s+/g, " ").trim().slice(0, 90) || "—";

/** Resolution usable by the finder (index loaded + enough to search on). */
export function partFinderApplies(intent) {
  const r = intent?.resolution;
  if (!r || process.env.ROCHESTER_PART_FINDER === "0") return false;
  // Candidate source: ROCHESTER_PART_INDEX=true (MongoDB) | false (live API) | file (in-memory).
  if (!partSourceReady()) return false;
  if (r.task === "replacement") return Boolean(r.replacementFor || intent.part);
  return Boolean(r.technologyGroups?.length || r.deviceType);
}

/**
 * @returns {Promise<null | { mode, rows, addendum, candidates: object[], original: object|null, requirements }>}
 */
/** Parts listed in the previous assistant answer (first column of its tables). */
export function partsShownInLastAnswer(messages = []) {
  const last = [...(Array.isArray(messages) ? messages : [])].reverse().find((m) => m?.role === "assistant");
  const text = typeof last?.content === "string" ? last.content : "";
  const out = [];
  for (const line of text.split("\n")) {
    // NXP / Toshiba MPNs carry commas and brackets: 74HC4067DB,118 · TLP734F(D4-GR,M,F)
    const m = line.match(/^\|\s*\**([A-Z0-9][A-Z0-9#+/.,()\\\-]{3,40}?)\**\s*\|/);
    if (m && !/^(MPN|PART|---)/i.test(m[1])) out.push(m[1]);
  }
  return [...new Set(out)];
}

const MCU_DEVICE_RE = /\b(?:micro[-\s]?controllers?|mcus?|micro[-\s]?processors?|mpus?)\b/i;
const MCU_GROUPS = ["32-Bit", "16-Bit", "8-Bit", "64-Bit", "Other/Misc MCU-MPU"];
// Qualifiers the catalogue description never contains: temperature grade (checked in the
// datasheet as a spec requirement), stock words (inStockRequired), manufacturer names
// (manufacturer filter, catalogue uses codes such as STM / TIS).
const QUALIFIER_TERM_RE =
  /^(?:(?:industrial|automotive|military|mil|commercial|extended|wide)[-\s]*(?:temp(?:erature)?(?:[-\s]*(?:range|grade|rated))?|grade|rated)?|temp(?:erature)?[-\s]*(?:range|grade|rated)?|in[-\s]?stock|available(?:\s+now)?|stocked|low[-\s]?power|rohs(?:[-\s]compliant)?)$/i;
const MANUFACTURER_WORD_RE =
  /^(?:st|stm|stmicro(?:electronics)?|st\s*micro(?:electronics)?|texas\s+instruments|ti|nxp|freescale|motorola|microchip|atmel|infineon|cypress|renesas|analog\s+devices|adi|maxim|linear(?:\s+technology)?|onsemi|on\s+semi(?:conductor)?|intel|amd|xilinx|lattice|silicon\s+labs|nordic|toshiba|rohm|nexperia|vishay|rochester(?:\s+electronics)?)$/i;

/**
 * Resolver output → catalogue query. "industrial-temperature microcontrollers in stock"
 * resolved to group "Other/Misc MCU-MPU" (649 parts; most MCUs are in 8/16/32/64-Bit)
 * plus must-term "industrial-temperature" that no description contains → 0 candidates,
 * "no industrial MCUs in stock" although thousands exist.
 */
export function normalizeFinderResolution(res = {}, userQuery = "") {
  const r = { ...res };
  const groups = Array.isArray(r.technologyGroups) ? r.technologyGroups : [];
  // "MCUs" → every MCU group; "32-bit microprocessor" stays 32-bit (8-bit HCS08 parts were listed).
  if (
    MCU_DEVICE_RE.test(String(r.deviceType || "")) &&
    !/\b\d{1,2}[-\s]?bit\b/i.test(String(r.deviceType || "")) &&
    groups.every((g) => /mcu|mpu|bit$/i.test(String(g)))
  ) {
    r.technologyGroups = [...new Set([...groups, ...MCU_GROUPS])];
  }
  const mfr = String(r.manufacturer || "").toLowerCase();
  const device = String(r.deviceType || "").toLowerCase();
  r.mustTerms = [
    ...new Set(
      (Array.isArray(r.mustTerms) ? r.mustTerms : [])
        .map((t) => cleanMustTerm(t, mfr))
        .filter((s) => {
          if (!s) return false;
          if (QUALIFIER_TERM_RE.test(s) || MANUFACTURER_WORD_RE.test(s) || GENERIC_TERM_RE.test(s)) return false;
          const l = s.toLowerCase();
          if (mfr && (l === mfr || mfr.includes(l))) return false;
          // the device type itself is already searched as a device term
          if (device && (l === device || device.includes(l))) return false;
          return true;
        })
    ),
  ];
  // "embedded Linux gateway": Linux needs an application processor (MMU) — Cortex-M0 MCUs were listed.
  if (
    /\blinux\b/i.test(String(userQuery || "")) &&
    (r.technologyGroups || []).some((g) => /bit$|mcu|mpu/i.test(String(g))) &&
    !r.mustTerms.some((t) => /cortex-?a|powerpc|x86|mips/i.test(t))
  ) {
    r.mustTerms = [...r.mustTerms.filter((t) => !/^arm$/i.test(t)), "Cortex-A"];
  }
  r.technologyGroups = expandSiblingGroups(r.technologyGroups, r.deviceType, userQuery);
  r.specRequirements = normalizeSpecRequirements(r.specRequirements, [r.deviceType, ...(r.technologyGroups || [])].join(" | "));
  return r;
}

// Words that never narrow a catalogue description: "Motorola 68000-family" → "68000",
// "80C186 compatible" → "80C186", "CMOS-compatible" → "CMOS".
const FILLER_WORD_RE =
  /\b(?:family|families|series|compatible|compatibility|architecture|based|type|style|devices?|components?|parts?|ics?|chips?|or\s+similar|similar|equivalent|legacy|preferably)\b/gi;
// Whole terms that describe a use, not the part ("logic device", "firmware storage", "ambient").
const GENERIC_TERM_RE =
  /^(?:power\s+)?(?:transistors?|devices?|components?|ics?|chips?|parts?|logic)$|^(?:ambient|isolation|isolate|firmware(?:\s+storage)?|storage|long[-\s]?term(?:\s+availability)?|availability|high[-\s]?availability|production|embedded|gateway|linux|industrial|automotive|precision|motor[-\s]?drive)$/i;

export function cleanMustTerm(term = "", mfr = "") {
  let s = String(term || "").trim();
  if (!s) return "";
  const words = s.split(/\s+/);
  if (words.length > 1) {
    // "Motorola 68000-family": drop the manufacturer word, keep the family number.
    s = words.filter((w) => !MANUFACTURER_WORD_RE.test(w) && !(mfr && w.toLowerCase() === mfr)).join(" ");
  }
  s = s.replace(FILLER_WORD_RE, " ").replace(/[-–\s]+$/g, "").replace(/^[-–\s]+/g, "").replace(/\s{2,}/g, " ").trim();
  return s;
}

/**
 * Device kinds that share a catalogue group with the requested one but answer a different
 * need: "optocoupler to isolate a 24 V input from a 3.3 V MCU" listed isolated gate drivers
 * (FOD8343, FOD3180) first. They rank last unless the user asked for that kind.
 */
const AVOID_BY_KIND = [
  { kind: /opto|photo[-\s]?coupler|isolat/i, avoid: ["gate driver", "gate drivers", "triac"], unless: /\b(?:gate|igbt|mosfet\s+driv|triac|scr|ac\s+load)\b/i },
  { kind: /\bmux|multiplexer/i, avoid: ["decoder"], unless: /\bdecod/i },
  { kind: /temp(?:erature)?\s*sens/i, avoid: ["fan controller"], unless: /\bfan\b/i },
];
export function avoidTermsFor(r = {}, userQuery = "") {
  const kind = [r.deviceType, ...(r.technologyGroups || [])].join(" | ");
  const out = [];
  for (const a of AVOID_BY_KIND) if (a.kind.test(kind) && !a.unless.test(String(userQuery || ""))) out.push(...a.avoid);
  return out;
}

/**
 * Catalogue groups split one device kind over several names; the resolver picks one
 * ("Serial Flash" for a 5 V parallel flash, "Optocouplers/Photo Ics" which is the
 * subcategory, not the group of 6N137). Add the siblings unless the user named the kind.
 */
const SIBLING_GROUPS = [
  { re: /flash/i, unless: /\b(?:serial|parallel|spi|qspi|nand|nor)\b/i, groups: ["Serial Flash", "Parallel Flash"] },
  { re: /eeprom|eprom/i, unless: /\b(?:serial|parallel|i2c|i²c|spi|microwire)\b/i, groups: ["Serial EEPROMs", "OTP/EPROMs/UVPROMs"] },
  { re: /non[-\s]?volatile|nvram|nv\s*memory|nv\s*sram/i, unless: /\bnvram\b|\bsram\b/i, groups: ["Non-Volatile SRAMs", "Other/Misc NV memory", "FRAM", "Serial EEPROMs", "OTP/EPROMs/UVPROMs", "Parallel Flash", "Serial Flash"] },
  { re: /opto|photo[-\s]?coupler/i, groups: ["Optocouplers", "Optocouplers/Photo Ics", "Photo Ics"] },
  { re: /digital\s+isolator/i, groups: ["Digital Isolators"] },
  { re: /mux|multiplexer|demultiplexer/i, groups: ["Switch/Mux/Demux/Decode", "Multiplexers/Switches", "Analog Multiplexers", "Analog Switches"] },
  { re: /temp(?:erature)?\s*sens|thermistor|thermal/i, groups: ["Temp Sensors/Thermal Mgmnt", "Temperature Sensors"] },
  { re: /current[-\s]?sense/i, groups: ["Sense/Feedback Amps", "Instrumentation Amplifiers"] },
  { re: /tvs|esd|surge|transient|protection/i, groups: ["ESD/TVS/Surge/OVP", "Diode Arrays"] },
  { re: /^logic(?:\s+(?:device|ic|gate))?s?$|logic\s+gates?/i, groups: ["Logic Gates", "Buffers/Drivers/Transceivers", "Inverters", "Flip-Flops/Latches", "Other/Misc Logic"] },
  { re: /^dsps?$|digital\s+signal\s+processor/i, groups: ["Other/Misc DSP", "16-Bit", "32-Bit", "32-Bit, FP"] },
];
export function expandSiblingGroups(groups = [], deviceType = "", userQuery = "") {
  const list = Array.isArray(groups) ? groups.filter(Boolean) : [];
  const out = new Set(list);
  for (const s of SIBLING_GROUPS) {
    const hit = s.re.test(String(deviceType || "")) || list.some((g) => s.re.test(g));
    if (!hit) continue;
    // the user (not the resolver) named the kind: "serial flash", "NVRAM"
    if (s.unless && s.unless.test(String(userQuery || deviceType || ""))) continue;
    for (const g of s.groups) out.add(g);
  }
  return [...out];
}

const VETO_KIND_RE =
  /flash|eeprom|eprom|memory|sram|nvram|fram|logic|gates?\b|buffer|inverter|flip|latch|tvs|esd|surge|transient|zener|diode|protection|mosfet|transistor|igbt|\bfets?\b/i;
const REGULATOR_RE = /\b(?:regulators?|ldos?|linear\s+reg\w*)\b/i;

/**
 * Resolver spec rows → checkable rows. Seen 2026-11-28 ("3.3 V linear regulator, ≥500 mA
 * from 5 V"): {parameter:"", 3.3 V, at_least} let any datasheet voltage ≥ 3.3 V (6 V abs
 * max) pass, so 1 V / 1.8 V / 2.8 V regulators were listed; "−40 °C" became "≥ −40 °C",
 * which every part passes.
 *  - regulator + unnamed or output voltage → output voltage ≈ value (checked in the
 *    catalogue description: "Fixed 1 REG 3.3V 500mA")
 *  - regulator output / load current → checked in the description too
 *  - input / supply voltage V → the part must accept it (input max ≥ value)
 *  - temperature ≤ 0 °C → the rated minimum must reach it (min ≤ value)
 */
export function normalizeSpecRequirements(reqs = [], deviceType = "") {
  const regulator = REGULATOR_RE.test(String(deviceType || ""));
  // Kinds whose catalogue description states the voltage RATING (memory / logic supply,
  // TVS stand-off, MOSFET VDS) — op amps state a minimum ("+1.8V/750nA"), so no veto there.
  const vetoKind = !regulator && VETO_KIND_RE.test(String(deviceType || ""));
  return (Array.isArray(reqs) ? reqs : []).map((q) => {
    const r = { ...q };
    const p = String(r.parameter || "").toLowerCase();
    const unit = String(r.unit || "");
    if (/^°?c$/i.test(unit.replace("°", "")) || /°c/i.test(unit)) {
      if (Number(r.value) <= 0) {
        r.parameter = r.parameter || "operating temperature";
        r.comparison = "at_most";
      } else if (/temp/.test(p) && r.comparison !== "at_most") r.comparison = "at_least";
      return r;
    }
    if (/^[kmµu]?v$/i.test(unit)) {
      if (/\b(?:input|vin|supply)\b/.test(p)) return { ...r, comparison: "at_least", ...(vetoKind ? { _descVeto: "vmin" } : {}) };
      if (regulator && (!p || /\b(?:output|vout|fixed)\b/.test(p))) return { ...r, parameter: "output voltage", comparison: "about", _descField: "vout" };
      // Rating the part must reach (5 V flash, 24 V TVS line, 24 V MOSFET): a description whose
      // highest voltage is below it contradicts ("3.0 V Flash", "TVS 5V (Max) 15V"). Still datasheet-checked.
      if (vetoKind && r.comparison !== "at_most" && (!p || /supply|operat|vcc|vdd|working|stand-?off|drain|vds|breakdown|reverse|collector|vce|rated|system|line|rail/.test(p))) {
        return { ...r, _descVeto: "vmin" };
      }
      return r;
    }
    if (/^[kmµu]?a$/i.test(unit) && regulator && (!p || /\b(?:output|load|current|iout)\b/.test(p))) {
      return { ...r, parameter: r.parameter || "output current", comparison: "at_least", _descField: "iout" };
    }
    // Memory density: "≥ 512 Kbit" is in the catalogue description ("512kbit", "4 Megabit", "64Kx8").
    if (/^(?:[kmg](?:i?b|bit|bits)?|bits?|bytes?|[kmg]bytes?)$/i.test(unit.replace(/\s+/g, "")) || /capacity|density|memory\s+size/.test(p)) {
      return { ...r, parameter: "capacity", comparison: r.comparison === "about" ? "at_least" : r.comparison || "at_least", _descField: "capacity" };
    }
    return r;
  });
}

const toBase = (value, unit) => {
  const u = String(unit || "");
  const k = /^m/.test(u) ? 1e-3 : /^[µu]/.test(u) ? 1e-6 : /^k/i.test(u) ? 1e3 : 1;
  return Number(value) * k;
};

/**
 * Description check for the description-checkable requirements (_descField).
 * "IC VOLT REG Fixed 1 REG 2.8V 250mA" → voltages [2.8], currents [0.25 A].
 * Returns null when nothing is description-checkable, else a function
 * profile → false (contradicts) | "confirmed" | "unknown" (adjustable / not stated).
 */
/**
 * Fixed output voltage encoded in a regulator part number, only for the common
 * spellings: "LP5907QMFX-3.3Q1" / "REG104FA-3.3" (3.3), "TLV1117-33" (3.3),
 * "TPS79633DCQ" / "TPS79628" (3.3 / 2.8: 5-digit core, last two digits),
 * "MAX8841ELT26+" (2.6: suffix digits). "01" / "00" = adjustable → null.
 */
export function mpnFixedVoltage(mpn = "") {
  const m = String(mpn || "").toUpperCase();
  const tenth = (d) => (d === "00" || d === "01" ? null : Number(d) / 10 >= 1 && Number(d) / 10 <= 5.5 ? Number(d) / 10 : null);
  let x = m.match(/-(\d\.\d{1,2})(?![\d])/);
  if (x) return Number(x[1]);
  x = m.match(/-(\d{2})(?=[A-Z/+#]|$)/);
  if (x && tenth(x[1])) return tenth(x[1]);
  // "REG104FA-3KTTT", "REG103UA-3/2K5": whole volts
  x = m.match(/-([1-5])(?=[A-Z/])/);
  if (x) return Number(x[1]);
  x = m.match(/^(?:TPS|TLV)\d{3}(\d{2})(?=[A-Z])/);
  if (x && tenth(x[1])) return tenth(x[1]);
  x = m.match(/^MAX\d{4}[A-Z]{2,4}(\d{2})\+?(?:T|\/V\+?T?)?$/);
  if (x && tenth(x[1])) return tenth(x[1]);
  return null;
}

/** Capacity in bits from a catalogue description: "512kbit", "4 Megabit", "16Mbit", "64KX8", "2M x 8". */
export function descriptionBits(text = "") {
  const d = String(text || "");
  const mult = (u) => (/^g/i.test(u) ? 2 ** 30 : /^m/i.test(u) ? 2 ** 20 : /^k/i.test(u) ? 2 ** 10 : 1);
  const out = [];
  for (const m of d.matchAll(/(\d+(?:\.\d+)?)\s?-?\s?(k|m|g|kilo|mega|giga)\s?-?\s?(?:bits?|b)(?![a-z])/gi)) {
    // "512kB" is bytes only when the B is upper-case and not part of "bit"
    const bytes = /b$/.test(m[0]) ? false : /B$/.test(m[0]);
    out.push(Number(m[1]) * mult(m[2]) * (bytes ? 8 : 1));
  }
  for (const m of d.matchAll(/(\d+)\s?(k|m|g)\s?x\s?(\d+)(?![\d])/gi)) out.push(Number(m[1]) * mult(m[2]) * Number(m[3]));
  return out;
}

const capacityBits = (value, unit) => {
  const u = String(unit || "").replace(/\s+/g, "");
  const k = /^g/i.test(u) ? 2 ** 30 : /^m/i.test(u) ? 2 ** 20 : /^k/i.test(u) ? 2 ** 10 : 1;
  const bytes = /^[kmg]?(?:B|bytes?)$/.test(u) && !/bit/i.test(u);
  return Number(value) * k * (bytes ? 8 : 1);
};

export function descriptionSpecCheck(reqs = []) {
  const vout = reqs.find((r) => r._descField === "vout");
  const iout = reqs.find((r) => r._descField === "iout");
  const cap = reqs.find((r) => r._descField === "capacity");
  const vetoes = reqs.filter((r) => r._descVeto === "vmin" && Number(r.value) > 0);
  if (!vout && !iout && !cap && !vetoes.length) return null;
  const vetoV = vetoes.length ? Math.max(...vetoes.map((r) => toBase(r.value, r.unit))) : null;
  const wantV = vout ? toBase(vout.value, vout.unit) : null;
  const wantA = iout ? toBase(iout.value, iout.unit) : null;
  const wantBits = cap ? capacityBits(cap.value, cap.unit) : null;
  const fn = (p) => {
    const d = String(p?.description || "");
    const adjustable = /\badj(?:ustable)?\b/i.test(d);
    let volts = [...d.matchAll(/(?:^|[\s,(/-])(\d+(?:\.\d+)?)\s?-?\s?V(?:olts?)?(?![a-z])/gi)].map((m) => Number(m[1]));
    // Fixed-output regulators carry the voltage in the part number: LP5907QMFX-3.3Q1, TLV1117-33.
    if (!volts.length && vout) {
      const v = mpnFixedVoltage(p?.mpn);
      if (v) volts = [v];
    }
    // "250-mA", "1-A", "1.5 A"
    const amps = [...d.matchAll(/(?:^|[\s,(/-])(\d+(?:\.\d+)?)\s?-?\s?(mA|A)(?![a-z])/gi)].map((m) => Number(m[1]) * (/^m/i.test(m[2]) ? 1e-3 : 1));
    let unknown = false;
    // The part's voltage rating from the description: TVS / ESD → the first value (stand-off,
    // "5V (Max) 30V" = 5 V working, 30 V clamp), else the highest stated (supply range max).
    let vetoConfirmed = false;
    if (vetoV != null && volts.length) {
      const rating = /\b(?:tvs|esd)\b/i.test(d) ? volts[0] : Math.max(...volts);
      if (rating < vetoV * 0.95) return false;
      vetoConfirmed = true;
    } else if (vetoV != null) {
      // No voltage in the description: the rating is unknown, so a capacity match alone
      // must not make "Flash, 512KX16" (a 3 V part) outrank "5.0 Volt-only" flash.
      unknown = true;
    }
    if (wantBits != null) {
      const bits = descriptionBits(d);
      if (bits.length) {
        const best = Math.max(...bits);
        if (cap.comparison === "at_most" ? Math.min(...bits) > wantBits : best < wantBits * 0.999) return false;
      } else unknown = true;
    }
    if (wantV != null) {
      if (volts.length && !adjustable) {
        if (!volts.some((v) => Math.abs(v - wantV) <= wantV * 0.015)) return false;
      } else unknown = true;
    }
    if (wantA != null) {
      if (amps.length) {
        if (Math.max(...amps) < wantA * 0.9999) return false;
      } else unknown = true;
    }
    // Only a rating check: "confirmed" when the description states a sufficient rating
    // ("5.0 Volt-only", "2.5V - 5.5V") — the datasheet check still runs for parts with one.
    if (!vout && !iout && !cap) return vetoConfirmed ? "confirmed" : "unknown";
    return unknown ? "unknown" : "confirmed";
  };
  fn.describe = (p) => {
    const d = String(p?.description || "");
    const v = (d.match(/(?:^|[\s,(/-])(\d+(?:\.\d+)?\s?V)(?![a-z])/i) || [])[1];
    const a = (d.match(/(?:^|[\s,(/-])(\d+(?:\.\d+)?\s?m?A)(?![a-z])/i) || [])[1];
    const adj = /\badj(?:ustable)?\b/i.test(d);
    const bits = cap ? descriptionBits(d) : [];
    const fmtBits = (b) => (b >= 2 ** 20 ? `${+(b / 2 ** 20).toFixed(2)} Mbit` : `${+(b / 2 ** 10).toFixed(1)} Kbit`);
    return [cap && bits.length ? fmtBits(Math.max(...bits)) : "", vout && v && !adj ? `${v} out` : "", adj ? `adjustable output (${vout ? `${vout.value} ${vout.unit}` : "requested"} setting not confirmed)` : "", iout && a ? a : ""].filter(Boolean).join(", ");
  };
  return fn;
}

/**
 * Safety net for follow-up turns: the resolver carried the earlier requirements but
 * dropped the NEW one ("It needs to operate at −40°C." → no temperature spec), and read
 * "Now include other manufacturers" as "exclude the shown manufacturer".
 */
export function applyTurnOverrides(res = {}, userQuery = "") {
  const r = { ...res, specRequirements: [...(res.specRequirements || [])] };
  const q = String(userQuery || "");
  const temp = q.match(/([-−–])\s?(\d{1,3})\s?°?\s?C\b/i);
  if (temp && !r.specRequirements.some((s) => /°?c$/i.test(String(s.unit || "")) && Number(s.value) < 0)) {
    r.specRequirements.push({ parameter: "operating temperature", value: -Number(temp[2]), unit: "°C", comparison: "at_most" });
  }
  const hot = q.match(/(?:\+|up\s+to\s+|to\s+)(\d{2,3})\s?°?\s?C\b/i);
  if (hot && !r.specRequirements.some((s) => /°?c$/i.test(String(s.unit || "")) && Number(s.value) > 0)) {
    r.specRequirements.push({ parameter: "operating temperature", value: Number(hot[1]), unit: "°C", comparison: "at_least" });
  }
  // "industrial-temperature" = −40 °C … +85 °C: both ends (the resolver picked only one).
  const grade = q.match(/\b(industrial|automotive|military|mil)[-\s]*(?:temp(?:erature)?|grade|rated)\b/i);
  if (grade) {
    const [lo, hi] = /automotive/i.test(grade[1]) ? [-40, 125] : /mil/i.test(grade[1]) ? [-55, 125] : [-40, 85];
    const specs = r.specRequirements.filter((s) => !/°?c$/i.test(String(s.unit || "")));
    r.specRequirements = [
      ...specs,
      { parameter: "operating temperature", value: lo, unit: "°C", comparison: "at_most" },
      { parameter: "operating temperature", value: hi, unit: "°C", comparison: "at_least" },
    ];
  }
  if (/\b(?:include|add|also|any|all)\s+(?:other\s+|the\s+other\s+|all\s+)?manufacturers?\b|\bany\s+manufacturer\b|\bother\s+manufacturers?\s+too\b/i.test(q)) {
    r.manufacturer = "";
    r.differentManufacturer = false;
    r.excludeShownParts = false;
  }
  return r;
}

export async function runRochesterPartFinder({ intent, userQuery = "", clientConfig, messages = [] }) {
  if (!partFinderApplies(intent)) return null;
  const r = normalizeFinderResolution(applyTurnOverrides(intent.resolution, userQuery), userQuery);
  const t0 = Date.now();
  // Follow-ups: "any other part?" / "from a different manufacturer?" exclude what was already shown.
  const shown = r.excludeShownParts || r.differentManufacturer ? partsShownInLastAnswer(messages) : [];
  const shownProfiles = (await Promise.all(shown.slice(0, 12).map((m) => getPartProfile(m, { clientConfig }).catch(() => null)))).filter(Boolean);
  const excludeKeys = shown;
  // A named manufacturer ("only from Texas Instruments") wins over "different manufacturer".
  const excludeManufacturers =
    r.differentManufacturer && !r.manufacturer ? [...new Set(shownProfiles.map((p) => p.manufacturer).filter(Boolean))] : [];
  let original = null;
  let pool = [];
  let specChecked = null;
  if (r.task === "replacement") {
    const target = r.replacementFor || intent.part;
    // The part to replace may have no datasheet in Milvus (not in the index): take its live catalogue record.
    let originalProfile = await getPartProfile(target, { clientConfig }).catch(() => null);
    if (!originalProfile || partKey(originalProfile.mpn) !== partKey(target)) {
      const live = await fetchRochesterCatalogProducts({ query: target, clientConfig }).catch(() => []);
      const exact = live.find((p) => partKey(p?.fields?.ProductCode?.value ?? p?.fields?.ProductCode) === partKey(target)) || live[0];
      if (exact) originalProfile = profileFromCatalogProduct(exact);
    }
    const out = await replacementCandidates(target, { limit: 14, originalProfile, excludeKeys, excludeManufacturers }, { clientConfig });
    original = out.original;
    pool = out.candidates;
    if (!original) return null;
  } else {
    const specReqs = r.specRequirements || [];
    const descCheck = descriptionSpecCheck(specReqs);
    // Requirements the catalogue description settles (regulator output voltage / current)
    // are not re-checked in the datasheet; the rest (input voltage, temperature …) are.
    const dsReqs = descCheck ? specReqs.filter((x) => !x._descField) : specReqs;
    pool = await requirementCandidates({
      avoidTerms: avoidTermsFor(r, userQuery),
      groups: r.technologyGroups,
      // The resolver sometimes repeats the group name as device type: add the group's own description phrase.
      deviceTerms: [...new Set([...(r.deviceType ? [r.deviceType] : []), ...deviceGroupPhrases(r.technologyGroups)])],
      mustTerms: r.mustTerms,
      packageHint: r.packageHint,
      manufacturer: r.manufacturer,
      preferInStock: true,
      excludeKeys,
      excludeManufacturers,
      descriptionCheck: descCheck || undefined,
      // Numeric requirements are checked in the datasheets: start from a wider pool.
      limit: specReqs.length ? 60 : 24,
      // 410k parts, only ~45k with a datasheet in Milvus: without this the 60-part pool
      // was mostly unverifiable parts (600V gate drivers: 10 verified → 1). With a
      // description check, parts without a datasheet stay (flagged "not verified").
      requireDocs: Boolean(dsReqs.length) && !descCheck,
    }, { clientConfig });
    if (descCheck) {
      // Description-confirmed first; "unknown" (adjustable / not stated) only to fill up.
      const confirmed = pool.filter((p) => p._desc === "confirmed");
      // 3+ description-confirmed parts are a full answer; "unknown" ones (3 V flash with no
      // voltage in its description, listed for a 5 V request) only fill a short list.
      pool = confirmed.length >= 3 ? confirmed : [...confirmed, ...pool.filter((p) => p._desc !== "confirmed")];
      for (const p of pool) {
        const d = descCheck.describe(p);
        p._spec = d ? [{ requirement: null, found: `${d} (catalogue description)`, evidence: p.description, page: null }] : [];
      }
    }
    if (dsReqs.length && pool.length) {
      const before = pool.length;
      if (descCheck) {
        // Datasheet-verify the remaining requirements where a datasheet exists; parts
        // without one stay, marked as not verified (never presented as passing).
        const withDocs = pool.filter((p) => p.documentIds?.length);
        const verified = await verifySpecRequirements(withDocs, dsReqs).catch(() => []);
        const verifiedKeys = new Set(verified.map((p) => partKey(p.mpn)));
        const failed = new Set(withDocs.filter((p) => !verifiedKeys.has(partKey(p.mpn))).map((p) => partKey(p.mpn)));
        const noDocs = pool.filter((p) => !p.documentIds?.length);
        pool = [
          ...verified.map((v) => ({ ...v, _spec: [...(v._spec || []), ...(pool.find((p) => partKey(p.mpn) === partKey(v.mpn))?._spec || [])] })),
          ...noDocs
            .filter((p) => !failed.has(partKey(p.mpn)))
            .map((p) => ({ ...p, _spec: [...(p._spec || []), { requirement: null, found: `${specRequirementText(dsReqs)}: not verified (no datasheet in index)`, evidence: "", page: null }] })),
        ];
      } else {
        pool = await verifySpecRequirements(pool, dsReqs).catch((err) => {
          console.warn("[Rochester part finder] spec check failed:", err?.message || err);
          return [];
        });
      }
      specChecked = { before, after: pool.length };
    }
    // Nothing verifiable: e.g. "industrial-temperature MCUs, only ST" — 42 ST MCUs in stock,
    // none with a datasheet in the index, so "none found" was false. List the catalogue
    // matches with the requirement marked as not verified instead.
    if (!pool.length && dsReqs.length && !descCheck) {
      const unverified = await requirementCandidates({
        groups: r.technologyGroups,
        deviceTerms: [...new Set([...(r.deviceType ? [r.deviceType] : []), ...deviceGroupPhrases(r.technologyGroups)])],
        mustTerms: r.mustTerms,
        packageHint: r.packageHint,
        manufacturer: r.manufacturer,
        preferInStock: true,
        excludeKeys,
        excludeManufacturers,
        limit: 16,
        requireDocs: false,
      }, { clientConfig }).catch(() => []);
      pool = unverified.map((p) => ({
        ...p,
        _spec: [{ requirement: null, found: `${specRequirementText(dsReqs)}: not verified (no datasheet in index)`, evidence: "", page: null }],
      }));
      if (pool.length) specChecked = { ...(specChecked || {}), unverifiedFallback: pool.length };
    }
  }
  if (!pool.length) {
    return {
      mode: r.task,
      rows: [],
      candidates: [],
      original,
      requirements: r,
      addendum: noMatchAddendum(r, original),
    };
  }
  const ids = [...(original ? [original.productId] : []), ...pool.slice(0, 16).map((p) => p.productId)];
  const { rows } = await fetchRochesterCatalogRowsByIds({ productIds: ids, clientConfig });
  const catalogRows = rows.filter((x) => x.sourceType === "catalog");
  const byKey = new Map(catalogRows.map((x) => [partKey(liveFacts(x).mpn), x]));
  const origRow = original ? byKey.get(partKey(original.mpn)) : null;
  let candidates = pool
    .map((p) => {
      const row = byKey.get(partKey(p.mpn));
      return row ? { profile: p, row, live: liveFacts(row) } : null;
    })
    .filter(Boolean);
  const inStock = candidates.filter((c) => (c.live.stock || 0) > 0);
  let stockNote = "";
  const minQty = Number(r.quantity) > 1 ? Number(r.quantity) : 0;
  const enough = minQty ? inStock.filter((c) => (c.live.stock || 0) >= minQty) : [];
  if (r.inStockRequired && minQty) {
    // "at least 1,000 units in stock": parts below the quantity are not matches.
    if (enough.length) candidates = enough;
    else if (inStock.length) {
      candidates = inStock;
      stockNote = `None of the matching parts has ${minQty.toLocaleString("en-US")} units in stock — say so, then list these with their actual stock.`;
    } else stockNote = "None of the matching parts has sellable stock right now — say so and list the closest matches with their availability.";
  } else if (r.inStockRequired) {
    if (inStock.length) candidates = inStock;
    else stockNote = "None of the matching parts has sellable stock right now — say so and list the closest matches with their availability.";
  } else {
    // In stock ranks up, but not over a clearly better match (16-channel muxes out of stock
    // were pushed below in-stock 3-to-8 decoders).
    const rank = (c) => (c.profile?._score || 0) + ((c.live.stock || 0) > 0 ? 2 : 0);
    candidates.sort((a, b) => rank(b) - rank(a));
  }
  // "Which options have the lowest dropout voltage?": read that value from each candidate's
  // datasheet and rank by it. Without this the writer quoted "typically ~250 mV" from memory.
  const rankAttr = rankAttributeForQuery(userQuery);
  let rankNote = "";
  if (rankAttr && candidates.length) {
    const values = await readAttributeFromDatasheets(candidates.map((c) => c.profile), rankAttr).catch(() => new Map());
    const keyOf = (c) => String(c.profile?.mpn || c.live.mpn || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    candidates = candidates
      .map((c) => {
        const v = values.get(keyOf(c));
        const entry = { requirement: null, found: v ? `${rankAttr.label}: ${v.text}${v.page ? ` (p. ${v.page})` : ""}` : `${rankAttr.label}: not stated in indexed datasheet`, evidence: v?.line || "", page: null };
        return { ...c, _rank: v ? v.value : null, profile: { ...c.profile, _spec: [...(c.profile?._spec || []), entry] } };
      })
      .sort((a, b) => (a._rank == null) - (b._rank == null) || (a._rank ?? 0) - (b._rank ?? 0));
    const got = candidates.filter((c) => c._rank != null).length;
    rankNote = `RANKED BY ${rankAttr.label.toUpperCase()} — the lowest value stated in each part's own datasheet (${got} of ${candidates.length} parts state it; conditions such as load current differ between datasheets, so compare the cited lines). Use only these values; for parts marked 'not stated', say the value must be checked in the datasheet. Never quote a typical value from memory.`;
  }
  candidates = candidates.slice(0, 10);
  const keep = new Set(candidates.map((c) => c.row.url));
  if (origRow) keep.add(origRow.url);
  const keepMpns = new Set([...candidates.map((c) => partKey(c.live.mpn)), origRow ? partKey(liveFacts(origRow).mpn) : ""]);
  const evidence = rows.filter((x) => keep.has(x.url) || (x.sourceType === "datasheet" && keepMpns.has(partKey(x.listProductMpn))));
  console.info(
    "[Rochester part finder] " +
      JSON.stringify({
        task: r.task,
        source: partSourceMode(),
        groups: r.technologyGroups,
        device: r.deviceType,
        must: r.mustTerms,
        inStockRequired: r.inStockRequired,
        pool: pool.length,
        live: catalogRows.length,
        shown: candidates.length,
        original: original?.mpn || null,
        excluded: excludeKeys.length,
        spec: r.specRequirements?.length ? { req: specRequirementText(r.specRequirements), ...specChecked } : undefined,
        excludedManufacturers: excludeManufacturers,
        ms: Date.now() - t0,
      })
  );
  return {
    mode: r.task,
    rows: evidence,
    candidates,
    original: original ? { profile: original, live: origRow ? liveFacts(origRow) : null } : null,
    requirements: r,
    addendum: buildAddendum({ r, candidates, original, origRow, stockNote: [stockNote, rankNote].filter(Boolean).join(String.fromCharCode(10)), userQuery }),
    table: renderCandidateTable(r.task, candidates),
  };
}

function requestLine(r) {
  return [
    r.deviceType && `device type: ${r.deviceType}`,
    r.technologyGroups?.length && `catalogue groups: ${r.technologyGroups.join(", ")}`,
    r.mustTerms?.length && `required: ${r.mustTerms.join(", ")}`,
    r.specRequirements?.length && `datasheet-verified: ${specRequirementText(r.specRequirements)}`,
    r.packageHint && `package: ${r.packageHint}`,
    r.manufacturer && `manufacturer: ${r.manufacturer}`,
    r.inStockRequired && "in stock only",
    r.quantity && `quantity: ${r.quantity}`,
  ]
    .filter(Boolean)
    .join("; ");
}

function noMatchAddendum(r, original) {
  return [
    "PART FINDER (Rochester catalogue part index):",
    r.task === "replacement"
      ? `No catalogue part in the same technology group with a similar description was found for ${original?.mpn || r.replacementFor}.`
      : `No catalogue part matched: ${requestLine(r)}${r.specRequirements?.length ? " (numeric requirements were checked in each candidate's datasheet)" : ""}.`,
    "Say that plainly, suggest how to widen the search (other package, without a required word, other manufacturer), and do not list parts that are not in the evidence.",
  ].join("\n");
}

function matchText(c) {
  const m = c.profile._match || {};
  return (
    [m.sameFamily && "same family", m.sameCoreNumber && "same core part number (likely second source)", m.samePackageFamily && "same package family", m.samePinCount && "same pin count", m.sharedSpecs && `${m.sharedSpecs} shared spec value(s)`]
      .filter(Boolean)
      .join(", ") || "same catalogue group"
  );
}

const fmtStock = (n) => (n == null ? "not shown" : Number(n).toLocaleString("en-US"));

/**
 * The candidate table rendered by the server (stock / price exactly as the live
 * catalogue returned them). It replaces the writer's table, which sometimes
 * dropped the Stock column or re-ordered rows.
 */
export function renderCandidateTable(task, candidates = []) {
  const rows = (candidates || []).slice(0, 8);
  if (!rows.length) return "";
  const NL = String.fromCharCode(10);
  if (task === "replacement") {
    return [
      "| MPN | Manufacturer | Description | Package | Why it is close | Stock | Unit price |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...rows.map((c) => `| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | ${cell(matchText(c))} | ${fmtStock(c.live.stock)} | ${cell(c.live.unitPrice)} |`),
    ].join(NL);
  }
  return [
    ...(rows.some((c) => c.profile?._spec)
      ? [
          "| MPN | Manufacturer | Description | Package | Verified specs | Stock | Unit price |",
          "| --- | --- | --- | --- | --- | --- | --- |",
          ...rows.map((c) => `| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | ${cell(specCell(c))} | ${fmtStock(c.live.stock)} | ${cell(c.live.unitPrice)} |`),
        ]
      : [
          "| MPN | Manufacturer | Description | Package | Stock | Unit price |",
          "| --- | --- | --- | --- | --- | --- |",
          ...rows.map((c) => `| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | ${fmtStock(c.live.stock)} | ${cell(c.live.unitPrice)} |`),
        ]),
  ].join(NL);
}

/** "625 V (p. 3)" — the verified datasheet value(s) of a spec-checked candidate. */
function specCell(c) {
  return (c.profile?._spec || []).map((s) => `${s.found}${s.page ? ` (p. ${s.page})` : ""}`).join("; ") || "—";
}

/** Swap the first markdown table of an answer for the server table (insert after the first paragraph if none). */
export function replaceFirstMarkdownTable(text = "", table = "") {
  if (!table) return text;
  const NL = String.fromCharCode(10);
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const lines = String(text || "").split(NL);
  const start = lines.findIndex(isRow);
  if (start < 0) {
    const para = String(text).indexOf(NL + NL);
    return para > 0 ? `${text.slice(0, para)}${NL}${NL}${table}${text.slice(para)}` : `${text}${NL}${NL}${table}`;
  }
  let end = start;
  while (end + 1 < lines.length && isRow(lines[end + 1])) end++;
  return [...lines.slice(0, start), ...table.split(NL), ...lines.slice(end + 1)].join(NL);
}

function buildAddendum({ r, candidates, original, origRow, stockNote }) {
  const lines = [];
  const checked = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
  if (r.task === "replacement") {
    const o = origRow ? liveFacts(origRow) : null;
    lines.push(
      `PART FINDER — REPLACEMENT CANDIDATES (Rochester catalogue part index; live stock / price checked ${checked}).`,
      `ORIGINAL PART: ${original.mpn} — ${original.manufacturer} — ${o?.description || original.description} — package ${o?.package || original.package} — catalogue group ${original.group || "?"} — live stock ${o?.stock ?? "unknown"}${o?.unitPrice ? ` — unit price ${o.unitPrice}` : ""}.`,
      "Candidates are parts of the same catalogue technology group with the most similar catalogue description (same spec values / package family ranked first). They are NOT verified drop-in replacements: electrical limits, thresholds, pinout and package must be checked against both datasheets.",
      "",
      "| MPN | Manufacturer | Description | Package | Match | Live stock | Unit price |",
      "|---|---|---|---|---|---|---|"
    );
    for (const c of candidates) {
      const m = c.profile._match || {};
      const match = [m.sameFamily && "same family", m.sameCoreNumber && "same core part number (likely second source)", m.samePackageFamily && "same package family", m.samePinCount && "same pin count", m.sharedSpecs && `${m.sharedSpecs} shared spec value(s)`]
        .filter(Boolean)
        .join(", ");
      lines.push(`| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | ${cell(match || "same group")} | ${c.live.stock ?? "not shown"} | ${cell(c.live.unitPrice)} |`);
    }
    lines.push(
      "",
      "ANSWER RULES FOR THIS TURN (they override any general rule about omitting stock or price — availability is part of choosing a replacement):",
      `- Open with 1-2 sentences: what ${original.mpn} is (from its catalogue description) and that these are candidate alternatives from Rochester's catalogue.`,
      "- Then ## Candidate alternatives — ONE table with EXACTLY these 7 columns: MPN | Manufacturer | Description | Package | Why it is close | Stock | Unit price. The Stock column is required (live stock from the rows above; 0 = out of stock). Use only the rows above, in that order; up to 8 rows.",
      "- Then ## Before you switch — 2-4 bullets on what to verify in the datasheets (threshold / voltage, timing, pinout, package, temperature grade). Never call a candidate a drop-in replacement unless the table says same family AND same package family.",
      `- If ${original.mpn} itself is in stock, say so in one sentence (the user may not need a replacement).`,
      "- Stock and prices are live catalogue values; never invent other parts, specs or prices."
    );
  } else {
    lines.push(
      `PART FINDER — CATALOGUE MATCHES (Rochester catalogue part index; live stock / price checked ${checked}).`,
      `REQUEST: ${requestLine(r)}.`,
      "",
      "| MPN | Manufacturer | Description | Package | Datasheet evidence | Manufacturer lifecycle | Live stock | Unit price |",
      "|---|---|---|---|---|---|---|---|"
    );
    for (const c of candidates) {
      const ev = (c.profile?._spec || []).map((s) => `${s.found}${s.page ? ` p.${s.page}` : ""}: "${s.evidence}"`).join("; ");
      lines.push(`| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | ${String(ev || "—").replace(/\|/g, "/").slice(0, 160)} | ${cell(c.live.lifecycle || "not shown")} | ${c.live.stock ?? "not shown"} | ${cell(c.live.unitPrice)} |`);
    }
    if (stockNote) lines.push("", stockNote);
    lines.push(
      "",
      "ANSWER RULES FOR THIS TURN (they override any general rule about omitting stock or price):",
      "- Open with 1-2 sentences restating the request (device type and requirements from THIS message).",
      "- Then ONE table: MPN | Manufacturer | Description | Package | Stock | Unit price — only the rows above, in that order (up to 8). Bold nothing inside the table.",
      r.inStockRequired ? "- The user asked for available stock: every listed part must show its stock number; do not add out-of-stock parts." : "- Mention which parts are in stock.",
      "- After the table: ## Recommendation — name ONE first choice and say in one sentence why it fits THIS request best (the requirement it meets, stock, lifecycle); then one line each for 1-2 runner-ups and what makes them different (package, speed, manufacturer). Only facts from the rows above.",
      "- Mention the manufacturer lifecycle when the rows show it (e.g. \"obsolete at the manufacturer — Rochester stock / licensed supply\" vs \"active\"); never guess a lifecycle that is not shown.",
      "- Add 1-3 short selection notes only from the descriptions (driver count, high/low side, package). Never invent specs or prices.",
      "- If the request leaves an important constraint open (package, supply voltage, interface, quantity), ask for it in the closing question.",
      "- A requirement marked 'not verified' for a row is UNKNOWN for that part — say it must be checked in its datasheet; never present it as met.",
      "- Do not quote typical values (dropout, quiescent current, noise …) that are not in the evidence column above.",
      "- End with one next-step question (e.g. voltage / current / package to narrow the list, or quantity for pricing)."
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- follow-ups about the listed parts

const SHOWN_REF_RE =
  /\b(?:these|those|them|each\s+(?:of|one|part|option|recommendation|candidate|device)|(?:the\s+)?(?:top|first)\s+(?:two|three|four|five|\d)|which\s+(?:ones?|options?|candidates?|parts?|recommendations?|devices?|of)|any\s+of\s+(?:these|those|them)|the\s+(?:listed|recommended)\s+(?:parts?|options?|devices?))\b/i;
const NEW_SEARCH_CUE_RE =
  /\b(?:other|more|another|different|next[-\s]best|alternatives?|instead|remove|without|include|exclude|cheaper|lower[-\s]cost|replacement|substitute|equivalent|cross[-\s]?ref\w*|second[-\s]source|search|find\s+(?:me\s+)?(?:a|an|some)|show\s+(?:me\s+)?(?:more|other))\b/i;

/**
 * "Which of these are TVS diodes?", "Compare the top three", "Which options are
 * phototransistor output?", "For each recommendation, state the package and stock":
 * a question ABOUT the parts listed in the previous answer. Before, these turns went
 * to one-part datasheet RAG (only the first row) or to a new, empty search.
 */
export function isShownPartsFollowUp(userQuery = "", messages = []) {
  if (process.env.ROCHESTER_SHOWN_PARTS_FOLLOWUP === "0") return false;
  const q = String(userQuery || "");
  if (!SHOWN_REF_RE.test(q) || NEW_SEARCH_CUE_RE.test(q)) return false;
  return partsShownInLastAnswer(messages).length >= 2;
}

export async function runShownPartsFollowUp({ userQuery = "", messages = [], clientConfig }) {
  const shown = partsShownInLastAnswer(messages).slice(0, 10);
  if (shown.length < 2) return null;
  const t0 = Date.now();
  const profiles = (await Promise.all(shown.map((m) => getPartProfile(m, { clientConfig }).catch(() => null)))).filter(Boolean);
  const byKey = new Map();
  for (const p of profiles) if (!byKey.has(partKey(p.mpn))) byKey.set(partKey(p.mpn), p);
  const ordered = [...byKey.values()];
  if (ordered.length < 2) return null;
  const { rows } = await fetchRochesterCatalogRowsByIds({ productIds: ordered.map((p) => p.productId).filter(Boolean), clientConfig });
  const catalogRows = rows.filter((x) => x.sourceType === "catalog");
  const liveByKey = new Map(catalogRows.map((x) => [partKey(liveFacts(x).mpn), x]));
  let candidates = ordered
    .map((p) => {
      const row = liveByKey.get(partKey(p.mpn));
      return row ? { profile: p, row, live: liveFacts(row) } : null;
    })
    .filter(Boolean);
  if (candidates.length < 2) return null;
  // "Compare the top three"
  const topN = (() => {
    const m = String(userQuery).match(/\b(?:top|first)\s+(two|three|four|five|\d)\b/i);
    if (!m) return 0;
    return { two: 2, three: 3, four: 4, five: 5 }[m[1].toLowerCase()] || Number(m[1]) || 0;
  })();
  if (topN) candidates = candidates.slice(0, topN);
  const keepMpns = new Set(candidates.map((c) => partKey(c.live.mpn)));
  const keepUrls = new Set(candidates.map((c) => c.row.url));
  const evidence = rows.filter((x) => keepUrls.has(x.url) || (x.sourceType === "datasheet" && keepMpns.has(partKey(x.listProductMpn))));
  const NL = String.fromCharCode(10);
  const checked = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const addendum = [
    `FOLLOW-UP ABOUT THE PARTS ALREADY LISTED (Rochester catalogue; live stock / price checked ${checked}).`,
    "",
    "| MPN | Manufacturer | Description | Catalogue group / subcategory | Package | Pins | Manufacturer lifecycle | Datasheet text in index | Live stock | Unit price |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...candidates.map(
      (c) =>
        `| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description || c.profile.description)} | ${cell([c.profile.group, c.profile.subcategory].filter(Boolean).join(" / "))} | ${cell(c.live.package || c.profile.package)} | ${c.profile.pins || "—"} | ${cell(c.live.lifecycle || "not shown")} | ${c.profile.documentIds?.length ? "yes" : "no"} | ${fmtStock(c.live.stock)} | ${cell(c.live.unitPrice)} |`
    ),
    "",
    "ANSWER RULES FOR THIS TURN:",
    `- The user's question is about EVERY part in the table above (${candidates.length} parts). Answer it for each part — never ask the user which parts they mean, never answer for one part only.`,
    "- Classify / compare each part from its catalogue description, catalogue group and the datasheet evidence (e.g. TVS vs Zener vs rectifier, LDO vs switching regulator, phototransistor vs logic-output optocoupler, parallel vs serial flash, EEPROM vs flash vs NVRAM, digital isolator vs optocoupler, op amp vs current-sense amplifier). Use the device's own words; if the evidence does not settle a property, write \"not stated in the catalogue record\".",
    "- If NONE of the listed parts is of the asked kind, say so plainly in the first sentence (e.g. \"None of these is a digital isolator — all are optocouplers\").",
    "- Use a table when comparing several attributes (one row per part). Stock and prices: only the live values above.",
    "- A numeric spec (supply-voltage range, current, speed, temperature) may be given for a part ONLY if that value is written in its catalogue description above or in a datasheet excerpt in the evidence. Family naming conventions, \"typical Intel/Micron flash\" or memory are NOT evidence: write \"not stated in the catalogue record — check the datasheet\" instead (seen: 3 V TE28F800C3 / DE28F800F3 flash were called 4.5–5.5 V).",
    "- These parts were listed as candidates, not as verified matches: never write that they \"are designed for\" or \"meet\" the user's earlier requirement (e.g. 5 V operation) unless the evidence above states it for that part.",
    "- Never invent specs, part numbers or prices. Heat-sink or thermal advice: only from datasheet values in the evidence; otherwise say it depends on the power dissipation and must be checked in the datasheet.",
  ].join(NL);
  console.info(`[Rochester shown-parts follow-up] ${JSON.stringify({ shown: shown.length, used: candidates.length, topN, ms: Date.now() - t0 })}`);
  return {
    mode: "shown_parts",
    rows: evidence,
    candidates,
    original: null,
    requirements: { task: "shown_parts" },
    addendum,
    table: "",
  };
}
