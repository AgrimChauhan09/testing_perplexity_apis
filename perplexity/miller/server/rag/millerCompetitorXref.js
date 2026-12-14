
const CACHE_MS = 6 * 3600 * 1000;
const profileCache = new Map();

// ── vocabulary ──────────────────────────────────────────────────────────────
const CATEGORY_LABEL = {
  adapter: "External adapter",
  open_frame: "Open frame (chassis / PCB-standoff mount)",
  enclosed: "Enclosed (chassis mount)",
  din_rail: "DIN rail",
  brick: "Brick / baseplate-cooled PCB-mount module",
  front_end: "Front-end / CRPS rack PSU",
  conduction_enclosed: "Conduction-cooled sealed PSU",
  configurable: "Configurable / modular PSU",
  shelf: "Power shelf",
  pcb_dcdc: "PCB-mount DC-DC converter",
  compactpci: "CompactPCI PSU",
  other: "Other",
};
const INPUT_LABEL = { ac: "AC", dc_48: "-48 VDC telecom", dc_hvdc: "300–400 VDC (HVDC)", dc_other: "DC (other range)" };
const COOLING_LABEL = { convection: "Convection", forced_air: "Forced air", conduction: "Conduction (baseplate)" };

// ── LLM extraction with quote validation ────────────────────────────────────
const FIELDS = {
  manufacturer: "string",
  description: "string — what the part is, one line",
  category: `one of ${Object.keys(CATEGORY_LABEL).join(" | ")}. adapter = external AC adapter in its own case with a DC output cable / plug, desktop or wall plug (desktop, external, AC adapter, wall mount, IEC inlet + DC barrel plug) — never "enclosed"; open_frame = PCB/chassis open frame or U-channel board; enclosed = metal-case chassis-mount PSU with screw terminals, built into the equipment; brick = PCB-mount encapsulated / baseplate-cooled module (full/half/quarter brick, PFC or AC-DC module); front_end = hot-swap rack / server / CRPS / telecom rectifier module`,
  adapter_style: "wall | desktop (adapters only)",
  category_also: "a second category ONLY when this series is sold as both (e.g. an \"open frame / enclosed type\" series whose suffix adds a chassis / cover) — same values as category",
  form_factor: "string, e.g. CRPS, M-CRPS, 1U, full brick, 3x5 in, U-channel",
  input_type: `one of ${Object.keys(INPUT_LABEL).join(" | ")}`,
  input_min_v: "number — lowest operating input voltage (magnitude, V)",
  input_max_v: "number — highest operating input voltage (magnitude, V)",
  output_v: "number — nominal main output voltage of THIS part / ordering code",
  output_adj_min_v: "number — lowest settable main output voltage",
  output_adj_max_v: "number — highest settable main output voltage",
  cooling: "convection | forced_air | conduction — the cooling method the headline rating is specified for (e.g. \"Cooling method: Convection\", \"with 10 CFM\", \"baseplate\")",
  power_rated_w: "number — headline rated output power",
  power_convection_w: "number — continuous power with convection / natural cooling (no fan). Adapters: their rating",
  power_forced_w: "number — power with forced air / fan / LFM airflow",
  airflow: "string — airflow condition for power_forced_w, e.g. 10 CFM, 200 LFM",
  power_conduction_w: "number — power with baseplate / conduction cooling",
  power_lowline_w: "number — output power at low-line AC input (e.g. 90–132 / 100–127 VAC) when it is lower than full rating",
  lowline_range: "string — the low-line input range for power_lowline_w",
  temp_min_c: "number — minimum operating ambient (°C)",
  temp_max_c: "number — maximum operating ambient (°C), the full-range value (with derating) as stated",
  connector: "string — output connector / DC plug (barrel size e.g. 2.1 mm x 5.5 mm, Molex Mini-Fit, DIN, terminal block, card-edge)",
  ac_plug: "string — AC inlet / plug type (IEC C14, C8, US/EU/UK plug, interchangeable clips)",
  remote_on_off: "boolean — remote ON/OFF / inhibit / PS_ON control is available on THIS exact ordering code (standard, or selected by an option letter that IS in this part number; an option this part number does not carry is not available)",
  standby: "string — standby / auxiliary OUTPUT rail with volts and amps, e.g. 12 VSB 3 A, 5 V 0.5 A housekeeping (never no-load / standby power consumption)",
  safety: "string — safety standards / approvals as listed (IEC 62368-1, IEC 60601-1, 2 x MOPP, UL …)",
  medical: "boolean — medical safety approval (IEC/UL/EN 60601-1)",
  efficiency_pct: "number — typical / peak efficiency %",
  dimensions: "string — size as stated with units",
  lifecycle: "string — Active / NRND / Not for new designs / Obsolete / Discontinued / Last time buy, ONLY when a source states it for this part",
};

const ENUMS = { category: Object.keys(CATEGORY_LABEL), category_also: Object.keys(CATEGORY_LABEL), input_type: Object.keys(INPUT_LABEL), adapter_style: ["wall", "desktop"], cooling: ["convection", "forced_air", "conduction"] };

