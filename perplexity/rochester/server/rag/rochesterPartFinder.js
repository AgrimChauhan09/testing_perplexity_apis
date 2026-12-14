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
import { fetchRochesterCatalogProducts, fetchRochesterCatalogRowsByIds } from "../catalog/rochesterCatalog.js";
import { exactMpnKey, getMarketAvailability, mpnMatch, suffixDifference } from "../../../server/marketPricingProviders.js";
import { closeSpelling, familiesForManufacturerName, isIdentifierTerm, manufacturerNamedInText, partKey, pickLiveProduct, profileFromCatalogProduct, sameOrSuffixPart } from "../catalog/rochesterPartIndex.js";
export { isIdentifierTerm };
import {
  deviceGroupPhrases,
  getPartProfile,
  partSourceMode,
  partSourceReady,
  replacementCandidates,
  requirementCandidates,
  technologyGroupNames,
} from "./rochesterPartSource.js";
import { lookupSourcePartSpecs } from "./rochesterSourcePartSpecs.js";
import { extractPartCandidates } from "../shared/partNumbers.js";
import {
  datasheetFeature,
  rankAttributeForQuery,
  readAttributeFromDatasheets,
  specRequirementText,
  verifyDatasheetFeatures,
  verifySpecRequirements,
} from "./rochesterSpecVerify.js";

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
  // Hard catalogue groups the user named: "8-bit MCU" never lists 32-bit Cortex-M3 parts,
  // "EPROM" never lists flash, "SRAM" never lists flash / EEPROM.
  const q = String(userQuery || "");
  const isMcu = MCU_DEVICE_RE.test(`${q} ${r.deviceType || ""}`) || (r.technologyGroups || []).some((g) => /bit$|mcu/i.test(String(g)));
  const bits = q.match(/\b(8|16|32|64)[-\s]?bit\b/i);
  if (isMcu && bits) r.technologyGroups = bits[1] === "32" ? ["32-Bit", "32-Bit, FP"] : [`${bits[1]}-Bit`];
  else if (!isMcu && /\b(?:eprom|uv[-\s]?prom|otp\s+(?:eprom|prom|memory))\b/i.test(q) && !/\bflash\b/i.test(q)) r.technologyGroups = ["OTP/EPROMs/UVPROMs"];
  else if (!isMcu && /\bsram\b/i.test(q) && !/\bnon[-\s]?volatile|nvsram\b/i.test(q)) r.technologyGroups = ["SRAM"];
  // A group the user named is hard: a description match ("microcontroller") outside it
  // no longer qualifies (3.3 V 8-bit MCU request listed 32-bit LM3S parts).
  r.strictGroups = Boolean((isMcu && bits) || (r.technologyGroups || []).some((g) => g === "OTP/EPROMs/UVPROMs" || g === "SRAM"));
  r.specRequirements = normalizeSpecRequirements(r.specRequirements, [r.deviceType, ...(r.technologyGroups || [])].join(" | "));
  // "-5 V" rail: keep the sign the descriptions use
  if (/\bnegative\b|(?:^|[\s(])[-−]\s?\d+(?:\.\d+)?\s?V\b/i.test(q)) {
    r.specRequirements = r.specRequirements.map((x) => (x._descField === "vout" && Number(x.value) ? { ...x, value: -Math.abs(Number(x.value)) } : x));
  }
  return r;
}

// Words that never narrow a catalogue description: "Motorola 68000-family" → "68000",
// "80C186 compatible" → "80C186", "CMOS-compatible" → "CMOS".
const FILLER_WORD_RE =
  /\b(?:family|families|series|compatible|compatibility|architecture|based|type|style|devices?|components?|parts?|ics?|chips?|or\s+similar|similar|equivalent|legacy|preferably)\b/gi;
