/**
 * Advanced Energy — structured spec retrieval + numeric grounding (generic for
 * every AE product, not tied to one series).
 *
 * 1. Structured table retrieval: for each product the turn is about, load ALL
 *    chunks of that product's own datasheet / technical reference (crawler
 *    mapping sha256 = Milvus document_id) and pull the table rows / spec lines
 *    for the asked parameters. Semantic top-k alone often returned figure
 *    captions or the wrong table for one side of a comparison.
 * 2. Product isolation: rows are grouped per product, rows whose label names a
 *    different model (e.g. a stray "SLE06 …" table inside another datasheet)
 *    are dropped, and the writer is told never to move a row across products.
 * 3. Conflicts: the same parameter label with disjoint values in two documents
 *    of one product is flagged so the writer reports both instead of picking one.
 * 4. Numeric grounding guard: after synthesis every spec number in the answer
 *    must exist in the evidence the writer saw; comparison-table cells must
 *    exist in THAT product's evidence. Unsupported values are removed.
 *
 * Config: AE_GROUNDING (default on; "0" disables both the spec rows and the
 * guard), AE_GROUNDING_NOTE (default on: one line telling the user how many
 * values were removed), AE_SPEC_ROWS_TIMEOUT_MS (default 8000).
 */
import { aeDocumentsForModel } from "./aeConversation.js";

const RAG_MILVUS_URL = new URL("../../rochester-product-discovery/src/rag/milvus/searchMilvus.js", import.meta.url).href;
let modPromise = null;
const milvusModule = () => (modPromise ||= import(RAG_MILVUS_URL));

const off = (v) => /^(0|false|off|no)$/i.test(String(v ?? "").trim());
export const aeGroundingEnabled = (env = process.env) => !off(env.AE_GROUNDING);
const keyOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * Parameter families. `q` detects the parameter in the user's question,
 * `row` matches a spec-row label (or, weaker, the whole row).
 */
export const AE_SPEC_PARAMS = [
  { id: "output_power", label: "Output power", q: /\b(output power|wattage|watts?|rated (?:power|load)|power (?:rating|output|level|capability)|how much power)\b|\bpower\b(?!\s*(?:factor|supply|supplies|line|good|fail|ok|on|off|density))/i, row: /\b(output power|total power|rated (?:load|power)|max(?:imum)? (?:continuous )?(?:output )?power|continuous power|power rating|output rating)\b|p\s*o\s*,?\s*max/i },
  { id: "output_voltage", label: "Output voltage", q: /\b(output voltages?|vout|voltage (?:options?|range|setting)|set ?point|adjust(?:ment|ability|able)?|main output)\b/i, row: /\b(output voltages?|nominal (?:output )?voltage|set ?point|v ?out|adjust(?:ment|ability)?(?: range)?|output rating|voltage range)\b/i },
  { id: "output_current", label: "Output current", q: /\b(output current|current rating|rated current|amps?|amperes?)\b/i, row: /\b(output current|rated current|max(?:imum)? (?:continuous )?(?:output )?current|current rating|current\s*[-–]\s*max)\b|i\s*o\s*,?\s*max/i },
  { id: "input_voltage", label: "Input voltage", q: /\b(input (?:voltage|range)|vac|vdc|ac input|dc input|line voltage|universal input|mains)\b/i, row: /\b(input (?:voltage|range)|operating range|v ?in|ac input|dc input)\b/i },
  { id: "input_current", label: "Input current", q: /\binput current\b/i, row: /\binput current\b/i },
  { id: "inrush", label: "Inrush current", q: /\binrush\b/i, row: /\binrush\b/i },
  { id: "frequency", label: "Input frequency", q: /\b(input |line )?frequency\b|\bhz\b/i, row: /^(input |line )?frequency\b/i },
  { id: "power_factor", label: "Power factor", q: /\b(power factor|pfc|pf)\b/i, row: /\b(power factor|pfc)\b/i },
  { id: "efficiency", label: "Efficiency", q: /\befficien/i, row: /\befficien/i },
  { id: "hold_up", label: "Hold-up time", q: /\bhold[\s-]*up\b/i, row: /\bhold[\s-]*up\b/i },
  { id: "leakage", label: "Leakage current", q: /\bleakage\b/i, row: /\bleakage\b/i },
  { id: "ripple_noise", label: "Ripple & noise", q: /\b(ripple|noise|pard)\b/i, row: /\b(ripple|noise|pard)\b/i },
  { id: "regulation", label: "Regulation", q: /\bregulation\b/i, row: /\bregulation\b/i },
  // One family per protection: a shared "Protection" family kept 3 rows, so OCP/OVP
  // crowded out short-circuit ("not explicitly stated" for the LCM300).
  { id: "overload", label: "Overload / overcurrent protection", q: /\b(protections?|ocp|overload|over[\s-]?current|current limit)\b/i, row: /\b(ocp|overload|over[\s-]?current|current limit)\b/i },
  { id: "ovp", label: "Overvoltage protection", q: /\b(protections?|ovp|over[\s-]?voltage)\b/i, row: /\b(ovp|over[\s-]?voltage)\b/i },
  { id: "short_circuit", label: "Short-circuit protection", q: /\b(protections?|scp|short[\s-]circuit)\b/i, row: /\b(scp|short[\s-]circuit)\b/i },
  { id: "otp", label: "Over-temperature protection", q: /\b(protections?|otp|over[\s-]?temperature|thermal shutdown)\b/i, row: /\b(otp|over[\s-]?temperature|thermal shutdown)\b/i },
  { id: "isolation", label: "Isolation", q: /\b(isolation|insulation|dielectric|hi[\s-]?pot|mopp|moop)\b/i, row: /\b(isolation|insulation|dielectric|hi[\s-]?pot|mopp|moop)\b/i },
  { id: "operating_temp", label: "Operating temperature", q: /\b(operating temp\w*|temperature|ambient|derat\w*|thermal)\b/i, row: /\b(operating temp\w*|ambient|temperature range)\b/i },
  { id: "storage_temp", label: "Storage temperature", q: /\bstorage\b/i, row: /\bstorage\b/i },
  { id: "humidity", label: "Humidity", q: /\bhumidity\b/i, row: /\bhumidity\b/i },
  { id: "altitude", label: "Altitude", q: /\baltitude\b/i, row: /\baltitude\b/i },
  { id: "shock_vibration", label: "Shock / vibration", q: /\b(shock|vibration)\b/i, row: /\b(shock|vibration)\b/i },
  { id: "mtbf", label: "MTBF", q: /\b(mtbf|reliability|lifetime)\b/i, row: /\b(mtbf|reliability)\b/i },
  { id: "dimensions", label: "Dimensions", q: /\b(dimensions?|size|form factor|footprint|height|compact|smallest|mechanical)\b/i, row: /\b(dimensions?|size|form factor|height|footprint|l\s*x\s*w)\b|\d\s*(?:["”″]|mm|in\.?)?\s*[x×]\s*\d+(?:\.\d+)?\s*(?:["”″]|mm|in\.?)?\s*[x×]\s*\d/i },
  { id: "weight", label: "Weight", q: /\b(weight|weigh|mass|heavy|lighter)\b/i, row: /\b(weight|mass)\b/i },
  { id: "cooling", label: "Cooling", q: /\b(cooling|fan|airflow|convection|lfm|fanless)\b/i, row: /\b(cooling|fan|airflow|convection|lfm)\b/i },
  { id: "safety", label: "Safety approvals", q: /\b(safety|certif\w*|approvals?|ul|iec|60601|62368|61010|medical|bf|cf)\b/i, row: /\b(safety|approvals?|certif\w*|60601|62368|61010|60950)\b/i },
  { id: "emc", label: "EMC / EMI", q: /\b(emi|emc|conducted|radiated|immunity|esd|surge|class [ab])\b/i, row: /\b(emi|emc|conducted|radiated|immunity|esd|surge|emissions?)\b/i },
  { id: "standby", label: "Standby / auxiliary output", q: /\b(standby|vsb|housekeeping|aux\w*)\b/i, row: /\b(standby|vsb|v sb|housekeeping|aux\w*)\b/i },
  { id: "signals", label: "Signals / communication", q: /\b(pmbus|i2c|smbus|signals?|remote (?:on|sense)|inhibit|enable|power good|dc ?ok|ac ?ok|margin\w*|digital|communication|interface)\b/i, row: /\b(pmbus|i2c|smbus|remote (?:on|sense)|inhibit|enable|power good|dc ?ok|ac ?ok|margin\w*|interface)\b/i },
  { id: "transient", label: "Transient response", q: /\b(transient|response time|slew)\b/i, row: /\b(transient|response time|slew)\b/i },
  { id: "accuracy", label: "Accuracy / resolution", q: /\b(accuracy|accurate|resolution|repeatab\w*|precision)\b/i, row: /\b(accuracy|resolution|repeatab\w*|uncertainty)\b/i },
  { id: "measurement_range", label: "Measurement range", q: /\b(measur\w* range|temperature range|spectral|wavelength|range)\b/i, row: /\b(measur\w* range|temperature range|spectral (?:range|response)|wavelength)\b/i },
  { id: "bandwidth", label: "Bandwidth / slew rate", q: /\b(bandwidth|slew)\b/i, row: /\b(bandwidth|slew rate|large signal|small signal)\b/i },
  { id: "warranty", label: "Warranty", q: /\bwarranty\b/i, row: /\bwarranty\b/i },
];