// ── Miller candidate filter (fixed order) ───────────────────────────────────────

/** Near misses: the least severe failure first (voltage / form factor < power < cooling), then the power class closest above the competitor's. */
const FAIL_WEIGHT = { voltage: 1, "form factor": 1, power: 3, cooling: 4 };

// ── rendering helpers ─────────────────────────────────────────────────────────
const fmt = (x, u = "") => (x == null ? "" : `${Math.round(Number(x) * 100) / 100}${u}`);
const cell = (v) =>
  String(v ?? "")
    .replace(/[[\]<>`*_#~\\]/g, "")
    .replace(/\|/g, "/")
    .replace(/\$/g, "USD ")
    .replace(/\s+/g, " ")
    .trim();

/** Competitor facts, one "Label: value" line each — only values that exist (writer + grounding evidence). */
function competitorFactLines(sl) {
  if (!sl?.comp?.fields) return [];
  const { comp, ctx } = sl;
  const f = comp.fields;
  const v = (k, u = "") => (f[k] ? `${fmt(f[k].v)}${u}` : "");
  const power = [
    f.power_convection_w && `${fmt(f.power_convection_w.v)} W convection`,
    f.power_forced_w && `${fmt(f.power_forced_w.v)} W forced air${f.airflow ? ` (${f.airflow.v})` : ""}`,
    f.power_conduction_w && `${fmt(f.power_conduction_w.v)} W baseplate / conduction`,
    !f.power_convection_w && !f.power_forced_w && !f.power_conduction_w && f.power_rated_w && `${fmt(f.power_rated_w.v)} W`,
  ].filter(Boolean).join("; ");
  const rows = [
    ["Manufacturer", f.manufacturer?.v],
    ["What it is", f.description?.v],
    ["Type", f.category ? `${CATEGORY_LABEL[f.category.v]}${f.adapter_style ? ` (${f.adapter_style.v})` : ""}` : ""],
    ["Form factor", f.form_factor?.v],
    ["Input", `${INPUT_LABEL[ctx?.inType] || ""}${f.input_min_v && f.input_max_v ? ` ${fmt(f.input_min_v.v)}–${fmt(f.input_max_v.v)} V` : ""}`.trim()],
    ["Output voltage", v("output_v", " V")],
    ["Output adjustment", f.output_adj_min_v && f.output_adj_max_v ? `${fmt(f.output_adj_min_v.v)}–${fmt(f.output_adj_max_v.v)} V` : ""],
    ["Output power", power],
    ["Low-line power", f.power_lowline_w ? `${fmt(f.power_lowline_w.v)} W${f.lowline_range ? ` at ${f.lowline_range.v}` : ""}` : ""],
    ["Standby output", f.standby?.v],
    ["Operating temperature", f.temp_min_c || f.temp_max_c ? `${f.temp_min_c ? `${fmt(f.temp_min_c.v)} °C` : ""}${f.temp_min_c && f.temp_max_c ? " to " : ""}${f.temp_max_c ? `${f.temp_max_c.v >= 0 && !f.temp_min_c ? "up to " : ""}${fmt(f.temp_max_c.v)} °C` : ""}` : ""],
    ["Output connector / DC plug", f.connector?.v],
    ["AC inlet / plug", f.ac_plug?.v],
    ["Remote ON/OFF", f.remote_on_off ? (f.remote_on_off.v ? "Yes" : "No") : ""],
    ["Safety approvals", f.safety?.v || (f.medical?.v ? "Medical (IEC 60601-1)" : "")],
    ["Efficiency", v("efficiency_pct", " %")],
    ["Dimensions", f.dimensions?.v],
    ["Ordering-code suffixes", (comp.suffixFeatures || []).map((s) => `${s.suffix} = ${s.feature}`).join("; ")],
    ["Lifecycle", comp.lifecycleText],
    ["Distributor stock", (comp.market?.listings || []).filter((l) => l.stock != null).map((l) => `${l.distributor} ${l.stock}`).join("; ")],
    ["Distributor price", (comp.market?.listings || []).filter((l) => l.price).map((l) => `${l.distributor} ${l.price}`).join("; ")],
  ];
  return rows.filter(([, val]) => String(val ?? "").trim()).map(([k, val]) => `${k}: ${cell(val)}`);
}

/** Competitor facts as evidence text: the grounding check must not blank the competitor's own values. */
export function competitorEvidenceText(sl) {
  const lines = competitorFactLines(sl);
  return lines.length ? `COMPETITOR ${sl.comp.part} (manufacturer / distributor sources):\n${lines.join("\n")}` : "";
}

/** Evidence: each candidate's own datasheet chunks (millerProductFinder.millerFinderEvidence shape). */
export function shortlistAsFinderResult(sl) {
  if (!sl?.cands?.length) return null;
  const ranked = sl.cands.filter((c) => c.docs?.length).map((c) => ({ page: { seriesTitle: c.page.name, series: c.page.name }, docs: c.docs }));
  return ranked.length ? { best: ranked[0], ranked } : null;
}