// Whole terms that describe a use, not the part ("logic device", "firmware storage", "ambient").
const GENERIC_TERM_RE =
  /^(?:power\s+)?(?:transistors?|devices?|components?|ics?|chips?|parts?|logic)$|^(?:ambient|isolation|isolate|firmware(?:\s+storage)?|storage|long[-\s]?term(?:\s+availability)?|availability|high[-\s]?availability|production|embedded|gateway|digital|signal|control|linux|industrial|automotive|precision|motor[-\s]?drive)$/i;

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
      // A device's SUPPLY voltage is a value it runs at (5 V ±10 %), not a minimum rating:
      // "at least 5 V" took the largest number in the datasheet ("120 V (p. 17)" for a flash).
      if (!regulator && /\b(?:supply|vcc|vdd|operating\s+voltage)\b/.test(p)) return { ...r, comparison: "about", ...(vetoKind ? { _descVeto: "vmin" } : {}) };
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
    // " -3.3V" is a negative rail (not 3.3 V); "1.2-3.3V" stays a range.
    let volts = [...d.matchAll(/(?:^|(?<=[\s,(/])|(?<=\d-))([-−]?)(\d+(?:\.\d+)?)\s?-?\s?V(?:olts?)?(?![a-z])/gi)].map((m) => Number(m[2]) * (m[1] ? -1 : 1));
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
      const rating = /\b(?:tvs|esd)\b/i.test(d) ? Math.abs(volts[0]) : Math.max(...volts.map(Math.abs));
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
        if (!volts.some((v) => Math.abs(v - wantV) <= Math.abs(wantV) * 0.015)) return false;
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
    const v = (d.match(/(?:^|(?<=[\s,(/])|(?<=\d-))([-−]?\d+(?:\.\d+)?\s?V)(?![a-z])/i) || [])[1];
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
/**
 * The resolver's device type carries a qualifier the user never said ("Serial EEPROMs"
 * for "5 V parallel EEPROM"): its group held no parallel parts and X28C512 (filed under
 * "OTP/EPROMs/UVPROMs") never reached the pool. Search the head noun the user did say.
 */
export function deviceHeadNoun(deviceType = "", userQuery = "") {
  const words = String(deviceType || "").trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return [];
  const head = words.at(-1).replace(/(?<=[a-z0-9])s$/i, "");
  const said = (w) => new RegExp(`(?<![A-Za-z0-9])${w.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`, "i").test(String(userQuery || ""));
  if (head.length < 3 || !said(head)) return [];
  return words.slice(0, -1).some((w) => !said(w)) ? [head] : [];
}

const REPLACEMENT_CUE_RE = /\b(?:replac\w*|alternat\w*|substitut\w*|equivalents?|cross[-\s]?ref\w*|second[-\s]?sources?|drop[-\s]?in|pin[-\s]?compatible|instead\s+of|swap)\b/i;

// "Rochester-manufactured", "Rochester Electronics–manufactured", "Manufacturer = Rochester
// Electronics", "made by Rochester", "licensed" / "replicated" parts.
const ROCHESTER_AS_MAKER_RE = new RegExp(
  [
    String.raw`rochester(?:\s+electronics)?(?:'s)?\s*[-–—\s]\s*(?:manufactured|built|made|branded)`,
    String.raw`manufacturer\s*(?:=|:|is|of|as)\s*["']?rochester`,
    String.raw`(?:manufactured|built|made|produced)\s+by\s+rochester`,
    String.raw`licensed|replicat`,
  ].join("|"),
  "i"
);

export function applyTurnOverrides(res = {}, userQuery = "") {
  const r = { ...res, specRequirements: [...(res.specRequirements || [])] };
  const q = String(userQuery || "");
  // "Recommend Rochester optocouplers …": Rochester is the distributor, not the maker — as a
  // manufacturer filter it emptied the pool ("no optocouplers match"). Rochester-built parts
  // are asked for explicitly ("Rochester-manufactured", "licensed").
  if (/^rochester(?:\s+electronics)?$/i.test(String(r.manufacturer || "").trim()) && !ROCHESTER_AS_MAKER_RE.test(q)) {
    r.manufacturer = "";
  }
  // "Find a Rochester Electronics-manufactured 80C186XL … Evaluate A80C186XL-20" came back
  // as a replacement FOR the family name: the by-specs search then said "Rochester does
  // not carry 80C186XL". Without replacement wording it is a search within that family.
  const replFor = String(r.replacementFor || "").trim();
  if (r.task === "replacement" && replFor && q.toLowerCase().includes(replFor.toLowerCase()) && !REPLACEMENT_CUE_RE.test(q)) {
    r.task = "find_parts";
    r.replacementFor = "";
    if (!(r.mustTerms || []).some((t) => partKey(t) === partKey(replFor))) r.mustTerms = [...(r.mustTerms || []), replFor];
  }
  // Package / organisation / access-time must-terms ("PLCC32", "PLCC", "64K x 8", "120 ns")
  // are checked by catalogueConstraints; as phrase must-terms they missed "64KX8, 120ns".
  if (Array.isArray(r.mustTerms)) {
    r.mustTerms = r.mustTerms.filter((t) => {
      const s = String(t || "").trim();
      return !(requestedPackage(s) && s.split(/\s+/).length <= 3) &&
        !/^\d+\s?[km]\s?[x×]\s?\d+$/i.test(s) && !/^\d{2,3}\s?ns$/i.test(s);
    });
  }
  // "4 KB OTP": the memory type belongs to the program-memory constraint (which keeps
  // parts whose description does not state it). As a must-term / datasheet feature it
  // dropped P87LPC764FD ("80C51, 8-Bit Microcontroller") from the pool.
  const memType = q.match(/\b\d+\s?(?:KB|kB|K\s?bytes?|kilobytes?)\s+(otp|eprom|flash|rom)\b/i)?.[1];
  if (memType) {
    const isMemTerm = (t) => new RegExp(`^${memType}(?:\\s+(?:memory|program\\s+memory))?$`, "i").test(String(t || "").trim());
    if (Array.isArray(r.mustTerms)) r.mustTerms = r.mustTerms.filter((t) => !isMemTerm(t));
    if (Array.isArray(r.datasheetFeatures)) {
      r.datasheetFeatures = r.datasheetFeatures.filter((f) => !isMemTerm(typeof f === "string" ? f : f?.feature));
    }
  }
  // "Give the current stock status" asks to SHOW stock; only an explicit in-stock /
  // availability requirement filters on it.
  if (r.inStockRequired && !/\bin[-\s]?stock\b|\bfrom\s+stock\b|\bstocked\b|\bon\s+hand\b|\bavailable\b|\bavailability\b|\bready\s+to\s+ship\b/i.test(q)) {
    r.inStockRequired = false;
  }
  // A package named as a "datasheet feature" ("DIP-6 package") is a catalogue package constraint.
  if (Array.isArray(r.datasheetFeatures)) {
    r.datasheetFeatures = r.datasheetFeatures.filter((f) => !requestedPackage(typeof f === "string" ? f : f?.feature || ""));
  }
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
  // The resolver sometimes leaves the manufacturer out ("replacement for STM806SM6F from
  // Texas Instruments" → "", different_manufacturer true → ADI / Renesas parts). One company
  // named with a cue in THIS message wins — unless the user wants a different / any maker.
  const named = /\b(?:different|other|another|any|alternative)\s+(?:manufacturers?|makers?|vendors?|brands?|suppliers?)\b|\bsecond[-\s]source\b/i.test(q)
    ? ""
    : manufacturerNamedInText(q);
  if (named) {
    const want = familiesForManufacturerName(named);
    const have = familiesForManufacturerName(r.manufacturer || "");
    if (!r.manufacturer || r.differentManufacturer || ![...have].some((f) => want.has(f))) {
      r.manufacturer = named;
      r.differentManufacturer = false;
    }
  } else if (!r.manufacturer && !r.differentManufacturer && ROCHESTER_AS_MAKER_RE.test(q) && !/licensed|replicat/i.test(q)) {
    // "Rochester Electronics–manufactured EEPROM": the resolver left the maker empty.
    r.manufacturer = "Rochester Electronics";
  }
  if (/\b(?:include|add|also|any|all)\s+(?:other\s+|the\s+other\s+|all\s+)?manufacturers?\b|\bany\s+manufacturer\b|\bother\s+manufacturers?\s+too\b/i.test(q)) {
    r.manufacturer = "";
    r.differentManufacturer = false;
    r.excludeShownParts = false;
  }
  return r;
}

/**
 * Qualitative requirements the catalogue description does not carry ("2-terminal"
 * temperature sensors: descriptions say "Analog Current Analog, Local/Remote TO52")
 * were silently dropped — the answer listed 3- and 8-pin sensors. Any such feature
 * is checked in each candidate's own datasheet chunks instead (verifyDatasheetFeatures):
 *   - resolver "datasheet_features" (any feature: open-drain, hermetic, AEC-Q100 …)
 *   - a terminal / pin / lead count typed in the query (backstop when the resolver misses it)
 *   - must-terms the catalogue descriptions do not contain (see runRochesterPartFinder)
 */
const COUNT_FEATURE_RE = /\b(\d|one|two|three|four|five|six|seven|eight)[-\s]?(terminals?|pins?|leads?)\b/gi;
export function featuresFor(terms = []) {
  const out = [];
  for (const t of terms) {
    const f = typeof t === "string" ? datasheetFeature(t) : datasheetFeature(t?.feature, t?.variants);
    if (f && !out.some((x) => x.text.source === f.text.source || x.key.toLowerCase() === f.key.toLowerCase())) out.push(f);
  }
  return out;
}
export function extractDatasheetFeatures(r = {}, userQuery = "") {
  const terms = Array.isArray(r.mustTerms) ? r.mustTerms : [];
  const counted = [...String(userQuery || "").matchAll(COUNT_FEATURE_RE)].map((m) => `${m[1]}-${m[2].toLowerCase().replace(/s$/, "")}`);
  const features = featuresFor([...(Array.isArray(r.datasheetFeatures) ? r.datasheetFeatures : []), ...counted]);
  if (!features.length) return { ...r, datasheetFeatures: [] };
  return {
    ...r,
    // A feature also listed as a must-term is checked once, in the datasheet (description counts there too).
    mustTerms: terms.filter((t) => !features.some((f) => f.text.test(String(t)))),
    datasheetFeatures: features,
  };
}

/**
 * Catalogue rows with several maker codes ("ANA;ONS" for ADM1032ARMZ-REEL) passed an
 * "only Analog Devices" filter although the live record's original manufacturer is
 * OnSemi. The live original manufacturer decides when it names a known family.
 */
export function liveManufacturerMatches(liveName = "", wanted = "") {
  const want = familiesForManufacturerName(wanted);
  // Rochester-built rows show the original maker live (NXP for P87LPC764FD); the pool
  // was already filtered on the catalogue code REI.
  if (!want.size || want.has("REI") || !String(liveName || "").trim()) return true;
  const got = familiesForManufacturerName(/^analog$/i.test(String(liveName).trim()) ? "Analog Devices" : liveName);
  return !got.size || [...got].some((f) => want.has(f));
}

/** Text for the datasheet-relevance ranking: the resolved request plus the user's own words. */
export function relevanceQueryFor(r = {}, userQuery = "") {
  return [
    r.deviceType,
    ...(r.datasheetFeatures || []).map((f) => f.key),
    ...(r.mustTerms || []),
    r.packageHint,
    String(userQuery || "").slice(0, 300),
  ]
    .filter(Boolean)
    .join(" ")
    .slice(0, 400);
}

export async function runRochesterPartFinder({ intent, userQuery = "", clientConfig, messages = [] }) {
  if (!partFinderApplies(intent)) return null;
  const r = extractDatasheetFeatures(normalizeFinderResolution(applyTurnOverrides(intent.resolution, userQuery), userQuery), userQuery);
  let features = r.datasheetFeatures || [];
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
    r.replacementTarget = target;
    // The part to replace may have no datasheet in Milvus (not in the index): take its live catalogue record.
    let originalProfile = await getPartProfile(target, { clientConfig }).catch(() => null);
    if (!originalProfile || partKey(originalProfile.mpn) !== partKey(target)) {
      const live = await fetchRochesterCatalogProducts({ query: target, clientConfig }).catch(() => []);
      const exact = pickLiveProduct(live, target);
      if (exact) originalProfile = profileFromCatalogProduct(exact);
    }
    // Military / screening suffixes ("DM54165J/883", "TL514M/883B", "UCS5801H883"): the
    // catalogue lists the same die under another suffix (DM54165J/B). Retry on the base part.
    const base = screeningBase(target);
    if ((!originalProfile || !closeSpelling(originalProfile.mpn, target)) && base && base !== target) {
      // Part index first (prefix match finds DM54165J/B), then the live catalogue search.
      const indexed = await getPartProfile(base, { clientConfig }).catch(() => null);
      if (indexed && sameOrSuffixPart(indexed.mpn, base)) {
        originalProfile = indexed;
        r.screeningBase = base;
      } else {
        const live = await fetchRochesterCatalogProducts({ query: base, clientConfig }).catch(() => []);
        const hit = pickLiveProduct(live, base);
        if (hit) {
          originalProfile = profileFromCatalogProduct(hit);
          r.screeningBase = base;
        }
      }
    }
    // Not in Rochester's catalogue at all (nor its base part): look the part up on the web,
    // then search Rochester by its published specifications.
    if (!originalProfile && !r._bySpecs) {
      const bySpecs = await crossReferenceBySpecs({ target, r, userQuery, clientConfig }).catch((err) => {
        console.warn("[Rochester part finder] spec cross-reference failed:", err?.message || err);
        return null;
      });
      if (bySpecs) return bySpecs;
    }
    const out = await replacementCandidates(target, { limit: 14, originalProfile, excludeKeys, excludeManufacturers, manufacturer: r.manufacturer }, { clientConfig });
    original = out.original;
    pool = out.candidates;
    if (!original) return null;
  } else {
    const specReqs = r.specRequirements || [];
    const descCheck = descriptionSpecCheck(specReqs);
    // Requirements the catalogue description settles (regulator output voltage / current)
    // are not re-checked in the datasheet; the rest (input voltage, temperature …) are.
    const dsReqs = descCheck ? specReqs.filter((x) => !x._descField) : specReqs;
    // The user's own words rank candidates by datasheet relevance (Milvus), not by stock.
    const relevanceQuery = relevanceQueryFor(r, userQuery);
    const poolFor = (mustTerms, feats) => requirementCandidates({
      relevanceQuery,
      strictGroups: r.strictGroups,
      avoidTerms: avoidTermsFor(r, userQuery),
      groups: r.technologyGroups,
      // The resolver sometimes repeats the group name as device type: add the group's own description phrase.
      deviceTerms: [...new Set([...(r.deviceType ? [r.deviceType] : []), ...deviceGroupPhrases(r.technologyGroups), ...deviceHeadNoun(r.deviceType, userQuery)])],
      mustTerms,
      packageHint: r.packageHint,
      manufacturer: r.manufacturer,
      preferInStock: true,
      excludeKeys,
      excludeManufacturers,
      descriptionCheck: descCheck || undefined,
      // Numeric requirements are checked in the datasheets: start from a wider pool.
      // Datasheet features ("2-terminal") drop most of the group: start much wider.
      // Package / access-time constraints filter afterwards: start wider so matches are in the pool.
      limit: feats.length ? 300 : specReqs.length || catalogueConstraints(userQuery, r).length ? 120 : 24,
      ...(feats.length ? { perFamily: 4 } : {}),
      // 410k parts, only ~45k with a datasheet in Milvus: without this the 60-part pool
      // was mostly unverifiable parts (600V gate drivers: 10 verified → 1). With a
      // description check, parts without a datasheet stay (flagged "not verified").
      requireDocs: Boolean(dsReqs.length) && !descCheck,
    }, { clientConfig });
    pool = await poolFor(r.mustTerms, features);
    // Must-terms no catalogue description contains ("2-terminal", "open-drain", "hermetic")
    // used to be relaxed into a ranking hint, i.e. ignored. They are datasheet features now:
    // wide pool on the family terms only, each candidate checked in its own datasheet.
    const relaxedSoft = (pool._relaxedSoft || []).filter((t) => !features.some((f) => f.text.test(String(t))));
    if (relaxedSoft.length) {
      features = [...features, ...featuresFor(relaxedSoft)];
      r.datasheetFeatures = features;
      r.mustTerms = (r.mustTerms || []).filter((t) => !relaxedSoft.includes(t));
      pool = await poolFor(r.mustTerms, features);
    }
    if (features.length && pool.length) {
      const before = pool.length;
      const unchecked = pool;
      pool = await verifyDatasheetFeatures(pool, features).catch((err) => {
        console.warn("[Rochester part finder] feature check failed:", err?.message || err);
        return [];
      });
      // Confirmed in stock first, then by match score (AD590 / AD592 are mostly out of stock).
      // Relevance score first (stock is already a small part of it), stock volume never.
      pool.sort((a, b) => (b._score || 0) - (a._score || 0) || (a._relevance?.rank ?? 1e9) - (b._relevance?.rank ?? 1e9));
      specChecked = { features: features.map((f) => f.key), before, after: pool.length };
      // Nothing confirmed: list the closest catalogue matches with the feature marked as
      // not confirmed (the writer must say so) instead of a bare "none found".
      if (!pool.length) {
        const note = `${features.map((f) => f.key).join(", ")}: not verified (not found in the indexed datasheet)`;
        pool = byCatalogueFit(unchecked, catalogueConstraints(userQuery, r)).slice(0, 16).map((p) => ({ ...p, _spec: [...(p._spec || []), { requirement: null, found: note, evidence: "", page: null }] }));
        specChecked.unconfirmedFallback = pool.length;
      }
    }
    if (descCheck) {
      // Description-confirmed first; "unknown" (adjustable / not stated) only to fill up.
      const confirmed = pool.filter((p) => p._desc === "confirmed");
      // 3+ description-confirmed parts are a full answer; "unknown" ones (3 V flash with no
      // voltage in its description, listed for a 5 V request) only fill a short list.
      const rest = pool.filter((p) => p._desc !== "confirmed");
      // …unless only description-silent parts meet the stated package / speed
      // (P87LPC764FD, SOIC20, for "4 KB OTP, 20-pin SO": the 8 KB OTP parts are DIP-40).
      const fit = catalogueFitScorer(catalogueConstraints(userQuery, r));
      const bestConfirmed = Math.max(-1, ...confirmed.map(fit));
      const betterFit = rest.filter((p) => fit(p) > bestConfirmed);
      pool = confirmed.length >= 3 ? [...betterFit, ...confirmed] : [...confirmed, ...rest];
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
      specChecked = { ...(specChecked || {}), before, after: pool.length };
    }
    // Nothing verifiable: e.g. "industrial-temperature MCUs, only ST" — 42 ST MCUs in stock,
    // none with a datasheet in the index, so "none found" was false. List the catalogue
    // matches with the requirement marked as not verified instead.
    if (!pool.length && dsReqs.length && !descCheck && !features.length) {
      const unverified = await requirementCandidates({
        relevanceQuery,
        strictGroups: r.strictGroups,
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
  // Package / access-time requirements are hard: kept when any candidate meets them,
  // otherwise relaxed and SAID so ("28-pin DIP, 55 ns EPROM" listed PLCC-32 flash at
  // 150 ns as the best fit without saying it breaks two requirements).
  let relaxed = [];
  if (r.task !== "replacement" && pool.length) {
    const constraints = catalogueConstraints(userQuery, r);
    const out = applyCatalogueConstraints(pool, constraints);
    // "Evaluate A80C186XL-20 and EN80C186XL-12 individually": a part the user named stays
    // in the table with the constraint it breaks, instead of silently disappearing.
    const named = new Set(extractPartCandidates(userQuery, { max: 8 }).map(partKey).filter(Boolean));
    const kept = new Set(out.pool.map((x) => partKey(x.mpn)));
    // Named parts outside the (capped) pool are read from the catalogue directly.
    const inPool = new Set(pool.map((x) => partKey(x.mpn)));
    const fetched = (
      await Promise.all(
        [...named]
          .filter((k) => !inPool.has(k))
          .slice(0, 4)
          .map((k) => getPartProfile(k, { clientConfig }).catch(() => null))
      )
    ).filter((x) => x && named.has(partKey(x.mpn)));
    const failedNamed = [...pool, ...fetched]
      .filter((x) => named.has(partKey(x.mpn)) && !kept.has(partKey(x.mpn)))
      .map((x) => {
        const failed = constraints.filter((c) => !c.test(x)).map((c) => c.label);
        return {
          ...x,
          _spec: [
            ...(x._spec || []),
            {
              requirement: null,
              found: failed.length ? `fails: ${failed.join(", ")} (catalogue record)` : "named part; meets the catalogue constraints",
              evidence: "",
              page: null,
            },
          ],
        };
      });
    pool = [...out.pool, ...failedNamed];
    relaxed = out.relaxed;
    r.catalogueConstraints = out.applied;
  }
  r.relaxedConstraints = relaxed;
  // A cross reference whose part Rochester lists (or lists under another screening suffix,
  // DM54165J/B for DM54165J/883) still shows that row when no alternative exists.
  if (!pool.length && !(r.task === "replacement" && original)) {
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
      return row ? { profile: p, row, live: liveFacts(row), origMpn: original?.mpn || "" } : null;
    })
    .filter(Boolean)
    .filter((c, i, all) => all.findIndex((x) => partKey(x.live.mpn) === partKey(c.live.mpn)) === i);
  if (r.manufacturer) candidates = candidates.filter((c) => liveManufacturerMatches(c.live.manufacturer, r.manufacturer));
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
    // _score already holds +2 for the stock snapshot; live stock only breaks near-ties.
    const rank = (c) => (c.profile?._score || 0) + ((c.live.stock || 0) > 0 ? 1 : 0);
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
  // Cross reference of a part Rochester itself lists: it is the first row ("Exact"), so the
  // answer never says "not in the catalogue" next to a table that shows it in stock.
  if (r.task === "replacement" && origRow) {
    // "Exact" only for the requested MPN (or its ordering suffix); a close spelling found by
    // the catalogue (P80C592FFA for P80C592FBA,512) is labelled as such, never as exact.
    const origLive = liveFacts(origRow);
    const isExact = sameOrSuffixPart(origLive.mpn, r.replacementTarget || original?.mpn);
    const screening = !isExact && r.screeningBase && sameOrSuffixPart(origLive.mpn, r.screeningBase) ? r.replacementTarget : "";
    candidates = [{ profile: original, row: origRow, live: origLive, exact: isExact, closest: !isExact, screening }, ...candidates.filter((c) => partKey(c.live.mpn) !== partKey(liveFacts(origRow).mpn))];
  }
  let sourcing = null;
  if (r.task === "replacement") {
    const origDesc = origRow ? liveFacts(origRow).description : original?.description || "";
    const origPkg = origRow ? liveFacts(origRow).package : original?.package || "";
    // A different density / organisation is never a replacement (AM29F800 8 Mbit for the
    // 4 Mbit AM29F400BB-55EK) — dropped when the original's density is known.
    const ob = descriptionBits(origDesc);
    if (ob.length) {
      const want = Math.max(...ob);
      candidates = candidates.filter((c, i) => {
        if (i === 0 && (c.exact || c.closest)) return true;
        const cb = descriptionBits(c.live.description);
        return !cb.length || cb.includes(want);
      });
    }
    for (const c of candidates) {
      c.origMpn = c.origMpn || original?.mpn || "";
      c.requestedMpn = r.replacementTarget || original?.mpn || "";
      c.origPackage = origPkg;
    }
    // Cross reference (not the market-pricing tool, whose widget shows the same table):
    // live exact-MPN sourcing for the REQUESTED part in the answer itself.
    if (!/separate table/i.test(userQuery)) sourcing = await crossReferenceSourcing(r.replacementTarget || original?.mpn, origRow).catch(() => null);
  }
  // The catalogue lookup found only a near spelling / nothing usable (AT28C256-15PU: not
  // listed, no exact or equivalent row): cross-reference by the part's published specs.
  if (r.task === "replacement" && !r._triedSpecs) {
    const credible = candidates.some((c) => c.exact || ["Drop-in", "Functional equivalent"].includes(crossRefClass(c).cls));
    if (!credible) {
      r._triedSpecs = true;
      const bySpecs = await crossReferenceBySpecs({ target: r.replacementTarget, r, userQuery, clientConfig }).catch(() => null);
      if (bySpecs?.candidates?.length) return bySpecs;
    }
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
    table: r.task === "replacement" ? renderCrossReference(r, candidates, sourcing) : renderCandidateTable(r.task, candidates, r),
  };
}

function requestLine(r) {
  return [
    r.deviceType && `device type: ${r.deviceType}`,
    r.technologyGroups?.length && `catalogue groups: ${r.technologyGroups.join(", ")}`,
    r.mustTerms?.length && `required: ${r.mustTerms.join(", ")}`,
    r.datasheetFeatures?.length && `datasheet-confirmed feature: ${r.datasheetFeatures.map((f) => f.key).join(", ")}`,
    r.specRequirements?.length && `datasheet-verified: ${specRequirementText(r.specRequirements)}`,
    r.packageHint && `package: ${r.packageHint}`,
    r.manufacturer && `manufacturer: ${r.manufacturer}`,
    r.inStockRequired && "in stock only",
    r.quantity && `quantity: ${r.quantity}`,
  ]
    .filter(Boolean)
    .join("; ");
}

/**
 * "Only Analog Devices" / "onsemi parts": the rows are already filtered to that company
 * (acquired brands included); the writer must not add or recommend other makers' parts
 * from memory or from earlier turns.
 */
function manufacturerRule(r = {}) {
  const m = String(r.manufacturer || "").trim();
  if (!m) return [];
  return [
    `- MANUFACTURER: the user asked for ${m} parts ONLY. Every row above is ${m} (acquired brands of the same company count, e.g. Maxim / Linear for Analog Devices, Fairchild for onsemi). Never name, list or recommend a part of another manufacturer, and do not suggest other manufacturers unless the user asks.`,
  ];
}

function noMatchAddendum(r, original) {
  return [
    "PART FINDER (Rochester catalogue part index):",
    r.task === "replacement"
      ? `No catalogue part in the same technology group with a similar description was found for ${original?.mpn || r.replacementFor}.`
      : `No catalogue part matched: ${requestLine(r)}${r.specRequirements?.length ? " (numeric requirements were checked in each candidate's datasheet)" : ""}.`,
    r.manufacturer
      ? `Say plainly that no ${r.manufacturer} part matched; you may ask whether other manufacturers are acceptable, but do not name or list any other manufacturer's part, and do not list parts that are not in the evidence.`
      : "Say that plainly, suggest how to widen the search (other package, without a required word, other manufacturer), and do not list parts that are not in the evidence.",
  ].join("\n");
}

// ---------------------------------------------------------------- hard catalogue constraints

const PACKAGE_FAMILIES = [
  ["DIP", /\b(?:\d+[-\s]?pin\s+)?(?:p|c|cer|s|sk|plastic\s+)?dip\b|\bdil\b|\bcerdip\b/i, /\b(?:[pcs]?dip|cerdip|dil)\d*\b|\bdip[-\s]?\d+|\d+[-\s]?dip\b|\bdip\b/i],
  ["PLCC", /\bplcc\d*\b|\bj[-\s]?lead\b/i, /\bplcc|\blcc\b.*j[-\s]?lead|j[-\s]?lead|\bldcc/i],
  ["LCC", /\b(?:c|ce)?lcc\d*\b(?!.*j[-\s]?lead)/i, /\b(?:c)?lcc\d*\b|\bclcc/i],
  ["SOIC", /\bsoic\d*\b|\bso[-\s]?\d+\b|\b\d+[-\s]?(?:pin|lead)s?\s+so\b/i, /\bsoic|\bsop\d|\bso\d+\b|\bso-\d/i],
  ["TSSOP", /\btssop\d*\b/i, /\btssop/i],
  ["SSOP", /\b(?<!t)ssop\d*\b/i, /(?<!t)ssop/i],
  ["QFP", /\b(?:l|t|m)?qfp\d*\b/i, /\b[ltm]?qfp/i],
  ["QFN", /\b[vwu]?qfn\d*\b|\bdfn\d*\b/i, /qfn|dfn|\bson\b/i],
  ["BGA", /\b(?:f|p|l|v)?bga\b/i, /bga/i],
  ["TO-92", /\bto[-\s]?92\b/i, /to[-\s]?92|to-226/i],
  ["SOT-23", /\bsot[-\s]?23\b/i, /sot[-\s]?23|sc-74/i],
  ["SOT-223", /\bsot[-\s]?223\b/i, /sot[-\s]?223|to[-\s]?261/i],
  ["SOT-89", /\bsot[-\s]?89\b/i, /sot[-\s]?89|to[-\s]?243/i],
  ["TO-220", /\bto[-\s]?220\b/i, /to[-\s]?220/i],
  ["D2PAK", /\bd2[-\s]?pak\b|\bto[-\s]?263\b/i, /d2[-\s]?pak|to[-\s]?263/i],
  ["DPAK", /\bdpak\b|\bto[-\s]?252\b/i, /\bdpak|to[-\s]?252/i],
];

/**
 * How well a part meets the stated catalogue constraints (package, organisation, speed):
 * 1 per constraint met, ½ where its record is silent, 0 where it contradicts.
 */
function catalogueFitScorer(constraints = []) {
  return (p) => constraints.reduce((n, c) => n + (c.test(p) ? 1 : c.unknown?.(p) ? 0.5 : 0), 0);
}

/** Stable order: parts meeting more stated catalogue constraints first. */
function byCatalogueFit(pool = [], constraints = []) {
  if (!constraints.length) return pool;
  const fit = catalogueFitScorer(constraints);
  return pool.map((p, i) => ({ p, i, n: fit(p) })).sort((a, b) => b.n - a.n || a.i - b.i).map(({ p }) => p);
}

/** Requested package { family, pins } from the message / resolver package ("44-PLCC", "28-pin DIP"). */
export function requestedPackage(text = "") {
  const t = String(text || "");
  const fam = PACKAGE_FAMILIES.find(([, req]) => req.test(t));
  if (!fam) return null;
  const pins = t.match(/\b(\d{1,3})[-\s]?(?:pin|lead|ld)s?\b/i) || t.match(new RegExp(`\\b(\\d{1,3})[-\\s]?(?:${fam[0].replace("-", "[-\\s]?")}|p?${fam[0].toLowerCase()})\\b`, "i")) || t.match(new RegExp(`\\b${fam[0].replace("-", "[-\\s]?")}[-\\s]?(\\d{1,3})\\b`, "i"));
  return { family: fam[0], test: fam[2], pins: pins ? Number(pins[1]) : null };
}

/** [{ label, test(profile) }] the user stated: package family + pin count, max access time (ns). */
export function catalogueConstraints(userQuery = "", r = {}) {
  const out = [];
  const pkg = requestedPackage(`${userQuery} ${r.packageHint || ""}`);
  if (pkg) {
    out.push({
      label: `package ${pkg.pins ? `${pkg.pins}-pin ` : ""}${pkg.family}`,
      test: (p) => {
        const text = `${p.package || ""} ${p.description || ""}`;
        if (!pkg.test.test(text)) return false;
        if (!pkg.pins) return true;
        const n = Number(p.pins) || Number((String(p.package || "").match(/(\d{1,3})(?!.*\d)/) || [])[1]);
        return n === pkg.pins;
      },
      unknown: (p) => !String(p.package || "").trim() && !pkg.test.test(String(p.description || "")),
    });
  }
  // "8-bit MCU": a description that states another width ("Cortex-M0 32Bit" filed under
  // 8-Bit in the catalogue) is out; one that states none stays.
  const bits = String(userQuery || "").match(/\b(8|16|32|64)[-\s]?bit\b/i);
  if (bits && r.strictGroups) {
    out.push({
      label: `${bits[1]}-bit`,
      test: (p) => {
        const d = String(p.description || "").match(/\b(4|8|16|32|64)[-\s]?bit\b/i);
        return !d || d[1] === bits[1];
      },
    });
  }
  const q = String(userQuery || "");
  // "an 80C51-compatible core, 4 KB OTP" names no MCU word; the resolver's device type does.
  const isMcuQuery = MCU_DEVICE_RE.test(q) || MCU_DEVICE_RE.test(String(r.deviceType || ""));
  const unitMult = (u) => (/^g/i.test(u) ? 2 ** 30 : /^m/i.test(u) ? 2 ** 20 : 2 ** 10);
  if (!isMcuQuery) {
    // Memory organisation / density ("32K x 8 UV EPROM" listed 8K x 8 parts; "1 Mbit flash"
    // listed 8 / 4 / 2 Mbit parts and the answer called them 1 Mbit). Plain "1 Mbit" is that
    // size; only "at least 1 Mbit" accepts bigger.
    const org = q.match(/\b(\d+)\s?(k|m)\s?[x×]\s?(\d+)\b/i);
    const cap = org ? null : q.match(/\b(\d+(?:\.\d+)?)\s?-?\s?(k|m|g)\s?-?\s?bits?\b/i);
    if (org || cap) {
      const total = org ? Number(org[1]) * unitMult(org[2]) * Number(org[3]) : Number(cap[1]) * unitMult(cap[2]);
      const width = org ? Number(org[3]) : null;
      // "at least" must qualify the size itself ("… 1 Mbit …, with at least 70 ns" is about speed).
      const hit = org || cap;
      const before = q.slice(Math.max(0, hit.index - 16), hit.index);
      const after = q.slice(hit.index + hit[0].length, hit.index + hit[0].length + 16);
      const atLeast = /(?:at\s+least|minimum|min\.?|≥)\s*$/i.test(before) || /^\s*(?:or\s+(?:more|larger|bigger)|minimum|min\b)/i.test(after);
      out.push({
        label: org ? `organisation ${org[1]}${org[2].toUpperCase()} x ${org[3]}` : `density ${atLeast ? "≥ " : ""}${cap[1]} ${cap[2].toUpperCase()}bit`,
        test: (p) => {
          const d = String(p.description || "");
          const bitsList = descriptionBits(d);
          if (!bitsList.length) return false;
          const stated = d.match(/\b\d+\s?[km]\s?x\s?(\d+)\b/i);
          if (width && stated && Number(stated[1]) !== width) return false;
          return atLeast ? Math.max(...bitsList) >= total : bitsList.includes(total);
        },
        unknown: (p) => !descriptionBits(String(p.description || "")).length,
      });
    }
  } else {
    // MCU program memory ("64KB OTP" listed ROM-less 80C32; "at least 16KB flash" listed 8 kB).
    const mem = q.match(/\b(\d+)\s?(?:KB|kB|K\s?bytes?|kilobytes?)\b(?:\s+(otp|eprom|flash|rom|program))?/i);
    if (mem) {
      const kb = Number(mem[1]);
      const wantOtp = /\b(?:otp|eprom|uv[-\s]?prom)\b/i.test(q);
      out.push({
        label: `program memory ≥ ${kb} KB${wantOtp ? " OTP/EPROM" : ""}`,
        test: (p) => {
          const d = String(p.description || "");
          if (/\brom\s?-?less\b/i.test(d)) return false;
          if (wantOtp && !/\b(?:otp|eprom|uv)\b/i.test(d)) return false;
          const sizes = [...d.matchAll(/\b(\d+)\s?(?:kB|KB|K\s?bytes?)\b/g)].map((m) => Number(m[1]));
          return sizes.length ? Math.max(...sizes) >= kb : false;
        },
        // "P87LPC764 - 80C51, 8-Bit Microcontroller": no size, no memory type stated.
        unknown: (p) => {
          const d = String(p.description || "");
          return !/\brom\s?-?less\b/i.test(d) && !/\b\d+\s?(?:kB|KB|K\s?bytes?)\b/.test(d) &&
            !(wantOtp && /\b(?:flash|rom|ram)\b/i.test(d) && !/\b(?:otp|eprom|uv)\b/i.test(d));
        },
      });
    }
  }
  // MCU / CPU clock: the orderable speed grade is the MPN suffix (EN80C186XL-12 = 12 MHz).
  const mhz = isMcuQuery ? q.match(/\b(\d{1,3})\s?MHz\b/i) : null;
  if (mhz) {
    const want = Number(mhz[1]);
    const grade = (p) => Number((String(p.mpn || "").match(/-(\d{1,3})[A-Z]{0,3}(?:\/[A-Z0-9]+)?$/i) || [])[1]) || 0;
    out.push({
      label: `clock ≥ ${want} MHz (MPN speed grade)`,
      test: (p) => grade(p) >= want,
      unknown: (p) => !grade(p),
    });
  }
  const ns = q.match(/\b(\d{2,3})\s?ns\b/i);
  if (ns) {
    const max = Number(ns[1]);
    out.push({
      label: `access time ≤ ${max} ns`,
      test: (p) => {
        // Catalogue description ("Parallel 70ns", "128K X 8, 90ns") or the MPN speed grade (AM27C256-55PC).
        const d = String(p.description || "").match(/\b(\d{2,3})\s?ns\b/i);
        if (d) return Number(d[1]) <= max;
        const m = String(p.mpn || "").match(/-(\d{2,3})(?=[A-Z/]|$)/i);
        return m ? Number(m[1]) <= max : false;
      },
      unknown: (p) => !/\b\d{2,3}\s?ns\b/i.test(String(p.description || "")) && !/-(\d{2,3})(?=[A-Z/]|$)/i.test(String(p.mpn || "")),
    });
  }
  // Device identity first (organisation, width, memory, speed), package LAST: as the first
  // filter "28-pin DIP" kept a lone 28-DIP NVRAM and dropped every parallel EEPROM.
  return [...out.filter((c) => !c.label.startsWith("package ")), ...out.filter((c) => c.label.startsWith("package "))];
}

/**
 * Parts meeting every constraint win. Next come parts that meet the constraints their
 * catalogue record states and are silent on the rest (marked not verified): applied one
 * by one, "4 KB OTP, 20-pin SO" dropped P87LPC764FD (description "80C51, 8-Bit
 * Microcontroller", SOIC20) on the memory size it does not state, then relaxed the
 * package and listed DIP-40 parts. Otherwise each constraint is applied while it leaves
 * candidates; the ones that would empty the list are relaxed.
 */
export function applyCatalogueConstraints(pool = [], constraints = []) {
  const labels = constraints.map((c) => c.label);
  if (constraints.length > 1) {
    const all = pool.filter((p) => constraints.every((c) => c.test(p)));
    if (all.length) return { pool: all, relaxed: [], applied: labels };
    const met = (p) => constraints.filter((c) => c.test(p)).length;
    const open = pool.filter((p) => met(p) && constraints.every((c) => c.test(p) || c.unknown?.(p)));
    if (open.length) {
      const ranked = open
        .map((p, i) => ({ p, i, n: met(p) }))
        .sort((a, b) => b.n - a.n || a.i - b.i)
        .map(({ p }) => ({
          ...p,
          _spec: [
            ...(p._spec || []),
            ...constraints
              .filter((c) => !c.test(p))
              .map((c) => ({ requirement: null, found: `${c.label}: not stated in the catalogue record (not verified)`, evidence: "", page: null })),
          ],
        }));
      return { pool: ranked, relaxed: [], applied: labels };
    }
  }
  let cur = pool;
  const relaxed = [];
  const applied = [];
  for (const c of constraints) {
    const next = cur.filter((p) => c.test(p));
    if (next.length) {
      cur = next;
      applied.push(c.label);
    } else relaxed.push(c.label);
  }
  return { pool: cur, relaxed, applied };
}

/**
 * Cross-reference badge: Drop-in candidate (same family + package family + pin count),
 * Functional equivalent (same family or same core number / second source), Similar.
 * "Exact" is only the requested part itself.
 */
/** "DM54165J/883" → "DM54165J", "TL514M/883B" → "TL514M", "UCS5801H883" → "UCS5801H"; else "". */
export function screeningBase(mpn = "") {
  const m = String(mpn || "").trim();
  const b = m.replace(/(?:\/(?:883[A-Z]?|B|C|QML|MIL|R)|[-\s]?MIL)$/i, "").replace(/(?<=[A-Z])883[A-Z]?$/i, "");
  return b !== m && b.length >= 5 ? b : "";
}

/** "AM29F400BB-70EK" → "AM29F400BB": the part before its speed-grade field. */
const beforeSpeed = (mpn = "") => partKey(String(mpn || "").replace(/-\d{2,3}[A-Z/#,]*\d*$/i, ""));

const speedGrade = (mpn = "") => {
  const m = String(mpn || "").match(/-(\d{2,3})(?=[A-Z/]|$)/i);
  return m ? Number(m[1]) : null;
};

export function matchClass(c) {
  const m = c.profile?._match || {};
  if (c.exact) return "Exact (requested part)";
  if (c.closest && c.screening) return `Same base part, different screening suffix (${c.live?.mpn} vs ${c.screening}) — verify qualification`;
  if (c.closest) return "Closest catalogue spelling — NOT the requested MPN";
  // AM27C512-55PI-G for AM27C512-55PI: the same part with an ordering / RoHS / packaging suffix.
  const a = partKey(c.live?.mpn || c.profile?.mpn);
  const o = partKey(c.origMpn);
  if (a && o && a !== o && (a.startsWith(o) || o.startsWith(a)) && Math.abs(a.length - o.length) <= 4 && Math.min(a.length, o.length) >= 6) {
    return "Same part — ordering / RoHS suffix variant";
  }
  // A slower speed grade of the same family is not a drop-in (AM27C256-70PI for a -55PC).
  const want = speedGrade(c.origMpn);
  const got = speedGrade(c.live?.mpn || c.profile?.mpn);
  const slower = want != null && got != null && got > want;
  // Same part before the speed field (AM29F400BB-70EK for -55EK) counts as the same family.
  const sameBase = beforeSpeed(c.origMpn) && beforeSpeed(c.origMpn) === beforeSpeed(c.live?.mpn || c.profile?.mpn);
  if ((m.sameFamily || m.sameCoreNumber || sameBase) && slower) return `Functional equivalent — slower speed grade (-${got} vs -${want})`;
  if ((m.sameFamily || m.sameCoreNumber) && m.samePackageFamily && m.samePinCount) return "Drop-in candidate (verify datasheet)";
  if (m.sameFamily || m.sameCoreNumber) return "Functional equivalent";
  return "Similar — not drop-in";
}

// ---------------------------------------------------------------- cross reference (4 classes)

const pkgFamilyOf = (pkg = "") => (PACKAGE_FAMILIES.find(([, , t]) => t.test(String(pkg || ""))) || [""])[0];
const pinsOf = (pkg = "") => Number((String(pkg || "").match(/(\d{1,3})(?=\D*$)/) || [])[1]) || null;

/**
 * Drop-in / Functional equivalent / Similar for one row, with the reason.
 *  Drop-in: the requested MPN, or the same part with an ordering / RoHS suffix.
 *  Functional equivalent: same base part with a different speed grade, package or
 *    screening suffix, or a second source (same core number).
 *  Similar: same category, different variant / density / interface (AM29F400BT for BB).
 */
export function crossRefClass(c = {}) {
  const want = c.requestedMpn || c.origMpn || "";
  const mpn = c.live?.mpn || c.profile?.mpn || "";
  // DROP-IN only for the identical MPN (case / spaces / separators ignored, "+" kept) or a
  // replacement Rochester itself confirms (c.confirmed — no such catalogue field yet).
  if (exactMpnKey(mpn) === exactMpnKey(want)) return { cls: "Drop-in", label: "Drop-in — exact MPN", confidence: "High", why: "Identical MPN listed by Rochester" };
  if (c.confirmed) return { cls: "Functional equivalent", label: "Functional equivalent — Rochester-confirmed replacement", confidence: "High", why: c.confirmed };
  // A suffix / version / screening variant (PEF24624EV2.1 for PEF24624E, DM54165J/B for
  // DM54165J/883) is NOT automatically a drop-in: it needs verification.
  if (c.screening || c.exact || (!c.closest && sameOrSuffixPart(mpn, want)) || mpnMatch(mpn, want)) {
    const d = suffixDifference(want, mpn);
    return { cls: "Similar", label: "Similar / suffix-variant match — verification required", confidence: "Medium", why: `${mpn} is a ${d.kind} variant of ${want}, not the identical MPN`, suffix: d.text };
  }
  const diffs = [];
  const ws = speedGrade(want);
  const gs = speedGrade(mpn);
  // Speed codes mean different things across makers (Microchip -20 = 200 ns): compare only
  // within the same device stem.
  const stemW = beforeSpeed(want);
  const stemM = beforeSpeed(mpn);
  let stemN = 0;
  while (stemN < Math.min(stemW.length, stemM.length) && stemW[stemN] === stemM[stemN]) stemN++;
  if (ws != null && gs != null && ws !== gs && stemN >= 6) diffs.push(gs > ws ? `slower speed grade (-${gs} vs -${ws})` : `faster speed grade (-${gs} vs -${ws})`);
  const pf = pkgFamilyOf(c.live?.package);
  const of = pkgFamilyOf(c.origPackage);
  const pp = pinsOf(c.live?.package);
  const op = pinsOf(c.origPackage);
  if ((pf && of && pf !== of) || (pp && op && pp !== op)) diffs.push(`different package (${c.live?.package || "?"} vs ${c.origPackage || "?"})`);
  const sameBase = beforeSpeed(want) && beforeSpeed(want) === beforeSpeed(mpn);
  // Without a confirmed replacement relationship these are Similar (spec: speed / package /
  // version differences are not verified compatibility).
  if (sameBase) return { cls: "Similar", label: "Similar — same base part", confidence: "Medium", why: `Same base part ${diffs.length ? `— ${diffs.join("; ")}` : "— different ordering code"}; compatibility not confirmed` };
  if (c.profile?._match?.sameCoreNumber) return { cls: "Similar", label: "Similar — possible second source", confidence: "Medium", why: `Same core number (possible second source)${diffs.length ? ` — ${diffs.join("; ")}` : ""}; compatibility not confirmed` };
  if (c.closest) return { cls: "Similar", label: "Similar — nearest spelling", confidence: "Low", why: `Nearest catalogue spelling (${mpn}) — a different MPN, not the requested part` };
  // AM29F400BT vs AM29F400BB: same stem, different variant letters (boot-sector / option code).
  const bw = beforeSpeed(want);
  const bm = beforeSpeed(mpn);
  let n = 0;
  while (n < Math.min(bw.length, bm.length) && bw[n] === bm[n]) n++;
  const variant =
    n >= 6 && bw.length - n <= 3 && bm.length - n <= 3
      ? `different variant of the same device (${bm.slice(n) || "—"} vs ${bw.slice(n) || "—"}; e.g. boot-sector or option code)`
      : c.profile?._match?.sameFamily
        ? "same family, different variant"
        : "same catalogue category";
  return { cls: "Similar", label: "Similar", confidence: "Low", why: `${variant}${diffs.length ? `; ${diffs.join("; ")}` : ""} — not a direct replacement` };
}

/** Catalogue snippet "Not shown" / empty → "Not published" (never an estimate). */
const publishedPrice = (v) => (!v || /not\s*shown|^\s*[—-]?\s*$/i.test(String(v)) ? "Not published" : v);

/**
 * Cross reference of a part Rochester does not list: web specifications (Perplexity Search
 * + extraction, rochesterSourcePartSpecs.js) → Rochester requirement search (all hard
 * constraints) → "Similar (by specs)" candidates. Null when the part cannot be identified.
 */
async function crossReferenceBySpecs({ target, r, userQuery = "", clientConfig }) {
  const specs = await lookupSourcePartSpecs(target, { groups: technologyGroupNames({ min: 5 }) });
  if (!specs) return null;
  const resolution = {
    task: "find_parts",
    deviceType: specs.deviceType,
    technologyGroups: specs.technologyGroups,
    mustTerms: [],
    specRequirements: [],
    datasheetFeatures: [],
    packageHint: "",
    manufacturer: "",
    inStockRequired: false,
    quantity: null,
    replacementFor: "",
    excludeShownParts: false,
    differentManufacturer: false,
    _bySpecs: true,
  };
  const inner = await runRochesterPartFinder({ intent: { intent: "parametric", resolution }, userQuery: specs.requirement, clientConfig, messages: [] }).catch(() => null);
  // Same KIND of device only: a PTC resettable fuse (MF-R050) searched in "Other/Misc Pwr
  // Mgmnt" returned voltage regulators. A candidate stays when it is in a specific (non-Misc)
  // group the specs named, or its description names the device ("PTC", "fuse", "EPROM").
  // Every word of the device type must be in the description (or the catalogue group), with
  // a few catalogue synonyms: "parallel EEPROM" no longer lets FRAM, SPI EEPROM or NVRAM in.
  const STOP_WORDS = /^(?:ic|ics|bit|device|devices|chip|part|parts|type|single|dual|high|low|standard|general|purpose|with|and|for|family)$/i;
  const SYNONYMS = {
    microcontroller: ["microcontroller", "mcu"],
    microprocessor: ["microprocessor", "mpu", "cpu"],
    regulator: ["regulator", "reg"],
    amplifier: ["amplifier", "amp"],
    operational: ["operational", "op amp"],
    optocoupler: ["optocoupler", "opto-coupler", "opto coupler", "photocoupler"],
    eeprom: ["eeprom", "e2prom"],
  };
  const deviceWords = String(specs.deviceType || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP_WORDS.test(w));
  const sameKind = (c) => {
    if (!deviceWords.length) return true;
    const text = `${c.live?.description || ""} ${c.profile?.description || ""} ${c.profile?.group || ""} ${c.profile?.subcategory || ""}`.toLowerCase();
    return deviceWords.every((w) => (SYNONYMS[w] || [w]).some((s) => new RegExp(`\\b${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(text)));
  };
  const candidates = (inner?.candidates || []).filter(sameKind).map((c) => ({ ...c, bySpecs: true }));
  console.info(
    `[Rochester part finder] by-specs ${target}: "${specs.requirement}" → ${inner?.candidates?.length ?? 0} found, ${candidates.length} same kind (${deviceWords.join("+")}): ${(inner?.candidates || []).slice(0, 6).map((c) => c.live.mpn).join(", ")}`
  );
  const sourcing = /separate table/i.test(userQuery) ? null : await crossReferenceSourcing(target, null).catch(() => null);
  const relaxed = inner?.requirements?.relaxedConstraints || [];
  const webRows = specs.sources.map((s) => ({ url: s.url, title: s.title, snippet: specs.summary, sourceType: "web" }));
  return {
    mode: "replacement",
    rows: [...(inner?.rows || []), ...webRows],
    candidates,
    original: null,
    requirements: { ...r, ...(inner?.requirements || {}), task: "replacement", replacementTarget: target, bySpecs: true },
    addendum: bySpecsAddendum(target, specs, candidates, relaxed),
    table: renderBySpecs(target, specs, candidates, relaxed, sourcing),
  };
}

function bySpecsAddendum(target, specs, candidates, relaxed) {
  const lines = [
    "CROSS REFERENCE BY SPECIFICATION (the requested part is NOT in Rochester's catalogue).",
    `REQUESTED PART: ${target} — ${specs.manufacturer || "manufacturer not stated"} — ${specs.summary}`,
    `Published specifications (web sources): ${specs.specs.map((s) => `${s.name} ${s.value}`).join("; ") || "not stated"}.`,
    `Rochester was searched for: ${specs.requirement}.${relaxed.length ? ` No Rochester part meets all of it; relaxed: ${relaxed.join(", ")}.` : ""}`,
    "",
    ...(candidates.length
      ? ["ROCHESTER PARTS SIMILAR BY SPECIFICATION (catalogue + live stock):", ...candidates.slice(0, 8).map((c) => `- ${c.live.mpn} — ${c.live.manufacturer} — ${c.live.description} — ${c.live.package} — stock ${c.live.stock ?? "not available"}`)]
      : ["No Rochester part matched these specifications."]),
    "",
    "ANSWER RULES FOR THIS TURN:",
    `- First sentence: ${target} — say \"Rochester does not carry ${target}\" (that exact wording)${candidates.length ? "; by its published specifications these Rochester parts are similar — NOT drop-in or verified equivalents" : "; no Rochester part matched its published specifications (No match)"}.`,
    "- Then ONE markdown table with the two columns Field | Value (requested part, status, summary). It is replaced by the server result — write no other table.",
    "- Then ## Verification warnings — 2-4 bullets: pinout, package, timing / electrical limits and qualification must be checked against the original part's datasheet before any substitution.",
    "- Use only the specifications above for the requested part; never add specs, prices or stock that are not in the server rows.",
  ];
  return lines.join(String.fromCharCode(10));
}

function renderBySpecs(target, specs, candidates, relaxed, sourcing) {
  const NL = String.fromCharCode(10);
  const src = specs.sources.map((s) => `[${cell(s.title || s.url).slice(0, 60)}](${s.url})`).join(", ");
  const out = [
    "| Field | Value |",
    "| --- | --- |",
    `| Requested part number | ${cell(target)} |`,
    `| Rochester match status | ${candidates.length ? "Not in Rochester's catalogue — Similar (by specs), not drop-in" : "No match"} |`,
    `| Requested part (web sources) | ${cell(specs.summary)} |`,
    `| Original manufacturer | ${cell(specs.manufacturer || "Not available")} |`,
    `| Rochester searched for | ${cell(specs.requirement)} |`,
    "",
    `### Requested part specifications (from ${src || "web sources"})`,
    "",
    "| Parameter | Value |",
    "| --- | --- |",
    ...(specs.specs.length ? specs.specs.map((s) => `| ${cell(s.name)} | ${cell(s.value)} |`) : ["| — | Not available |"]),
  ];
  if (sourcing?.rows?.length) {
    out.push(
      "",
      `### Live sourcing of ${cell(target)} — exact MPN only (checked ${String(sourcing.checkedAt).slice(0, 16).replace("T", " ")} UTC)`,
      "",
      "| Supplier | Exact MPN matched | Stock | Unit price | Price breaks | Lead time | Match status |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...sourcing.rows.map(
        (s) =>
          `| ${s.url ? `[${s.supplier}](${s.url})` : s.supplier} | ${cell(s.mpn || "No exact MPN match")} | ${cell(s.stockText || "—")} | ${cell(s.unitPrice || "—")} | ${cell(s.priceBreaks || "—")} | ${cell(s.leadTime || "—")} | ${cell(s.matchStatus)} |`
      )
    );
  }
  if (candidates.length) {
    out.push(
      "",
      "### Rochester parts similar by specification",
      "",
      "| MPN | Manufacturer | Description | Package | Match class | Spec match | Stock | Unit price |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ...candidates.slice(0, 8).map(
        (c) =>
          `| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | Similar (by specs) | ${relaxed.length ? `Partial — relaxed: ${cell(relaxed.join(", "))}` : "Matches the searched specs"} | ${fmtStock(c.live.stock)} | ${cell(publishedPrice(c.live.unitPrice))} |`
      )
    );
  }
  return out.join(NL);
}

/** Live exact-MPN sourcing rows for the requested part: Rochester (catalogue), Mouser, DigiKey. */
async function crossReferenceSourcing(requested = "", origRow = null) {
  if (!requested) return null;
  const market = await getMarketAvailability(requested, process.env);
  const o = origRow ? liveFacts(origRow) : null;
  const status = o ? mpnMatch(o.mpn, requested) : null;
  const NA = "Not available";
  const rochRow = o
    ? {
        supplier: "Rochester Electronics",
        mpn: o.mpn,
        stockText: o.stock == null ? NA : `${Number(o.stock).toLocaleString("en-US")} in stock`,
        unitPrice: publishedPrice(o.unitPrice),
        priceBreaks: publishedPrice(o.priceTiers),
        leadTime: (o.stock || 0) > 0 ? "In stock" : NA,
        url: o.url || "",
      }
    : null;
  // Main row = the EXACT requested MPN; a Rochester suffix variant goes to the variant section.
  const roch =
    rochRow && status === "exact"
      ? { ...rochRow, matchStatus: "Exact", variants: [] }
      : {
          supplier: "Rochester Electronics",
          matchStatus: "No exact MPN match",
          variants: rochRow && status ? [{ ...rochRow, matchStatus: "Variant — not exact requested MPN", difference: suffixDifference(requested, rochRow.mpn).text }] : [],
        };
  return { checkedAt: market.checkedAt || new Date().toISOString(), rows: [roch, ...(market.suppliers || [])] };
}

// Prices / breaks are never truncated (cell() cuts at 90 chars mid-number).
const full = (v, dflt = "Not available") => {
  const s = String(v ?? "").replace(/\|/g, "/").replace(/\s+/g, " ").trim();
  return s && s !== "—" ? s : dflt;
};
const link = (s) => (s.url ? `[Link](${s.url})` : "Not available");

/** Live sourcing (exact MPN only) + closest-variant pricing tables. */
export function renderSourcingTables(sourcing, requested = "") {
  if (!sourcing?.rows?.length) return [];
  const out = [
    "",
    `### Live sourcing — exact MPN only (checked ${String(sourcing.checkedAt).slice(0, 16).replace("T", " ")} UTC)`,
    "",
    "| Supplier | Exact MPN matched | Stock | Unit price | Price breaks | Lead time | Source link | Match status |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...sourcing.rows.map((s) =>
      s.matchStatus === "Exact"
        ? `| ${s.supplier} | ${full(s.mpn)} | ${full(s.stockText)} | ${full(s.unitPrice)} | ${full(s.priceBreaks)} | ${full(s.leadTime)} | ${link(s)} | Exact |`
        : `| ${s.supplier} | No exact MPN match | — | — | — | — | — | ${full(s.matchStatus, "No exact MPN match")} |`
    ),
  ];
  const variants = sourcing.rows.flatMap((s) => s.variants || []);
  if (variants.length) {
    out.push(
      "",
      `### Closest variant pricing — not exact requested MPN (${full(requested)})`,
      "",
      "| Supplier | Variant MPN | Stock | Unit price | Price breaks | Version / suffix difference | Source link | Match status |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ...variants.map(
        (v) => `| ${v.supplier} | ${full(v.mpn)} | ${full(v.stockText)} | ${full(v.unitPrice)} | ${full(v.priceBreaks)} | ${full(v.difference)} | ${link(v)} | Variant — not exact requested MPN |`
      )
    );
  }
  return out;
}

/**
 * Fixed cross-reference format (server-rendered; the writer adds only a one-line verdict and
 * the verification list): status, closest part, reason, suffix difference, device, sourcing,
 * variant pricing, alternatives.
 */
export function renderCrossReference(r = {}, candidates = [], sourcing = null) {
  const NL = String.fromCharCode(10);
  const requested = r.replacementTarget || candidates[0]?.requestedMpn || candidates[0]?.origMpn || "";
  const classes = candidates.map((c) => ({ c, ...crossRefClass(c) }));
  const rank = { "Drop-in": 0, "Functional equivalent": 1, Similar: 2 };
  const conf = { High: 0, Medium: 1, Low: 2 };
  const first = classes[0];
  const lead = first && (first.c.exact || first.c.closest) ? first : [...classes].sort((a, b) => rank[a.cls] - rank[b.cls] || conf[a.confidence] - conf[b.confidence])[0];
  const o = lead?.c?.live || {};
  const lifecycle = /^(?:\d+|max|min)/i.test(String(o.lifecycle || "")) || !o.lifecycle ? "Not available" : o.lifecycle;
  const out = [
    "| Field | Value |",
    "| --- | --- |",
    `| Requested part number | ${full(requested)} |`,
    `| Rochester match status | ${lead ? lead.label : "No match"} |`,
    `| Confidence | ${lead ? lead.confidence : "None"} |`,
    `| Closest Rochester part | ${lead ? full(o.mpn) : "Not available"} |`,
    `| Reason for classification | ${lead ? full(lead.why) : "No credible Rochester exact or equivalent part found"} |`,
    ...(lead?.suffix ? [`| Suffix / version difference | ${full(lead.suffix)} |`] : []),
    ...(lead
      ? [
          `| Device (catalogue description) | ${full(o.description)} |`,
          `| Manufacturer | ${full(o.manufacturer)} |`,
          `| Package | ${full(o.package)} |`,
          `| Lifecycle | ${full(lifecycle)} |`,
          `| Live Rochester stock | ${o.stock == null ? "Not available" : Number(o.stock).toLocaleString("en-US")} |`,
          `| Live Rochester unit price | ${full(publishedPrice(o.unitPrice))} |`,
        ]
      : []),
    ...renderSourcingTables(sourcing, requested),
  ];
  const alts = classes.filter((x) => x !== lead).slice(0, 6);
  if (alts.length) {
    out.push(
      "",
      "### Other Rochester candidates",
      "",
      "| MPN | Manufacturer | Package | Match class | Confidence | Reason | Stock | Unit price |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ...alts.map((x) => `| ${full(x.c.live.mpn)} | ${full(x.c.live.manufacturer)} | ${full(x.c.live.package)} | ${x.label} | ${x.confidence} | ${full(x.why)} | ${fmtStock(x.c.live.stock)} | ${full(publishedPrice(x.c.live.unitPrice))} |`)
    );
  }
  return out.join(NL);
}


function matchText(c) {
  if (c.exact) return "the part you asked for";
  if (c.closest) return `${c.live?.mpn} is the nearest spelling in the catalogue; the typed MPN is not listed`;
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
export function renderCandidateTable(task, candidates = [], r = {}) {
  const rows = (candidates || []).slice(0, 8);
  if (!rows.length) return "";
  const NL = String.fromCharCode(10);
  if (task === "replacement") {
    return [
      "| MPN | Manufacturer | Description | Package | Match class | Why it is close | Stock | Unit price |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ...rows.map((c) => `| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | ${matchClass(c)} | ${cell(matchText(c))} | ${fmtStock(c.live.stock)} | ${cell(c.live.unitPrice)} |`),
    ].join(NL);
  }
  // Requirement match per row: Full only when no requirement was relaxed and every
  // datasheet-checked requirement was verified for this part.
  const relaxed = r?.relaxedConstraints || [];
  const matchCell = (c) => {
    const unverified = (c.profile?._spec || []).filter((s) => /not verified/i.test(String(s.found || "")));
    const notes = [...relaxed.map((x) => `relaxed: ${x}`), ...(unverified.length ? ["not verified in datasheet: " + unverified.map((s) => String(s.found).split(":")[0]).join(", ")] : [])];
    return notes.length ? `Partial — ${notes.join("; ")}` : "Full match";
  };
  const withSpecs = rows.some((c) => c.profile?._spec);
  return [
    `| MPN | Manufacturer | Description | Package | ${withSpecs ? "Verified specs | " : ""}Requirement match | Stock | Unit price |`,
    `| --- | --- | --- | --- | ${withSpecs ? "--- | " : ""}--- | --- | --- |`,
    ...rows.map((c) => `| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | ${withSpecs ? `${cell(specCell(c))} | ` : ""}${cell(matchCell(c))} | ${fmtStock(c.live.stock)} | ${cell(c.live.unitPrice || "Not published")} |`),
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
      // Same labels as the server table (crossRefClass), so the verdict cannot contradict it.
      const k = crossRefClass(c);
      lines.push(`| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | ${k.label} (confidence ${k.confidence}) — ${cell(k.why)} | ${c.live.stock ?? "not shown"} | ${cell(publishedPrice(c.live.unitPrice))} |`);
    }
    lines.push(
      "",
      "ANSWER RULES FOR THIS TURN (they override any general rule about omitting stock or price — availability is part of choosing a replacement):",
      "- CROSS-REFERENCE FORMAT (the server inserts the full result: summary, live exact-MPN sourcing for Rochester / Mouser / DigiKey, and the classified alternatives).",
      `- First line: one sentence verdict for ${r.replacementTarget || original.mpn} that uses the server match status label verbatim (one of: "Drop-in — exact MPN", "Similar / suffix-variant match — verification required", "Similar — …", "No match"; "Functional equivalent" only when the label says Rochester-confirmed). Never call a suffix / version variant a drop-in. Use only the catalogue description for what the part is.`,
      "- Then ONE markdown table with the two columns Field | Value (requested part, match status, Rochester part, reason). It is replaced by the server result — write no other table, no sourcing table and no alternatives list.",
      "- Then ## Verification required — 3-5 bullets for the status shown: for a suffix / version variant: marking, package, firmware / version behaviour, ordering compatibility, RoHS and temperature grade; for other classes: pinout, timing / speed grade, package, electrical limits, qualification. Never upgrade a class.",
      "- Never quote a price, stock or distributor figure that is not in the server rows; a missing value is \"Not published\" / \"Not available\".",
      ...manufacturerRule(r),
      "- Stock and prices are live catalogue values; never invent other parts, specs or prices."
    );
  } else {
    lines.push(
      `PART FINDER — CATALOGUE MATCHES (Rochester catalogue part index; live stock / price checked ${checked}).`,
      `REQUEST: ${requestLine(r)}.`,
      ...(r.relaxedConstraints?.length
        ? [`NO PART MEETS ALL REQUIREMENTS: no candidate has ${r.relaxedConstraints.join(" and ")}. The rows below RELAX ${r.relaxedConstraints.join(" and ")} — say so in the first sentence, and in the recommendation name the relaxed requirement for the part you suggest; never call a row an exact fit or best fit without that caveat.`]
        : []),
      ...(r.catalogueConstraints?.length ? [`Hard requirements met by every row (catalogue description / package): ${r.catalogueConstraints.join(", ")}.`] : []),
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
      "- Then ONE table: MPN | Manufacturer | Description | Package | Requirement match | Stock | Unit price — only the rows above, in that order (up to 8); the server fills the Requirement match column (Full match / Partial — which requirement is relaxed or unverified). Bold nothing inside the table. Call a row the best fit only if it is a Full match; otherwise name the relaxed requirement.",
      ...manufacturerRule(r),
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