// Comparisons that name no parameter ("compare A and B") get the core sheet.
const DEFAULT_COMPARISON = [
  "output_power", "output_voltage", "output_current", "input_voltage", "efficiency", "power_factor", "hold_up",
  "ripple_noise", "overload", "ovp", "short_circuit", "otp", "isolation", "operating_temp", "cooling", "dimensions", "weight", "safety", "mtbf",
  "accuracy", "measurement_range", "bandwidth",
];

const STOP = new Set(
  ("what which with between compare comparison versus difference differences about does have their there these those than " +
    "from into this that same give show tell need want list both each other model models series product products supply supplies " +
    "power advanced energy datasheet data sheet spec specs specification specifications value values please also more better " +
    "best which should would could typical maximum minimum rated how much many does both time times rating ratings option options " +
    "variant variants including include across various condition conditions every each " +
    "version versions unit units type types feature features detail details information info explain tell").split(" ")
);

/** Parameter families the question asks about (+ ad-hoc query terms). */
export function detectAeSpecParams(query = "", { products = [], comparison = false } = {}) {
  let q = String(query || "");
  for (const p of products) q = q.replace(new RegExp(String(p).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), " ");
  const fams = AE_SPEC_PARAMS.filter((p) => p.q.test(q));
  // "power" alone in "compare the power supplies" is not a parameter request.
  const asked = fams.filter((p) => !(p.id === "output_power" && /\bpower supplies?\b/i.test(q) && !/\b(watt|output power|rated|power rating)/i.test(q)));
  const famWords = new Set();
  // Words inside the matched phrases ("output", "voltage" of "output voltage") are covered.
  for (const f of asked) {
    for (const m of q.matchAll(new RegExp(f.q.source, "gi"))) for (const w of m[0].toLowerCase().match(/[a-z-]{3,}/g) || []) famWords.add(w);
  }
  // Free terms no family covers ("droop", "trimpot" …).
  const adhoc = [
    ...new Set(
      (q.toLowerCase().match(/[a-z][a-z-]{3,}/g) || []).filter(
        (w) => !STOP.has(w) && !famWords.has(w) && !AE_SPEC_PARAMS.some((p) => p.q.test(w) || p.row.test(w))
      )
    ),
  ]
    .slice(0, asked.length ? 2 : 4)
    .map((w) => ({ id: `term:${w}`, label: w, q: new RegExp(`\\b${w}`, "i"), row: new RegExp(`\\b${w.replace(/-/g, "[\\s-]?")}`, "i"), adhoc: true }));
  if (!asked.length && comparison) {
    return { params: [...AE_SPEC_PARAMS.filter((p) => DEFAULT_COMPARISON.includes(p.id)), ...adhoc], explicit: false };
  }
  return { params: [...asked, ...adhoc], explicit: asked.length > 0 };
}

// Letter prefixes of standards / connectors that look like model numbers.
const STANDARD_PREFIX =
  /^(IEC|EN|UL|CUL|CSA|CISPR|FCC|MIL|STD|VITA|ISO|SEMI|AWG|IPC|ANSI|ETSI|NEMA|RTCA|DO|TUV|CB|CE|UKCA|RS|USB|IP|NFPA|EIA|JEDEC|IEEE|ASTM|DIN|VDE|GB|KC|PSE|BSMI|ETL|ROHS|REACH|SN|PIN|JST|TE|PCB|LED|AC|DC|VAC|VDC|ENG|REV|DS|TRN|PN|AN|IEC\/EN|CAN|PCIE|SATA|ATX|RJ|DB|SMA|BNC|SHV|MHV|NTC|PTC|MOV|LFM|CFM|MOPP|MOOP|CLASS)$/i;

function productPrefix(product) {
  return (String(product).match(/[A-Za-z]{2,}/) || [""])[0].toUpperCase();
}

/** Label names a different AE model ("SLE06 05 3B01" inside the LPP300 datasheet). */
function labelNamesForeignModel(label, product) {
  const own = productPrefix(product);
  const ownNum = (String(product).match(/\d{2,}/) || [""])[0];
  // Model numbers are printed upper-case and joined ("SLE06", "CSU1600"): "efficiency 90" is not one.
  for (const m of String(label).matchAll(/\b([A-Z][A-Za-z]{1,5})-?(\d{2,})([A-Za-z0-9]*)\b/g)) {
    const prefix = m[1].toUpperCase();
    if (STANDARD_PREFIX.test(prefix)) continue;
    const samePrefix = own && (prefix === own || prefix.startsWith(own) || own.startsWith(prefix));
    // Same family, other size: "CSU800AP" rows inside the CSU1600 TRN, "LCM3000" vs "LCM300".
    if (samePrefix && ownNum && m[2] !== ownNum) return true;
    if (samePrefix) continue;
    return true;
  }
  return false;
}

const HAS_VALUE = /\d|\b(yes|no|none|protected|latch\w*|hiccup|auto[\s-]?recover\w*|standard|optional|n\/a)\b/i;
/** A value beyond model names / figure numbers ("Figure 3: LCM300L Hold-up Time" has none). */
export function hasSpecValue(text = "") {
  const t = String(text || "")
    .replace(/\b(?:figure|fig\.|table|note|notes|page|pin|j|p|cn|sk|tb)\s*\d+[a-z]?\b/gi, " ")
    .replace(/\b[A-Za-z]+\d+[A-Za-z0-9-]*\b/g, " ");
  return HAS_VALUE.test(t);
}
const VALUE_CELL = /^[-+±<>≤≥~]?\s*\d[\d.,/]*\s*[A-Za-zμ%°Ω]{0,5}\.?$/;
const UNIT_VALUE = /\d\s*(?:%|mv|kv|v|ma|a|kw|w|khz|mhz|hz|ms|μs|us|s|°c|˚c|g|kg|lbs?|db[a]?)(?![a-z])/i;
const RANGE_VALUE = /\d\s*(?:to|–|-)\s*\d/i;
const HEADER_WORD =
  /\b(model|part|parameter|description|symbol|min|typ|typical|max|unit|units|condition|conditions|nom|nominal|output|input|voltage|current|power|value|label|standard|connector|pin|assignment|type|series|dimensions?|number|range|rating|signal|function|notes?|frequency|ripple|efficiency)\b/i;
const FAMILY_UNIT = {
  output_current: /\d\s*m?A(?![A-Za-z])|\|\s*m?A\s*(?:\||$)|%/,
  output_power: /\d\s*k?W(?![A-Za-z])|\|\s*k?W\s*(?:\||$)|%|see table/i,
};
const STANDBY_ROW =/\b(I\s?SB|V\s?SB|standby|stand-by|housekeeping|aux(?:iliary)?)\b/i;

/** Variant model named in a row label ("LCM300U", "LPP300S12K") of this product, upper-case. */
export function variantOf(label = "", product = "") {
  const key = keyOf(product).toUpperCase();
  if (key.length < 3) return "";
  for (const m of String(label).toUpperCase().matchAll(/\b[A-Z]{2,}[-\s]?\d{2,}[A-Z0-9-]*\b/g)) {
    const k = m[0].replace(/[\s-]/g, "");
    if (k.startsWith(key) && k.length > key.length) return k;
  }
  return "";
}

// Pin / connector tables mention "AC Input", "Fan", "+Vout" — not spec values.
const PIN_ROW = /^(?:J|P|CN|SK|TB|PIN)\s*\d+\b|\bconnector\b|\bpin\s*#?\s*\d/i;
const EMC_ROW = /\b(immunity|emissions?|susceptibility|en55\d+|iec61000|cispr|magnetic fields|esd|surges?|dips|interruptions)\b/i;

/** Spec rows of one chunk: table rows ("Label | value") and short spec lines. */
export function specRowsFromChunk(text = "") {
  const out = [];
  const lines = String(text || "").split("\n");
  let header = "";
  let prevLabel = "";
  let section = "";
  let colHeader = null; // header cells of the current table ("Model Number | Output Voltage | …")
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (!t) continue;
    if (i === 0 && /^\[.*\]$/.test(t)) {
      header = t;
      continue;
    }
    if (t.includes("|")) {
      const cells = raw.split("|").map((c) => c.trim());
      const first = cells[0] || "";
      const filled = cells.filter(Boolean);
      // Header row: 3+ column names ("Model Number | Output Voltage | …",
      // "Parameter | Min | Typ | Max | Unit") and no value cell.
      if (
        filled.length >= 3 &&
        !filled.map((c) => c.replace(/\([^)]*\)/g, " ").trim()).some((c) => VALUE_CELL.test(c) || UNIT_VALUE.test(c) || RANGE_VALUE.test(c) || c === "-") &&
        filled.filter((c) => HEADER_WORD.test(c)).length >= 2
      ) {
        colHeader = cells.map((c) => c.replace(/(\S{3,}?)\1+/g, "$1")); // "LabelLabelLabel" (PDF overprint)
        prevLabel = "";
        continue;
      }
      // Row-span continuation (" | LCM300U | All | PO,max | … | 360 | W"): inherit the label.
      const label = first || prevLabel || cells.find(Boolean) || "";
      if (first) prevLabel = first;
      const rowText = first ? cells.filter(Boolean).join(" | ") : [prevLabel, ...cells.filter(Boolean)].filter(Boolean).join(" | ");
      if (cells.filter(Boolean).length < 2 && !first) continue;
      if (!hasSpecValue(cells.slice(1).join(" ")) && !hasSpecValue(first.replace(/^[^\d]*/, ""))) {
        if (cells.filter(Boolean).length === 1) section = first; // "Input |" sub-header
        continue;
      }
      // Under a header with the same column count: keep "Column=value" pairs so
      // ordering tables ("LPP300S12K | 12 V | 24 A | 300 W") keep their meaning.
      const withHeader = colHeader && colHeader.length === cells.length && Boolean(first);
      const pairs = withHeader
        ? [
            first,
            ...cells
              .slice(1)
              .map((c, k) => (c && c !== "-" ? `${colHeader[k + 1] ? `${colHeader[k + 1].replace(/\s+/g, " ").slice(0, 60)}=` : ""}${c}` : ""))
              .filter(Boolean),
          ]
            .filter((c, k, arr) => arr.indexOf(c) === k) // merged cells repeat the same pair
            .join("; ")
        : "";
      out.push({ label, text: pairs || rowText, section, table: true, header: withHeader ? colHeader.join(" | ") : "" });
    } else {
      prevLabel = "";
      colHeader = null;
      // Bullets / spec lines ("High efficiency: 91% @ 230 VAC").
      if (t.length <= 180 && hasSpecValue(t) && /[A-Za-z]{3,}/.test(t)) out.push({ label: t, text: t.replace(/^[\s•*-]+/, ""), section, table: false });
      else if (t.length <= 40 && !/\d/.test(t)) section = t;
    }
  }
  return { header, rows: out };
}

function pageOf(meta = {}) {
  const p = Number(meta.page);
  const e = Number(meta.pageEnd);
  if (!Number.isFinite(p) || p <= 0) return "";
  return Number.isFinite(e) && e > p ? `pp. ${p}-${e}` : `p. ${p}`;
}

/**
 * Pick spec rows for `params` from one product's chunks.
 * @param chunks rows in milvusRowToChunkRow shape ({ text, metadata })
 * @param docInfo Map documentId → { title, typeKey }
 */
export function selectAeSpecRows(chunks = [], params = [], { product = "", docInfo = new Map(), perParam = 4, strongOnly = false } = {}) {
  const byParam = new Map(params.map((p) => [p.id, []]));
  for (const c of chunks) {
    const meta = c.metadata || {};
    const info = docInfo.get(meta.documentId) || {};
    const { rows } = specRowsFromChunk(c.text);
    for (const r of rows) {
      if (labelNamesForeignModel(r.label, product)) continue;
      for (const p of params) {
        if (p.id !== "signals" && p.id !== "cooling" && PIN_ROW.test(r.label)) continue;
        if (p.id !== "emc" && p.id !== "safety" && EMC_ROW.test(r.label)) continue;
        // Output families never take input rows ("Maximum Input Current (IO = IO,max …)").
        if (/^output_/.test(p.id) && /\binput\b/i.test(r.label) && !/\boutput\b/i.test(r.label)) continue;
        // Unit sanity for rating tables: a row-span slip in a TRN put "310 W" under the
        // "Output Current" label; a current row must carry an amp value, etc.
        if (r.table && FAMILY_UNIT[p.id] && !FAMILY_UNIT[p.id].test(compactRow(r, p))) continue;
        const at = r.label.search(p.row);
        const inLabel = at >= 0 && (r.table || at < 40);
        const inHeader = !inLabel && Boolean(r.header) && p.row.test(r.header);
        // Whole-row fallback only for table rows / short lines (prose mentions are noise).
        const inRow = !inLabel && !inHeader && (r.table || r.text.length <= 120) && p.row.test(r.text);
        if (!inLabel && !inHeader && !inRow) continue;
        // PMBus register maps repeat every parameter name ("MFR_EFFICIENCY_LL").
        if (/^[0-9A-F]{2}h$/i.test(r.label) || /\bMFR_|READ_|_LL\b|_HL\b/.test(r.text)) continue;
        // Figure captions / test-setup lines ("Figure 7: … Vin = 230Vac", "Loading: IO = 25A") are not specs.
        if (/^(?:figure|fig\.)\s*\d|^(?:vin|loading|load|ch\s*\d)\s*[:=]/i.test(r.label.trim())) continue;
        const footnote = /^note\s*\d/i.test(r.label);
        // Ordering / model-selection tables (header names "Model …") carry per-model values.
        const orderingRow = inHeader && /\b(model|part)\b/i.test(r.header);
        const score = (footnote ? 0.4 : inLabel ? 2 : orderingRow ? 2.1 : inHeader ? 1.8 : 1) + (r.table ? 0.5 : 0) + (info.typeKey === "datasheet" ? 0.4 : 0) - Math.min(0.5, r.text.length / 1200);
        // Standby / housekeeping rows ("Output Current | All models | ISB | 2 A") are
        // not the main output — the writer reported "2 A (others)" as a main rating.
        const standby = p.id !== "standby" && !/\bmain\b/i.test(r.label) && (STANDBY_ROW.test(r.label) || /\|\s*[IV]\s?SB\s*\|/i.test(r.text));
        // Model-selection rows carry every condition column (240 / 115 VAC × forced / convection).
        const cap = orderingRow ? 900 : 320;
        const body = r.text.length > cap ? `${r.text.slice(0, cap - 3)}…` : r.text;
        byParam.get(p.id).push({
          param: p.id,
          label: r.label,
          text: standby ? `[standby/aux output, not the main output] ${body}` : body,
          variant: variantOf(`${r.label} ${r.text}`, product),
          ordering: orderingRow,
          documentId: meta.documentId || "",
          doc: info.title || meta.productGeneric || product,
          page: pageOf(meta),
          score,
          strong: (inLabel || inHeader) && !footnote,
        });
      }
    }
  }
  const out = new Map();
  for (const [id, found] of byParam) {
    const seen = new Set();
    // Weak (whole-row) matches only when no label / header names the parameter.
    // Default comparison sheets (no parameter asked) keep strong matches only.
    const list = strongOnly || found.some((r) => r.strong) ? found.filter((r) => r.strong) : found;
    const unique = list
      .sort((a, b) => b.score - a.score)
      .filter((r) => {
        const k = keyOf(r.text);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    // Every variant of a model-selection table (L/N/Q/U/W, S12K/S24K/S48K) —
    // the cap kept only some and the writer called the rest "not stated".
    const variantRows = unique.filter((r) => r.variant && (r.ordering || r.strong));
    const variantKeys = new Set();
    const variants = variantRows.filter((r) => {
      const k = `${r.variant}|${r.documentId}`;
      if (variantKeys.has(k)) return false;
      variantKeys.add(k);
      return true;
    }).slice(0, 16);
    const rest = unique.filter((r) => !variants.includes(r)).slice(0, perParam);
    out.set(id, [...rest, ...variants]);
  }
  return out;
}

// ── numbers ─────────────────────────────────────────────────────────────────
const NUM_RE = /(?<![A-Za-z0-9_.,])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(\s?[kK](?![A-Za-z]))?/g;

function normNum(intPart, frac) {
  const n = Number(`${String(intPart).replace(/,/g, "")}${frac ? `.${frac}` : ""}`);
  return Number.isFinite(n) ? String(n) : "";
}

/** Normalised numeric values in a text ("1,000" → "1000", "4.0" → "4", "300K" → "300" + "300000"). */
export function numbersIn(text = "") {
  const set = new Set();
  for (const m of String(text || "").matchAll(NUM_RE)) {
    const v = normNum(m[1], m[2]);
    if (!v) continue;
    set.add(v);
    if (m[3]) set.add(String(Number(v) * 1000));
  }
  return set;
}

/**
 * Evidence side is lenient: also digit runs glued to a standard prefix
 * ("IEC60601", "cUL62368") — but not to model names ("LCM300" is not "300 W").
 */
function evidenceNumbers(text = "") {
  const set = numbersIn(text);
  for (const m of String(text || "").matchAll(/([A-Za-z]*)(\d+(?:,\d{3})*(?:\.\d+)?)/g)) {
    if (m[1].length >= 2 && !STANDARD_PREFIX.test(m[1])) continue;
    const [i, f] = m[2].split(".");
    const v = normNum(i, f);
    if (v) set.add(v);
  }
  return set;
}

/** Numbers in an answer fragment that must be grounded (small bare integers are counts, not specs). */
function checkedNumbers(text = "") {
  const cleaned = String(text || "")
    .replace(/\[[^\]]*\]\([^)]*\)/g, (m) => m.replace(/\([^)]*\)$/, "")) // link targets
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\b(?:pp?\.|pages?|table|figure|fig\.|note|section|step|option|rev\.?|edition|ed\.)\s*\d+(?:\s*[-–]\s*\d+)?/gi, " ")
    .replace(/\b(?:19|20)\d{2}\b/g, " ");
  const out = [];
  for (const m of cleaned.matchAll(NUM_RE)) {
    const v = normNum(m[1], m[2]);
    if (!v) continue;
    // Small bare integers are counts ("2 outputs") unless a unit follows ("2 A", "5 V").
    if (!m[2] && !m[3] && Number(v) < 10 && !SMALL_WITH_UNIT.test(cleaned.slice(m.index + m[0].length, m.index + m[0].length + 4))) continue;
    out.push(v);
  }
  return out;
}
const SMALL_WITH_UNIT = /^\s?(?:A|V|W|mA|mV|kV|kW|ms|s|Hz|%)(?![A-Za-z])/;

function productNumberSets(products, rows, specByProduct) {
  const map = new Map();
  for (const p of products) {
    const k = keyOf(p);
    const texts = [];
    for (const r of rows || []) {
      const who = keyOf(`${r.series || ""} ${r.docName || ""}`);
      if (k && (who.includes(k) || (r.series && k.includes(keyOf(r.series)) && keyOf(r.series).length >= 3))) texts.push(r.snippet || "");
    }
    const spec = specByProduct?.get?.(p);
    if (spec) for (const list of spec.rows.values()) for (const r of list) texts.push(r.text);
    map.set(p, evidenceNumbers(texts.join("\n")));
  }
  return map;
}

/** Per product: evidence lines (number set + text) for condition co-occurrence checks. */
function productEvidenceLines(products, rows, specByProduct) {
  const map = new Map();
  for (const p of products) {
    const k = keyOf(p);
    const texts = [];
    for (const r of rows || []) {
      const who = keyOf(`${r.series || ""} ${r.docName || ""}`);
      if (k && (who.includes(k) || (r.series && k.includes(keyOf(r.series)) && keyOf(r.series).length >= 3))) texts.push(...String(r.snippet || "").split("\n"));
    }
    const spec = specByProduct?.get?.(p);
    if (spec) for (const list of spec.rows.values()) for (const r of list) texts.push(r.text);
    map.set(p, texts.filter(Boolean).map((t) => ({ text: t, nums: evidenceNumbers(t) })));
  }
  return map;
}

/** A product line states every asked condition of a table row together with one of the cell's values. */
function conditionSupported(lines, conds, nums) {
  return (lines || []).some((l) => conds.every((c) => (c.num ? l.nums.has(c.num) : c.doc.test(l.text))) && nums.some((n) => l.nums.has(n)));
}

// "20 ms, not 50 ms" corrects a user claim — the claimed number is meant to be absent.
const NEGATION = /\b(not|isn't|aren't|rather than|instead of|incorrect|differs?|contrary|no mention|does not state|not stated|not documented|not specified)\b/i;

/** Some evidence line holds every condition number and at least one value number. */
function coOccurs(lineSets, cond, nums) {
  return lineSets.some((s) => cond.every((c) => s.has(c)) && nums.some((n) => s.has(n)));
}

function productsNamedIn(text, products) {
  const k = keyOf(text);
  return products.filter((p) => keyOf(p).length >= 3 && k.includes(keyOf(p)));
}

/**
 * Remove answer values that are not in the evidence.
 * @returns {{ text: string, removed: Array<{ value: string, reason: string, where: string }> }}
 */
export function verifyAeAnswerGrounding(answer = "", { evidenceText = "", rows = [], products = [], specByProduct = null, question = "", undocumentedFeature = false } = {}) {
  let text = String(answer || "");
  if (!text.trim()) return { text, removed: [] };
  // No document row for the asked feature: absence is not a "does not support".
  if (undocumentedFeature) {
    text = text.replace(/\b(does not|doesn't|do not|don't|cannot|can't)\s+(support|have|include|offer|provide)\b/gi, (m, neg, verb) =>
      `${/^(do not|don't)$/i.test(neg) ? "are" : "is"} not documented to ${verb.toLowerCase()}`
    ).replace(/\b(is|are)\s+not\s+supported\b/gi, "$1 not documented");
  }
  const evidenceLines = [evidenceText, ...(rows || []).map((r) => r.snippet || "")].join("\n").split(/\n|(?<=\.)\s+(?=[A-Z])/).map((l) => evidenceNumbers(l));
  const all = evidenceNumbers(`${evidenceText}\n${question}\n${products.join(" ")}`);
  for (const r of rows || []) for (const n of evidenceNumbers(r.snippet || "")) all.add(n);
  const askedNums = numbersIn(question);
  // Numbers inside model names ("a 300 W class supply" for LCM300) pass the
  // all-evidence check, but NOT a product's own table cells.
  for (const m of `${question} ${products.join(" ")}`.matchAll(/\d+(?:\.\d+)?/g)) all.add(String(Number(m[0])));
  const perProduct = products.length ? productNumberSets(products, rows, specByProduct) : new Map();
  const perProductLines = products.length ? productEvidenceLines(products, rows, specByProduct) : new Map();
  const askedConds = detectAeConditions(question);
  const sameCond = (a, b) => a.kind === b.kind && (a.num ? a.num === b.num : a.word === b.word);
  const removed = [];

  // Stop at the server-built / non-factual tail.
  const tailIdx = text.search(/\n#{1,3}\s*(?:Official sources|Related questions|Sources)\b/i);
  const body = tailIdx >= 0 ? text.slice(0, tailIdx) : text;
  const tail = tailIdx >= 0 ? text.slice(tailIdx) : "";

  const lines = body.split("\n");
  const out = [];
  let tableCols = null; // column index → product
  for (const line of lines) {
    const t = line.trim();
    if (/^\|/.test(t)) {
      const cells = t.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) {
        out.push(line);
        continue;
      }
      if (!tableCols) {
        // Header row: which column belongs to which product.
        tableCols = cells.map((c) => (products.length ? productsNamedIn(c, products) : []).at(0) || null);
        out.push(line);
        continue;
      }
      let changed = false;
      // Conditions the row label puts on its cells ("Output current at 240 VAC (convection)").
      const rowConds = askedConds.length ? detectAeConditions(cells[0]).filter((c) => askedConds.some((a) => sameCond(a, c))) : [];
      const fixed = cells.map((cell, i) => {
        const nums = checkedNumbers(cell).filter((n) => !askedNums.has(n));
        if (!nums.length) return cell;
        // Product columns, or (transposed table) the product named in the row label.
        const owner = tableCols[i] || (i > 0 && !tableCols.some(Boolean) ? productsNamedIn(cells[0], products).at(0) || null : null);
        const ownSet = owner ? perProduct.get(owner) : null;
        const bad = nums.filter((n) => (ownSet && ownSet.size ? !ownSet.has(n) : !all.has(n)));
        if (!bad.length) {
          if (owner && rowConds.length && i > 0 && !conditionSupported(perProductLines.get(owner), rowConds, nums)) {
            removed.push({ value: nums.join(", "), reason: `${owner} documents give no value at ${rowConds.map((c) => c.label).join(" + ")}`, where: cells[0] });
            changed = true;
            // Keep the product's own value but say it is not a value AT the asked condition.
            return `${cell} (general rating — no separate value at ${rowConds.map((c) => c.label).join(" / ")})`;
          }
          return cell;
        }
        const crossed = owner && bad.every((n) => [...perProduct.entries()].some(([p, s]) => p !== owner && s.has(n)));
        removed.push({ value: bad.join(", "), reason: crossed ? `belongs to another product, not ${owner}` : owner ? `not in ${owner} documents` : "not in retrieved documents", where: cells[0] || "table" });
        changed = true;
        return "not stated";
      });
      out.push(changed ? `| ${fixed.join(" | ")} |` : line);
      continue;
    }
    tableCols = null;
    if (!t || /^#{1,6}\s/.test(t)) {
      out.push(line);
      continue;
    }
    // Bullets are one unit; prose is split into sentences.
    const isBullet = /^\s*(?:[-*•]|\d+[.)])\s+/.test(line);
    const units = isBullet ? [line] : line.split(/(?<=[.!?])\s+(?=[A-Z*(\[])/);
    const kept = units.filter((u) => {
      const nums = checkedNumbers(u).filter((n) => !askedNums.has(n));
      // Asked condition ("at 50% load") tied to a value: the documents must state
      // them together, else a general value is being passed off as the asked one.
      const cond = checkedNumbers(u).filter((n) => askedNums.has(n));
      if (cond.length && nums.length && !NEGATION.test(u) && !coOccurs(evidenceLines, cond, nums)) {
        removed.push({ value: nums.join(", "), reason: `not documented at the asked condition (${cond.join(", ")})`, where: u.trim().slice(0, 80) });
        return false;
      }
      if (!nums.length) return true;
      const bad = nums.filter((n) => !all.has(n));
      if (bad.length) {
        removed.push({ value: bad.join(", "), reason: "not in retrieved documents", where: u.trim().slice(0, 80) });
        return false;
      }
      // A unit about exactly one product must use that product's numbers.
      const named = products.length >= 2 ? productsNamedIn(u, products) : [];
      if (named.length === 1) {
        const own = perProduct.get(named[0]);
        const cross = own && own.size ? nums.filter((n) => !own.has(n) && [...perProduct.entries()].some(([p, s]) => p !== named[0] && s.has(n))) : [];
        if (cross.length) {
          removed.push({ value: cross.join(", "), reason: `belongs to another product, not ${named[0]}`, where: u.trim().slice(0, 80) });
          return false;
        }
      }
      return true;
    });
    if (!kept.length) continue;
    out.push(isBullet ? kept[0] : kept.join(" "));
  }
  // Headings left with nothing under them.
  const cleaned = [];
  for (let i = 0; i < out.length; i++) {
    if (/^#{1,6}\s/.test(out[i].trim())) {
      let j = i + 1;
      while (j < out.length && !out[j].trim()) j++;
      if (j >= out.length || /^#{1,6}\s/.test(out[j].trim())) continue;
    }
    cleaned.push(out[i]);
  }
  let result = cleaned.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  if (removed.length && !off(process.env.AE_GROUNDING_NOTE)) {
    result += `\n\n> Grounding check: ${removed.length} value${removed.length > 1 ? "s" : ""} not supported by the retrieved Advanced Energy documents ${removed.length > 1 ? "were" : "was"} removed.`;
  }
  return { text: tail ? `${result}\n${tail}` : result, removed };
}

// ── loading ────────────────────────────────────────────────────────────────
const DOC_CACHE_MS = 10 * 60_000;
const docCache = new Map(); // documentId → { at, rows }

async function loadDocRows(ids) {
  const now = Date.now();
  const need = ids.filter((id) => !(docCache.get(id) && now - docCache.get(id).at < DOC_CACHE_MS));
  if (need.length) {
    const { loadDocumentRowsMilvus } = await milvusModule();
    const rows = await loadDocumentRowsMilvus(need, { target: "ae" });
    const by = new Map(need.map((id) => [id, []]));
    for (const r of rows) by.get(r.metadata?.documentId)?.push(r);
    for (const [id, list] of by) docCache.set(id, { at: now, rows: list });
    if (docCache.size > 60) for (const [k, v] of docCache) if (now - v.at > DOC_CACHE_MS || docCache.size > 60) docCache.delete(k);
  }
  return ids.flatMap((id) => docCache.get(id)?.rows || []);
}

/** The product's own spec documents: datasheet + technical reference first. */
export function aeSpecDocuments(product) {
  const docs = aeDocumentsForModel(product).docs.filter((d) => d.sha256);
  const primary = docs.filter((d) => ["datasheet", "technicalreference"].includes(d.typeKey));
  return (primary.length ? primary : docs).slice(0, 4);
}

/**
 * Structured spec rows for each product.
 * @returns {Promise<{ params, explicit, products: Map<product, { docs, rows: Map<paramId, row[]>, conflicts }> } | null>}
 */
export async function loadAeSpecRows(products = [], query = "", { comparison = false, timeoutMs = Number(process.env.AE_SPEC_ROWS_TIMEOUT_MS || 8_000) } = {}) {
  const list = [...new Set(products.map((p) => String(p || "").trim()).filter(Boolean))].slice(0, 3);
  if (!list.length) return null;
  const { params, explicit } = detectAeSpecParams(query, { products: list, comparison });
  if (!params.length) return null;
  const t0 = Date.now();
  const work = (async () => {
    const out = new Map();
    for (const product of list) {
      const docs = aeSpecDocuments(product);
      if (!docs.length) {
        out.set(product, { docs: [], rows: new Map(), conflicts: [] });
        continue;
      }
      const docInfo = new Map(docs.map((d) => [d.sha256, { title: d.documentTitle || `${product} ${d.typeKey}`, typeKey: d.typeKey }]));
      const chunks = await loadDocRows(docs.map((d) => d.sha256));
      const rows = selectAeSpecRows(chunks, params, { product, docInfo, perParam: explicit ? 5 : 3, strongOnly: !explicit });
      out.set(product, { docs, rows, conflicts: findConflicts(rows) });
    }
    return out;
  })();
  try {
    const map = await Promise.race([work, new Promise((_, rej) => setTimeout(() => rej(new Error(`spec rows timeout after ${timeoutMs} ms`)), timeoutMs))]);
    const counts = Object.fromEntries([...map].map(([p, v]) => [p, [...v.rows.values()].reduce((s, l) => s + l.length, 0)]));
    console.info("[AE spec rows] " + JSON.stringify({ products: list, params: params.map((p) => p.id), rows: counts, ms: Date.now() - t0 }));
    return { params, explicit, products: map, conditions: detectAeConditions(query) };
  } catch (err) {
    console.warn("[AE spec rows] failed:", err?.message || err);
    return null;
  }
}

const CONDITION = /\b(?:I\s?O\s*=|V\s?IN|condition|% load|load step|@\s*\d|\d+\s*%\s*(?:load|IO))/i;

/** An explicitly asked parameter with no row in ANY product's documents ("PMBus" on LPP300). */
export function aeSpecRowsMissing(spec) {
  if (!spec?.explicit || !spec.products?.size) return false;
  const asked = spec.params.filter((p) => !p.adhoc);
  return asked.length > 0 && [...spec.products.values()].every((e) => e.docs.length && asked.every((p) => !(e.rows.get(p.id) || []).length));
}

/** Same label, different documents of one product, no shared value → conflict. */
export function findConflicts(rowsByParam) {
  const conflicts = [];
  for (const [param, rows] of rowsByParam) {
    const byLabel = new Map();
    for (const r of rows) {
      // Same variant in two documents ("LCM300U" in the datasheet ordering table
      // and in the TRN output table) is compared even though the labels differ.
      const k = r.variant ? `v:${r.variant}` : keyOf(r.label).slice(0, 40);
      if (!k) continue;
      if (!byLabel.has(k)) byLabel.set(k, []);
      byLabel.get(k).push(r);
    }
    for (const [key, group] of byLabel) {
      const byVariant = key.startsWith("v:");
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          const a = group[i];
          const b = group[j];
          if (a.documentId === b.documentId) continue;
          if (/standby\/aux/.test(a.text) !== /standby\/aux/.test(b.text)) continue;
          // Rows measured under a stated load / line condition are not comparable.
          if (CONDITION.test(a.text) || CONDITION.test(b.text)) continue;
          const na = checkedNumbers(a.text);
          const nb = new Set(checkedNumbers(b.text));
          const small = byVariant ? Math.min(na.length, nb.size) <= 3 : na.length <= 3 && nb.size <= 3;
          if (na.length && nb.size && small && !na.some((n) => nb.has(n))) conflicts.push({ param, a, b });
        }
      }
    }
  }
  return conflicts.slice(0, 6);
}

// Operating conditions a question can ask for. `doc` matches how datasheets write it.
const CONDITION_WORDS = [
  { id: "convection", q: /\b(convection|natural (?:air|cooling)|fanless|no airflow)\b/i, doc: /\bconvection\b|natural (?:air|cooling)/i },
  { id: "forced air", q: /\b(forced[\s-]?air\w*|airflow|lfm|cfm|with (?:a )?fan)\b/i, doc: /\bforced|airflow|\blfm\b|\bcfm\b/i },
  { id: "conduction", q: /\b(conduction|baseplate|cold ?plate)\b/i, doc: /\bconduction|baseplate|cold ?plate/i },
];

/** Conditions named in the question: input voltages, load %, temperature, cooling. */
export function detectAeConditions(query = "") {
  const q = String(query || "");
  const out = [];
  for (const m of q.matchAll(/(\d{2,3}(?:\.\d+)?)\s*(V(?:AC|DC|ac|dc)?|volts?)\b/g)) out.push({ kind: "voltage", num: String(Number(m[1])), label: `${m[1]} ${/dc/i.test(m[2]) ? "VDC" : "VAC"}` });
  for (const m of q.matchAll(/(\d{1,3})\s*%\s*(?:of\s+)?(?:load|rated load|full load|io)/gi)) out.push({ kind: "load", num: String(Number(m[1])), label: `${m[1]}% load` });
  for (const m of q.matchAll(/(-?\d{1,3})\s*°?\s*C\b/g)) out.push({ kind: "temperature", num: String(Math.abs(Number(m[1]))), label: `${m[1]} °C` });
  for (const c of CONDITION_WORDS) if (c.q.test(q)) out.push({ kind: "cooling", word: c.id, doc: c.doc, label: c.id });
  const seen = new Set();
  return out.filter((c) => (seen.has(c.label) ? false : (seen.add(c.label), true)));
}

/** Evidence block placed BEFORE the numbered search results. */
export function formatAeSpecRowsBlock(spec, { maxChars = Number(process.env.AE_SPEC_BLOCK_CHARS || 20_000) } = {}) {
  if (!spec?.products?.size) return "";
  const products = [...spec.products.keys()];
  const used = spec.params.filter((p) => products.some((pr) => spec.products.get(pr).rows.get(p.id)?.length));
  if (!used.length) return "";
  const lines = [
    "STRUCTURED SPEC ROWS — copied verbatim from each product's OWN documents (exact table rows).",
    "Product isolation: a row listed under one product belongs to that product only — never use it for another product. Values for model variants (suffix letters / numbers) apply only to that variant.",
    "Variants: when a product's rows list several variants / models, report EVERY variant listed (one entry per variant), not a subset. Rows marked [standby/aux output] describe the standby / housekeeping output — never report them as the main output rating.",
  ];
  const conds = spec.conditions || [];
  if (conds.length) {
    lines.push(
      `CONDITIONS ASKED: ${conds.map((c) => c.label).join(", ")}. A value may be placed under an asked condition ONLY if that product's row states that condition. ` +
        "If a product's rating is not split by that condition (e.g. one rating for its whole input range, or an internal fan instead of convection / forced-air ratings), give its rating once with the condition its document states (e.g. \"rated over 90-264 VAC with internal fan\") and write \"no separate rating\" in the condition-specific cells — never copy the general value into them and never write \"not stated\" when a general rating exists."
    );
  }
  // Every product gets an equal share: one product's long variant tables used to
  // push the other product out of the (truncated) block entirely.
  const perProductChars = Math.floor(maxChars / Math.max(1, products.length));
  const where = (r) => `[${r.doc}${r.page ? `, ${r.page}` : ""}]`;
  for (const product of products) {
    const entry = spec.products.get(product);
    const section = [`### ${product}${entry.docs.length ? ` (${entry.docs.map((d) => d.documentTitle || d.typeKey).join("; ")})` : " (no indexed documents)"}`];
    let size = section[0].length;
    const printed = new Set();
    const push = (line) => {
      if (size + line.length > perProductChars) return false;
      section.push(line);
      size += line.length + 1;
      return true;
    };
    // Conflicts first: they must never be the part that gets cut.
    for (const c of entry.conflicts || []) {
      const p = spec.params.find((x) => x.id === c.param) || { label: c.param };
      push(`- ⚠ CONFLICT (${c.a.variant || c.a.label}, ${p.label}): "${compactRow(c.a, p)}" ${where(c.a)} vs "${compactRow(c.b, p)}" ${where(c.b)} — report both values with their documents; do not pick one silently.`);
    }
    let full = false;
    for (const p of used) {
      const rows = entry.rows.get(p.id) || [];
      if (!rows.length) {
        if (spec.explicit || products.length > 1) push(`- ${p.label}: NO ROW FOUND in ${product} documents → write "not stated" for ${product}.`);
        continue;
      }
      for (const r of rows) {
        // One row per variant (best-ranked = datasheet ordering table); the other
        // document's value is already in the CONFLICT line when they differ.
        if (r.variant) {
          if (!spec.explicit && !VARIANT_FAMILIES.has(p.id)) continue;
          const vk = `${p.id}|${r.variant}`;
          if (printed.has(vk)) continue;
          printed.add(vk);
        }
        const text = compactRow(r, p);
        const k = keyOf(text);
        if (printed.has(k)) continue;
        printed.add(k);
        if (!push(`- ${p.label}: "${text}" ${where(r)}`)) full = true;
      }
    }
    if (full) section.push(`- (more ${product} rows omitted for length — use the numbered sources for anything not listed)`);
    lines.push("", ...section);
  }
  return lines.join("\n");
}

// Default comparison sheets list per-variant rows only for the core ratings.
const VARIANT_FAMILIES = new Set(["output_power", "output_voltage", "output_current"]);

/**
 * Row text for one parameter: model-selection rows keep the variant cell plus only
 * the columns about this parameter ("LCM300Q; Current - Max=14.5 A"), not all ten.
 */
export function compactRow(r, p) {
  const text = String(r.text || "");
  const prefix = (text.match(/^\[[^\]]+\]\s*/) || [""])[0];
  const body = text.slice(prefix.length);
  const parts = body.split("; ");
  if (parts.length < 4 || !p?.row) return text;
  const keep = parts.filter((seg, i) => i === 0 || (seg.includes("=") && p.row.test(seg.split("=")[0])));
  return keep.length > 1 ? `${prefix}${keep.join("; ")}` : text;
}

export const _test = { labelNamesForeignModel, checkedNumbers };
