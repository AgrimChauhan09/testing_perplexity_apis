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
import { currentRagProfile, profileEnv } from "./ragProfile.js";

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

/**
 * Miller MMIC (RF / microwave MMICs). Same shape as AE_SPEC_PARAMS; rows come
 * from "Parameters | Min. | Typ. | Max. | Units" tables (Docling), so a row
 * reads "Gain; Min.=18; Typ.=22; Units=dB" and keeps its column.
 */
export const MILLER_SPEC_PARAMS = [
  { id: "frequency_range", label: "Frequency range", q: /\b(frequency|freq|band(?:width)?|ghz|mhz|range)\b/i, row: /^(?:operating |rf |input |output |lo |if )?frequency\b|\bfrequency range\b|\bbandwidth\b/i },
  { id: "gain", label: "Gain", q: /\b(gain|amplification)\b(?!\s*flatness)/i, row: /\b(small[\s-]signal gain|gain|s21)\b(?!\s*(?:flatness|variation|control))/i },
  { id: "gain_flatness", label: "Gain flatness", q: /\b(flatness|gain variation|ripple)\b/i, row: /\b(gain flatness|flatness|gain variation)\b/i },
  { id: "noise_figure", label: "Noise figure", q: /\b(noise figure|nf|noise)\b/i, row: /\b(noise figure|nf)\b/i },
  { id: "p1db", label: "Output P1dB", q: /\b(p1db|p-1db|1\s?db compression|compression point|linearity)\b/i, row: /\b(p1db|p-1db|1\s?db compression)\b/i },
  { id: "psat", label: "Saturated output power", q: /\b(psat|saturated|output power|pout|power output|watts?)\b/i, row: /\b(psat|saturat\w*|output power|pout)\b/i },
  { id: "ip3", label: "OIP3 / IIP3", q: /\b(oip3|iip3|ip3|toi|third[\s-]order|intercept|linearity)\b/i, row: /\b(oip3|iip3|ip3|third order|intercept)\b/i },
  { id: "pae", label: "PAE", q: /\b(pae|power[\s-]added|efficien\w*)\b/i, row: /\b(pae|power[\s-]added|efficien\w*)\b/i },
  { id: "input_return_loss", label: "Input return loss", q: /\b(input return loss|input rl|s11|return loss|vswr|match\w*)\b/i, row: /\b(input return loss|input rl|s11|irl)\b/i },
  { id: "output_return_loss", label: "Output return loss", q: /\b(output return loss|output rl|s22|return loss|vswr|match\w*)\b/i, row: /\b(output return loss|output rl|s22|orl)\b/i },
  { id: "vswr", label: "VSWR", q: /\bvswr\b/i, row: /\bvswr\b/i },
  { id: "isolation", label: "Isolation", q: /\b(isolation|reverse isolation|s12)\b/i, row: /\b(isolation|reverse isolation|s12)\b/i },
  { id: "insertion_loss", label: "Insertion loss", q: /\b(insertion loss|il|loss)\b/i, row: /\b(insertion loss|il)\b/i },
  { id: "attenuation", label: "Attenuation range / step / accuracy", q: /\b(attenuat\w*|step|lsb|bits?|accuracy)\b/i, row: /\b(attenuat\w*|step size|lsb|accuracy)\b/i },
  { id: "phase", label: "Phase shift / phase error", q: /\b(phase|degrees?|rms phase)\b(?!\s*noise)/i, row: /\b(phase (?:shift|range|error|accuracy)|rms phase|relative phase)\b/i },
  { id: "switching", label: "Switching speed", q: /\b(switching|speed|rise time|fall time|ton|toff)\b/i, row: /\b(switching (?:speed|time)|rise\w* time|fall\w* time|t\s?on|t\s?off)\b/i },
  { id: "conversion_loss", label: "Conversion loss / gain (mixer)", q: /\b(conversion (?:loss|gain)|mixer|lo drive|lo power)\b/i, row: /\b(conversion (?:loss|gain)|lo drive|lo power|lo[\s-]?rf|lo[\s-]?if|rf[\s-]?if)\b/i },
  { id: "harmonics", label: "Harmonic / fundamental suppression", q: /\b(harmonic|suppression|fundamental|multiplier)\b/i, row: /\b(harmonic|suppression|fundamental)\b/i },
  { id: "phase_noise", label: "Phase noise", q: /\bphase noise\b/i, row: /\bphase noise\b/i },
  { id: "tuning", label: "Tuning range / sensitivity", q: /\b(tuning|vtune|sensitivity|pushing|pulling)\b/i, row: /\b(tuning|vtune|sensitivity|pushing|pulling)\b/i },
  { id: "delay", label: "Delay range / accuracy", q: /\b(delay|true[\s-]time)\b/i, row: /\b(delay)\b/i },
  { id: "power_handling", label: "Input power / power handling", q: /\b(input power|max(?:imum)? input|power handling|limit(?:ing)? power|tolerance power|rf input|cw power|survival)\b/i, row: /\b(input power|rf input|power handling|limit(?:ing)? power|tolerance power|max(?:imum)? input)\b/i },
  { id: "supply_voltage", label: "Supply / bias voltage", q: /\b(supply|bias|vd|vdd|vg|vgg|drain voltage|gate voltage|voltage|control voltage)\b/i, row: /\b(supply voltage|drain (?:bias )?voltage|gate (?:bias )?voltage|v\s?dd?|v\s?gg?|control voltage|bias)\b/i },
  { id: "supply_current", label: "Supply / quiescent current", q: /\b(current|idd|idq|id|quiescent|consumption)\b/i, row: /\b(supply current|static current|drain current|quiescent|operating current|i\s?dd?q?|current)\b/i },
  { id: "power_dissipation", label: "Power dissipation / thermal resistance", q: /\b(dissipation|pdiss|thermal resistance|channel temperature|junction)\b/i, row: /\b(pdiss|dissipation|thermal resistance|channel temperature|junction)\b/i },
  { id: "operating_temp", label: "Operating temperature", q: /\b(operating temp\w*|temperature|ambient)\b/i, row: /\b(operating temp\w*|ambient)\b/i },
  { id: "storage_temp", label: "Storage temperature", q: /\bstorage\b/i, row: /\bstorage\b/i },
  { id: "dimensions", label: "Die / package size", q: /\b(dimensions?|size|die size|footprint|package|thickness)\b/i, row: /\b(die size|dimensions?|size|thickness)\b|\d\s*(?:mm|um|μm)?\s*[x×*]\s*\d+(?:\.\d+)?\s*(?:mm|um|μm)?\s*[x×*]\s*\d/i },
  { id: "esd", label: "ESD", q: /\besd\b/i, row: /\besd\b/i },
];

const MILLER_DEFAULT_COMPARISON = [
  "frequency_range", "gain", "gain_flatness", "noise_figure", "p1db", "psat", "ip3", "pae",
  "input_return_loss", "output_return_loss", "isolation", "insertion_loss", "attenuation", "phase",
  "supply_voltage", "supply_current", "dimensions",
];

/**
 * SEI / Stackpole (resistors, varistors, MLCC). Series tables are one row per
 * size ("RMCF0402 | 0.063 | 50 | 100 | 1 | ± 200 | 1 - 9.76 | 1 - 9.76") under
 * a header that names the columns, so most matches come from the header.
 */
export const SEI_SPEC_PARAMS = [
  { id: "power_rating", label: "Power rating", q: /\b(power|wattage|watts?|rating|rated)\b/i, row: /\bpower\b|\bwattage\b|\brated power\b/i },
  { id: "working_voltage", label: "Max. working voltage", q: /\b(working voltage|voltage rating|max(?:imum)? voltage|rated voltage|voltage)\b/i, row: /\bworking\s+voltage\b|\brated voltage\b|\bmax\.?\s*(?:working\s+)?voltage\b/i },
  { id: "overload_voltage", label: "Max. overload voltage", q: /\b(overload|surge voltage|pulse voltage|dielectric withstanding)\b/i, row: /\boverload\b|\bdielectric withstand/i },
  { id: "tcr", label: "TCR", q: /\b(tcr|temperature coefficient|ppm)\b/i, row: /\btcr\b|\btemperature coefficient\b|ppm\s*\/?\s*º?°?c/i },
  { id: "resistance_range", label: "Resistance range", q: /\b(resistance|ohmic|ohms?|values?|range|mΩ|kΩ|Ω)\b/i, row: /\bohmic\b|\bresistance\b|\bvalue range\b|Ω/i },
  { id: "tolerance", label: "Tolerance", q: /\btolerance|accuracy|±\s*\d|%\b/i, row: /\btolerance\b/i },
  { id: "jumper", label: "Jumper (0 Ω) ratings", q: /\b(jumper|zero[\s-]?ohm|0\s*Ω|0\s*ohm)\b/i, row: /\bjumper\b|\bzero ohm\b/i },
  { id: "derating", label: "Derating", q: /\bderat\w*|ambient|70\s*º?°?c\b/i, row: /\bderat\w*/i },
  { id: "operating_temp", label: "Operating temperature", q: /\b(operating temp\w*|temperature range|ambient)\b/i, row: /\boperating\b.*\btemp|\btemperature range\b/i },
  { id: "pulse", label: "Pulse / surge capability", q: /\b(pulse|surge|esd|anti[\s-]?surge|single pulse|energy)\b/i, row: /\bpulse\b|\bsurge\b|\besd\b|\benergy\b/i },
  { id: "current_rating", label: "Current rating", q: /\b(current|amps?|rated current)\b/i, row: /\bcurrent\b/i },
  { id: "varistor_voltage", label: "Varistor / clamping voltage", q: /\b(varistor voltage|breakdown voltage|clamping|clamp|v1ma|vc)\b/i, row: /\bvaristor voltage\b|\bclamping\b|\bv\s?1\s?ma\b|\bbreakdown\b/i },
  { id: "capacitance", label: "Capacitance / dielectric", q: /\b(capacitance|dielectric|c0g|x7r|x5r|np0|pf|nf|µf|uf)\b/i, row: /\bcapacitance\b|\bdielectric\b|\bc0g\b|\bx7r\b|\bx5r\b/i },
  { id: "dimensions", label: "Dimensions / land pattern", q: /\b(dimensions?|size|footprint|land pattern|length|width|height|thickness)\b/i, row: /\bdimensions?\b|\bland pattern\b|\bL\b.*\bW\b/i },
  { id: "noise", label: "Noise / stability", q: /\b(noise|stability|load life|drift)\b/i, row: /\bnoise\b|\bload life\b|\bstability\b|\bdrift\b/i },
  { id: "qualification", label: "Qualification (AEC-Q200)", q: /\b(aec|q200|automotive|qualification|reliability)\b/i, row: /\baec[\s-]?q200\b|\bqualif/i },
];
const SEI_DEFAULT_COMPARISON = ["power_rating", "working_voltage", "overload_voltage", "tcr", "resistance_range", "tolerance", "jumper", "operating_temp", "derating"];

/**
 * Littelfuse: semiconductor tables are "Symbol | Test conditions | Min | Typ |
 * Max | Unit" (VDSS, RDS(on), VGS(th) …); protection series tables are one row
 * per part (TVS VR / VBR / VC, fuse / PTC ratings), so rows match by symbol.
 */
export const LITTELFUSE_SPEC_PARAMS = [
  { id: "vds", label: "Drain-source / collector-emitter voltage", q: /\b(vdss|vds|bvdss|vces|vce|breakdown voltage|blocking voltage|drain[\s-]source voltage|collector[\s-]emitter voltage|voltage rating)\b/i, row: /\b(?:bv)?v\s?dss\b|\bv\s?ds\b|\bv\s?ces\b|\bv\s?drm\b|\bv\s?rrm\b/i },
  { id: "id", label: "Continuous / pulsed current", q: /\b(id25|id\b|ic25|ic\b|drain current|collector current|continuous current|idm|icm|forward current|if\(av\)|ifav|it\(rms\))\b/i, row: /\bi\s?d\s?(?:25|110|90|m)\b|\bi\s?c\s?(?:25|110|90|m)\b|\bi\s?d\b|\bi\s?f\s?\(?av|\bi\s?t\s?\(?rms|\bi\s?fsm\b|\bi\s?tsm\b/i },
  { id: "rds_on", label: "RDS(on)", q: /\b(rds\s?\(?on\)?|on[\s-]resistance|rdson)\b/i, row: /\br\s?ds\s?\(?on\)?/i },
  { id: "vgs_th", label: "Gate threshold voltage", q: /\b(vgs\s?\(?th\)?|vge\s?\(?th\)?|threshold)\b/i, row: /\bv\s?g[se]\s?\(?th\)?/i },
  { id: "vce_sat", label: "VCE(sat) / forward voltage", q: /\b(vce\s?\(?sat\)?|saturation|forward voltage|vf\b|vtm\b|on[\s-]state voltage)\b/i, row: /\bv\s?ce\s?\(?sat\)?|\bv\s?f\b|\bv\s?tm\b|\bv\s?sd\b/i },
  { id: "gate_charge", label: "Gate charge / capacitance", q: /\b(qg|gate charge|ciss|coss|crss|capacitance)\b/i, row: /\bq\s?g(?:s|d)?\b|\bc\s?(?:iss|oss|rss|ies|oes|res)\b/i },
  { id: "switching", label: "Switching times / energy", q: /\b(switching|td\(on\)|td\(off\)|rise time|fall time|eon|eoff|trr|reverse recovery)\b/i, row: /\bt\s?d\s?\(?(?:on|off)|\bt\s?[rf]\b|\be\s?(?:on|off|ts)\b|\bt\s?rr\b|\bq\s?rr\b/i },
  { id: "power", label: "Power dissipation / peak pulse power", q: /\b(pd|power dissipation|peak pulse power|ppp|pppm|watts?)\b/i, row: /\bp\s?d\b|\bp\s?tot\b|\bp\s?ppm?\b|\bpeak pulse power\b|\bpower dissipation\b/i },
  { id: "thermal", label: "Thermal resistance / junction temperature", q: /\b(thermal resistance|rth|rthjc|junction temperature|tj\b|tjm|tstg|storage)\b/i, row: /\br\s?th\s?(?:jc|ja|ch|cs)?\b|\bt\s?j\s?m?\b|\bt\s?stg\b/i },
  { id: "tvs", label: "TVS stand-off / breakdown / clamping voltage", q: /\b(stand[\s-]?off|vr\b|vrwm|vbr|breakdown|clamping|clamp|vc\b|ipp)\b/i, row: /\bv\s?r(?:wm)?\b|\bv\s?br\b|\bv\s?c\b|\bi\s?pp\b|\bclamping\b|\bstand[\s-]?off\b/i },
  { id: "fuse_rating", label: "Fuse / PTC current and voltage rating", q: /\b(ampere rating|current rating|voltage rating|hold current|trip current|ihold|itrip|time to trip|rated current)\b/i, row: /\bampere\b|\bi\s?hold\b|\bi\s?trip\b|\btime to trip\b|\bcurrent rating\b|\bvoltage rating\b/i },
  { id: "interrupting", label: "Interrupting rating / I²t", q: /\b(interrupting|breaking capacity|i2t|i²t|melting)\b/i, row: /\binterrupting\b|\bbreaking capacity\b|\bi\s?[2²]\s?t\b|\bmelting\b/i },
  { id: "leakage", label: "Leakage current", q: /\b(leakage|idss|ir\b|ices|igss)\b/i, row: /\bi\s?dss\b|\bi\s?ces\b|\bi\s?gss\b|\bi\s?ges\b|\bi\s?r\b|\bleakage\b/i },
  { id: "esd", label: "ESD / surge rating", q: /\b(esd|iec\s?61000|surge|8\/20|10\/1000)\b/i, row: /\besd\b|\b61000-4-[25]\b|\bsurge\b|\b8\/20\b|\b10\/1000\b/i },
  { id: "operating_temp", label: "Operating temperature", q: /\b(operating temp\w*|temperature range|ambient)\b/i, row: /\boperating\b.*\btemp|\btemperature range\b/i },
  { id: "package", label: "Package / dimensions", q: /\b(package|dimensions?|footprint|outline|to-?247|to-?220|sot|smc|smb|sma|qfn)\b/i, row: /\bpackage\b|\bdimensions?\b|\boutline\b/i },
  { id: "qualification", label: "Qualification (AEC-Q101 / AEC-Q200 / UL)", q: /\b(aec|q101|q200|automotive|ul\b|recogni[sz]ed|qualification)\b/i, row: /\baec[\s-]?q\d{3}\b|\bul\b|\brecogni[sz]ed\b|\bqualif/i },
];
const LITTELFUSE_DEFAULT_COMPARISON = ["vds", "id", "rds_on", "vgs_th", "vce_sat", "power", "tvs", "fuse_rating", "interrupting", "thermal", "package"];

/** Parameter families of the current RAG profile. */
export function specParamsFor(profile = currentRagProfile()) {
  return profile.id === "miller"
    ? MILLER_SPEC_PARAMS
    : profile.id === "sei"
    ? SEI_SPEC_PARAMS
    : profile.id === "littelfuse"
    ? LITTELFUSE_SPEC_PARAMS
    : AE_SPEC_PARAMS;
}
const defaultComparisonFor = (profile = currentRagProfile()) =>
  profile.id === "miller"
    ? MILLER_DEFAULT_COMPARISON
    : profile.id === "sei"
    ? SEI_DEFAULT_COMPARISON
    : profile.id === "littelfuse"
    ? LITTELFUSE_DEFAULT_COMPARISON
    : DEFAULT_COMPARISON;

// Comparisons that name no parameter ("compare A and B") get the core sheet.
const DEFAULT_COMPARISON = [
  "output_power", "output_voltage", "output_current", "input_voltage", "efficiency", "power_factor", "hold_up",
  "ripple_noise", "overload", "ovp", "short_circuit", "otp", "isolation", "operating_temp", "cooling", "dimensions", "weight", "safety", "mtbf",
  "accuracy", "measurement_range", "bandwidth",
];

const STOP = new Set(
  ("what which with between compare comparison versus difference differences about does have their there these those than " +
    "from into this that same give show tell need want list both each other model models series product products supply supplies " +
    "power advanced energy miller mmic die chip part parts datasheet data sheet spec specs specification specifications value values please also more better " +
    "best which should would could typical maximum minimum rated how much many does both time times rating ratings option options " +
    "variant variants including include across various condition conditions every each " +
    "version versions unit units type types feature features detail details information info explain tell").split(" ")
);

/** Parameter families the question asks about (+ ad-hoc query terms). */
export function detectAeSpecParams(query = "", { products = [], comparison = false } = {}) {
  let q = String(query || "");
  for (const p of products) q = q.replace(new RegExp(String(p).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), " ");
  const PARAMS = specParamsFor();
  const fams = PARAMS.filter((p) => p.q.test(q));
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
        (w) => !STOP.has(w) && !famWords.has(w) && !PARAMS.some((p) => p.q.test(w) || p.row.test(w))
      )
    ),
  ]
    .slice(0, asked.length ? 2 : 4)
    .map((w) => ({ id: `term:${w}`, label: w, q: new RegExp(`\\b${w}`, "i"), row: new RegExp(`\\b${w.replace(/-/g, "[\\s-]?")}`, "i"), adhoc: true }));
  if (!asked.length && comparison) {
    const core = defaultComparisonFor();
    return { params: [...PARAMS.filter((p) => core.includes(p.id)), ...adhoc], explicit: false };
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
const UNIT_VALUE = /\d\s*(?:%|mv|kv|v|ma|a|kw|w|ghz|khz|mhz|hz|ms|μs|us|ns|ps|s|°c|˚c|g|kg|lbs?|dbm|dbc|db[a]?|deg)(?![a-z])/i;
const RANGE_VALUE = /\d\s*(?:to|–|-)\s*\d/i;
const HEADER_WORD =
  /\b(model|part|parameter|description|symbol|min|typ|typical|max|unit|units|condition|conditions|nom|nominal|output|input|voltage|current|power|value|label|standard|connector|pin|assignment|type|series|dimensions?|number|range|ratings?|limits?|maximum|minimum|characteristics?|signal|function|notes?|frequency|ripple|efficiency)\b/i;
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

/**
 * Multi-band spec tables repeat the column names ("Parameters | Min. | Typ. |
 * Max. | Min. | Typ. | Max. | Units") and say which band each group is only in
 * the Frequency row ("Frequency | 1 | | 12 | 12 | | 22 | GHz"). Name each group
 * after its band ("Min. (1-12 GHz)") so a row reads
 * "Small Signal Gain; Min. (1-12 GHz)=15; …; Min. (12-22 GHz)=14.5" instead of
 * two indistinguishable "Min." values. Unchanged when no name repeats.
 */
export function labelRepeatedColumnGroups(header = [], lines = [], headerLine = 0) {
  const norm = (c) => String(c || "").toLowerCase().replace(/[^a-z]/g, "");
  const names = header.map(norm);
  const unitIdx = names.findIndex((n, k) => k > 0 && /^units?$/.test(n));
  const groups = [];
  let cur = [];
  for (let k = 1; k < header.length; k++) {
    if (k === unitIdx) continue;
    if (cur.some((j) => names[j] && names[j] === names[k])) {
      groups.push(cur);
      cur = [];
    }
    cur.push(k);
  }
  if (cur.length) groups.push(cur);
  if (groups.length < 2) return header;
  let freq = null;
  for (let j = headerLine + 1; j < lines.length && lines[j].includes("|"); j++) {
    const cells = lines[j].split("|").map((c) => c.trim());
    if (cells.length === header.length && /^(?:operating |rf |input |output )?frequency\b/i.test(cells[0])) {
      freq = cells;
      break;
    }
  }
  if (!freq) return header;
  const unit = (unitIdx > 0 && freq[unitIdx]) || "GHz";
  const out = [...header];
  for (const g of groups) {
    const vals = g.map((k) => freq[k]).filter((v) => v && v !== "-");
    const distinct = [...new Set(vals)];
    const band = distinct.length >= 2 ? `${distinct[0]}-${distinct[distinct.length - 1]}` : distinct[0];
    if (!band) continue;
    for (const k of g) out[k] = `${header[k]} (${band} ${unit})`;
  }
  return out;
}

/** Longest common prefix of strings, cut back to a word boundary. */
function commonPrefix(list = []) {
  if (list.length < 2) return "";
  let p = list[0];
  for (const s of list.slice(1)) {
    let i = 0;
    while (i < p.length && i < s.length && p[i] === s[i]) i++;
    p = p.slice(0, i);
    if (!p) return "";
  }
  const cut = p.search(/[\s-–:|][^\s-–:|]*$/);
  return cut > 0 && p.length < Math.min(...list.map((s) => s.length)) ? p.slice(0, cut + 1) : p;
}

/** Spec rows of one chunk: table rows ("Label | value") and short spec lines. */
export function specRowsFromChunk(text = "", { carryHeader = null, carryLabel = "" } = {}) {
  const out = [];
  const lines = String(text || "").split("\n");
  let header = "";
  // carryHeader / carryLabel: the table header and last row label of the previous
  // chunk of the same document — a table split across chunks keeps its columns.
  let prevLabel = carryLabel || "";
  let section = "";
  let colHeader = carryHeader; // header cells of the current table ("Model Number | Output Voltage | …")
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (!t) continue;
    if (i === 0 && /^\[.*\]$/.test(t)) {
      header = t;
      continue;
    }
    if (t.includes("|")) {
      let cells = raw.split("|").map((c) => c.trim());
      // Row-span sub-row whose label cell Docling dropped ("0.5 | ± 400 | 0.022 - 0.051"
      // under "CSR1206 | 0.5 | ± 200 | …"): one cell short of the header and starting
      // with a value → it continues the previous label.
      if (
        carryAware(colHeader) &&
        prevLabel &&
        cells.length === colHeader.length - 1 &&
        VALUE_CELL.test(String(cells[0] || "").replace(/\s+/g, ""))
      ) {
        cells = [prevLabel, ...cells];
      }
      const first = cells[0] || "";
      const filled = cells.filter(Boolean);
      // Header row: 3+ column names ("Model Number | Output Voltage | …",
      // "Parameter | Min | Typ | Max | Unit") and no value cell.
      // Docling joins multi-row headers ("… Ohmic Range (Ω) and Tolerance (2) - 1%"):
      // a row that starts with a key-column name ("Type/Code", "Part Number",
      // "Model", "Series") and names several columns is a header even when one
      // joined label carries a value-like token.
      const keyColumnHeader =
        filled.filter((c) => HEADER_WORD.test(c)).length >= 3 &&
        !filled.some((c) => VALUE_CELL.test(c.trim()) || c.trim() === "-") &&
        (/^(?:type\s*\/\s*code|type|part\s*(?:number|no\.?)?|model(?:\s*number)?|series|size(?:\s*code)?|code)\b/i.test(first) ||
          filled.reduce((n, c) => n + c.length, 0) / filled.length > 18);
      if (
        filled.length >= 3 &&
        (keyColumnHeader ||
          (!filled.map((c) => c.replace(/\([^)]*\)/g, " ").trim()).some((c) => VALUE_CELL.test(c) || UNIT_VALUE.test(c) || RANGE_VALUE.test(c) || c === "-") &&
            filled.filter((c) => HEADER_WORD.test(c)).length >= 2))
      ) {
        colHeader = cells.map((c) => c.replace(/(\S{3,}?)\1+/g, "$1")); // "LabelLabelLabel" (PDF overprint)
        // Docling prefixes every header cell with the table title
        // ("Electrical Specifications - RMCF - Power Rating (W) @ 70ºC"): drop it.
        const prefix = commonPrefix(colHeader.filter(Boolean));
        if (prefix.length >= 8 && colHeader.filter((c) => c.startsWith(prefix)).length >= 3) {
          colHeader = colHeader.map((c) => (c.startsWith(prefix) ? c.slice(prefix.length).replace(/^[\s-–:|]+/, "") : c));
        }
        colHeader = labelRepeatedColumnGroups(colHeader, lines, i);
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
  return { header, rows: out, lastHeader: colHeader, lastLabel: prevLabel };
}

/** Header carry / label-less sub-rows: Miller and SEI only (AE output unchanged). */
function carryAware(colHeader) {
  return Boolean(colHeader) && currentRagProfile().id !== "ae";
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
  const seiProfile = currentRagProfile().id === "sei";
  const productKey = keyOf(product);
  const carry = currentRagProfile().id !== "ae";
  // Document order, so a table continued in the next chunk inherits its header.
  const ordered = carry
    ? [...chunks].sort(
        (a, b) =>
          String(a.metadata?.documentId || "").localeCompare(String(b.metadata?.documentId || "")) ||
          Number(a.metadata?.chunkIndex ?? 0) - Number(b.metadata?.chunkIndex ?? 0)
      )
    : chunks;
  let carryDoc = "";
  let carryHeader = null;
  let carryLabel = "";
  for (const c of ordered) {
    const meta = c.metadata || {};
    const info = docInfo.get(meta.documentId) || {};
    if (meta.documentId !== carryDoc) {
      carryDoc = meta.documentId;
      carryHeader = null;
      carryLabel = "";
    }
    // Only a chunk that OPENS with a table row continues the previous table.
    const opensWithTable = carry && /^(?:\[[^\]\n]*\]\s*\n)?[^\n]*\|/.test(String(c.text || ""));
    const parsed = specRowsFromChunk(c.text, opensWithTable ? { carryHeader, carryLabel } : {});
    const { rows } = parsed;
    if (carry) {
      carryHeader = parsed.lastHeader;
      carryLabel = parsed.lastLabel;
    }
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
        // SEI size rows: a table row labelled with the asked part itself
        // ("RMCF0603 | 0.1 | 75 | …") belongs to it whatever the columns — also
        // when the table continues in a chunk without its header line.
        // A row under a header that names other columns (land pattern "A / B / C")
        // is not this parameter's row.
        const ownPartRow =
          seiProfile && r.table && productKey.length >= 4 && keyOf(r.label) === productKey && (!r.header || p.row.test(r.header) || p.row.test(r.text));
        const inLabel = ownPartRow || (at >= 0 && (r.table || at < 40));
        const inHeader = !inLabel && Boolean(r.header) && p.row.test(r.header);
        // Whole-row fallback only for table rows / short lines (prose mentions are noise).
        const inRow = !inLabel && !inHeader && (r.table || r.text.length <= 120) && p.row.test(r.text);
        if (!inLabel && !inHeader && !inRow) continue;
        // PMBus register maps repeat every parameter name ("MFR_EFFICIENCY_LL").
        if (/^[0-9A-F]{2}h$/i.test(r.label) || /\bMFR_|READ_|_LL\b|_HL\b/.test(r.text)) continue;
        // Figure captions / test-setup lines ("Figure 7: … Vin = 230Vac", "Loading: IO = 25A") are not specs.
        if (/^(?:figure|fig\.)\s*\d|^(?:vin|loading|load|ch\s*\d)\s*[:=]/i.test(r.label.trim())) continue;
        // Plot titles ("P-1dB vs. Frequency | Psat vs. Frequency") carry no value:
        // the only digits are inside parameter names.
        if (/\bvs\.?\s+[a-z]/i.test(r.text) && !/\d/.test(r.text.replace(/\b[PO]?-?1\s?dB\b|\bIP3\b|\bS(?:11|12|21|22)\b|\b[A-Z]{1,4}\d\b/gi, ""))) continue;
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
          ownPart: ownPartRow,
          ownPartHeader: ownPartRow && Boolean(r.header),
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
    // SEI: every row of the asked part (each TCR / range sub-row) is kept.
    // A header-less part row (table continued in the next chunk) counts only on a
    // page where a headed row of the same part matched this parameter — the
    // part's tape / land-pattern rows elsewhere are not its electrical rows.
    const headedPages = new Set(unique.filter((r) => r.ownPartHeader).map((r) => `${r.documentId}|${r.page}`));
    const ownPart = unique
      .filter((r) => r.ownPart && !variants.includes(r) && (r.ownPartHeader || headedPages.has(`${r.documentId}|${r.page}`)))
      .slice(0, 16);
    const rest = unique.filter((r) => !variants.includes(r) && !ownPart.includes(r)).slice(0, Math.max(0, perParam - ownPart.length));
    out.set(id, [...ownPart, ...rest, ...variants]);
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
    .replace(/\b(?:19|20)\d{2}\b/g, " ")
    // Phone numbers ("1-800-TEC-FUSE (1-800-832-3873)") and standard designations
    // ("UL 248-14", "IEC 61000-4-5", "MIL-STD-202 Method 107", "ISO 16750-3", "AEC-Q200")
    // are not spec values; checking them deleted whole sentences (support contact line).
    .replace(/(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b|\b1[\s.-]?8\d\d[\s.-][A-Z0-9]{3}[\s.-][A-Z0-9]{4}\b/g, " ")
    .replace(
      /\b(?:UL|cUL|IEC|EN|ISO|MIL[-\s]?STD|STD|SAE(?:\s*J)?|ANSI|IEEE|EIA|RS|NFPA|CSA(?:\s*C22\.2(?:\s*No\.?)?)?|AEC[-\s]?Q|JESD|IPC|NEMA|DIN|VDE|J)[\s-]*[A-Z]?\d+[A-Z]?(?:[.\-/]\d+[A-Z]?)*(?:\s*,?\s*(?:Method|Condition|No\.?|Part|Level|Class)\s*[A-Z]?\d*[A-Z-]*\d*)*/g,
      " "
    );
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

/**
 * Retrieved rows that belong to a product. Rows whose series IS the product
 * win; only without them the looser name match is used ("MML081" must not take
 * the MML081Q4A package datasheet's values; "CSV2000BP-3" still matches the
 * "CSV2000" series rows).
 */
function ownRows(product, rows = []) {
  const k = keyOf(product);
  if (!k) return [];
  const exact = (rows || []).filter((r) => keyOf(r.series) === k);
  if (exact.length) return exact;
  return (rows || []).filter((r) => {
    const who = keyOf(`${r.series || ""} ${r.docName || ""}`);
    return who.includes(k) || (r.series && k.includes(keyOf(r.series)) && keyOf(r.series).length >= 3);
  });
}

function productNumberSets(products, rows, specByProduct) {
  const map = new Map();
  for (const p of products) {
    const texts = [];
    for (const r of ownRows(p, rows)) texts.push(r.snippet || "");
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
    const texts = [];
    for (const r of ownRows(p, rows)) texts.push(...String(r.snippet || "").split("\n"));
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

/**
 * Some evidence line holds every condition number and at least one value number.
 * Paired statements ("280 A at 55 °C and 123 A at 100 °C") give one value per
 * condition, each on its own table row: then every condition must sit on a line
 * with one of the values, and every value on a line with one of the conditions.
 */
function coOccurs(lineSets, cond, nums) {
  if (lineSets.some((s) => cond.every((c) => s.has(c)) && nums.some((n) => s.has(n)))) return true;
  if (cond.length < 2 || nums.length < 2) return false;
  return (
    cond.every((c) => lineSets.some((s) => s.has(c) && nums.some((n) => s.has(n)))) &&
    nums.every((n) => lineSets.some((s) => s.has(n) && cond.some((c) => s.has(c))))
  );
}

function productsNamedIn(text, products) {
  const k = keyOf(text);
  // Most specific first: a "MML081Q4A" row names MML081Q4A, not its die MML081.
  return products.filter((p) => keyOf(p).length >= 3 && k.includes(keyOf(p))).sort((a, b) => keyOf(b).length - keyOf(a).length);
}

/**
 * Remove answer values that are not in the evidence.
 * @returns {{ text: string, removed: Array<{ value: string, reason: string, where: string }> }}
 */

// Temperatures (°C) as their own set: "150" may be in the documents as "150 seconds",
// which must not ground "-55 °C to +150 °C" (SEI RGC eval: real range -55 to 155 °C).
const TEMP_RANGE_RE = /([-+−]?\d+(?:\.\d+)?)\s*(?:[°º]\s*C)?\s*(?:to|~|…|–|-)\s*([-+−]?\d+(?:\.\d+)?)\s*[°º]\s*C/g;
const TEMP_ONE_RE = /([-+−]?\d+(?:\.\d+)?)\s*[°º]\s*C/g;
const tempKey = (v) => String(Number(String(v).replace("−", "-").replace(/^\+/, "")));
export function temperatureValues(text = "") {
  const out = new Set();
  const t = String(text || "");
  for (const m of t.matchAll(TEMP_RANGE_RE)) { out.add(tempKey(m[1])); out.add(tempKey(m[2])); }
  for (const m of t.matchAll(TEMP_ONE_RE)) out.add(tempKey(m[1]));
  return out;
}

export function verifyAeAnswerGrounding(answer = "", { evidenceText = "", rows = [], products = [], specByProduct = null, question = "", undocumentedFeature = false, trustedText = "" } = {}) {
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
  // Numbers that are part of a model / document name are not asked conditions:
  // "specifications of NGB250-01.19.23" (the datasheet file name) made "1.19" a
  // condition and the opening "250 W / 175 W" sentence was removed.
  const conditionText = String(question || "")
    .replace(/\b[A-Za-z]{2,8}-?\d{2,6}[A-Za-z0-9]*(?:[-/.][A-Za-z0-9]{1,8})*\b/g, " ")
    .replace(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g, " ");
  const askedNums = numbersIn(conditionText);
  // Competitor cross reference: the competitor's own values (12 V, 150 W …) appear next to an
  // AE product in every comparison sentence / row — they are not "another AE product's" numbers.
  const trusted = numbersIn(trustedText);
  const allTemps = temperatureValues([evidenceText, question, ...(rows || []).map((r) => r.snippet || "")].join("\n"));
  const badTemps = (u) => [...temperatureValues(u)].filter((v) => !allTemps.has(v));
  // Numbers inside model names ("a 300 W class supply" for LCM300) pass the
  // all-evidence check, but NOT a product's own table cells.
  for (const m of `${question} ${products.join(" ")}`.matchAll(/\d+(?:\.\d+)?/g)) all.add(String(Number(m[0])));
  const perProduct = products.length ? productNumberSets(products, rows, specByProduct) : new Map();
  const perProductLines = products.length ? productEvidenceLines(products, rows, specByProduct) : new Map();
  const askedConds = detectAeConditions(question);
  // Numbers that act as an asked CONDITION. AE: every number of the question
  // ("at 50% load"). RF parts: a frequency band in the question ("LNA for 2-18
  // GHz") is a selection range, not a test condition — gain / NF / band live in
  // different table rows, so co-occurrence would drop correct values. Only
  // real conditions (temperature, voltage, load) count there.
  // SEI: size codes ("0603", "2512") are part identities, not conditions — same rule.
  const condNums = currentRagProfile().id !== "ae" ? new Set(askedConds.map((c) => c.num).filter(Boolean)) : askedNums;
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
        if (!nums.length && !badTemps(cell).length) return cell;
        // Product columns, or (transposed table) the product named in the row label.
        const owner = tableCols[i] || (i > 0 && !tableCols.some(Boolean) ? productsNamedIn(cells[0], products).at(0) || null : null);
        const ownSet = owner ? perProduct.get(owner) : null;
        const bad = nums.filter((n) => (ownSet && ownSet.size && !trusted.has(n) ? !ownSet.has(n) : !all.has(n)));
        bad.push(...badTemps(cell).map((v) => `${v} °C`));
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
      const cond = checkedNumbers(u).filter((n) => condNums.has(n));
      if (cond.length && nums.length && !NEGATION.test(u) && !coOccurs(evidenceLines, cond, nums)) {
        removed.push({ value: nums.join(", "), reason: `not documented at the asked condition (${cond.join(", ")})`, where: u.trim().slice(0, 80) });
        return false;
      }
      if (!nums.length && !badTemps(u).length) return true;
      const bad = [...nums.filter((n) => !all.has(n)), ...badTemps(u).map((v) => `${v} °C`)];
      if (bad.length) {
        removed.push({ value: bad.join(", "), reason: "not in retrieved documents", where: u.trim().slice(0, 80) });
        return false;
      }
      // A unit about exactly one product must use that product's numbers.
      const named = products.length >= 2 ? productsNamedIn(u, products) : [];
      if (named.length === 1) {
        const own = perProduct.get(named[0]);
        const cross = own && own.size ? nums.filter((n) => !own.has(n) && !trusted.has(n) && [...perProduct.entries()].some(([p, s]) => p !== named[0] && s.has(n))) : [];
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
  // The note reads like an internal tool to users — opt-in only (AE_GROUNDING_NOTE=1);
  // what was removed is logged by the caller ("[AE grounding]").
  if (removed.length && /^(1|true|on|yes)$/i.test(String(process.env.AE_GROUNDING_NOTE ?? "").trim())) {
    result += `\n\n> Grounding check: ${removed.length} value${removed.length > 1 ? "s" : ""} not supported by the retrieved ${currentRagProfile().brand} documents ${removed.length > 1 ? "were" : "was"} removed.`;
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
    const rows = await loadDocumentRowsMilvus(need, { target: currentRagProfile().milvusTarget });
    const by = new Map(need.map((id) => [id, []]));
    for (const r of rows) by.get(r.metadata?.documentId)?.push(r);
    for (const [id, list] of by) docCache.set(id, { at: now, rows: list });
    if (docCache.size > 60) for (const [k, v] of docCache) if (now - v.at > DOC_CACHE_MS || docCache.size > 60) docCache.delete(k);
  }
  return ids.flatMap((id) => docCache.get(id)?.rows || []);
}


/**
 * Model rows: table lines that name the exact model ("TR30", not "TR300" / "TR30H"),
 * with the table header. Some extracted tables merge cells ("± 200 TR30 TO-220 30
 * 2.25 420"), so the parameter matcher misses the model's own values; the writer
 * gets the raw line and the header order instead (SEI TR comparison eval, 2026-11-25).
 * Only for a model that is not itself the series name.
 */
const MODEL_ROW_PARAM = { id: "model_row", label: "Model row (values in the order of the table header)", adhoc: true };
function modelRowsFor(chunks = [], product = "", docInfo = new Map()) {
  const name = String(product || "").trim();
  if (!/\d/.test(name) || name.length < 3) return [];
  const series = aeDocumentsForModel(name).docs.map((d) => keyOf(d.series));
  if (series.includes(keyOf(name))) return [];
  const esc = name.replace(/[.*+?^${}()|[\]\\/-]/g, (c) => "\\" + c);
  const re = new RegExp(`(?:^|[^A-Za-z0-9])${esc}(?![A-Za-z0-9])`, "i");
  const out = [];
  const seen = new Set();
  // Document order, so a table split over two chunks keeps its header.
  const ordered = [...chunks].sort(
    (a, b) =>
      String(a.metadata?.documentId || "").localeCompare(String(b.metadata?.documentId || "")) ||
      Number(a.metadata?.chunkIndex ?? 0) - Number(b.metadata?.chunkIndex ?? 0)
  );
  let header = "";
  let doc = "";
  for (const c of ordered) {
    const meta = c.metadata || {};
    if (meta.documentId !== doc) {
      doc = meta.documentId;
      header = "";
    }
    const lines = String(c.text || "").split("\n");
    for (const line of lines) {
      const t = line.trim();
      if (/^\[[^\]]*\]$/.test(t)) continue; // chunk title line "[TR datasheet | … | p. 1]"
      if (/\|/.test(t) && (t.match(/[A-Za-z]{3,}/g) || []).length >= 4 && !re.test(t)) header = t;
      if (!re.test(t) || !/\d/.test(t.replace(re, " "))) continue;
      // Header rows that only list the models ("Type Code | TR30 | TR35 | …") carry no value.
      if ((t.match(/[A-Z]{2,}\d+[A-Z]?/g) || []).length >= 3 && !/\d\s*(?:W|V|%|Ω|ppm)/.test(t)) continue;
      const text = header && /\|/.test(t) ? `${t}   [table header: ${header.slice(0, 420)}]` : t;
      const k = keyOf(t);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ param: MODEL_ROW_PARAM.id, label: name, text, variant: "", documentId: meta.documentId || "", doc: docInfo.get(meta.documentId)?.title || name, page: pageOf(meta), score: 2, strong: true });
      if (out.length >= 4) return out;
    }
  }
  return out;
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
  const maxProducts = Number(profileEnv("SPEC_MAX_PRODUCTS", currentRagProfile().id === "sei" ? 5 : 3)) || 3;
  const list = [...new Set(products.map((p) => String(p || "").trim()).filter(Boolean))].slice(0, maxProducts);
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
      const own = modelRowsFor(chunks, product, docInfo);
      if (own.length) rows.set(MODEL_ROW_PARAM.id, own);
      out.set(product, { docs, rows, conflicts: findConflicts(rows) });
    }
    return out;
  })();
  try {
    const map = await Promise.race([work, new Promise((_, rej) => setTimeout(() => rej(new Error(`spec rows timeout after ${timeoutMs} ms`)), timeoutMs))]);
    const counts = Object.fromEntries([...map].map(([p, v]) => [p, [...v.rows.values()].reduce((s, l) => s + l.length, 0)]));
    console.info(`[${currentRagProfile().logTag} spec rows] ` + JSON.stringify({ products: list, params: params.map((p) => p.id), rows: counts, ms: Date.now() - t0 }));
    const withModel = [...map.values()].some((v) => v.rows.get(MODEL_ROW_PARAM.id)?.length) ? [MODEL_ROW_PARAM, ...params] : params;
    return { params: withModel, explicit, products: map, conditions: detectAeConditions(query) };
  } catch (err) {
    console.warn(`[${currentRagProfile().logTag} spec rows] failed:`, err?.message || err);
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
  // SEI size rows: a TCR is only meaningful with its resistance range and
  // tolerance columns (and power with its voltages) — keep the whole row.
  if (currentRagProfile().id === "sei") return text;
  const prefix = (text.match(/^\[[^\]]+\]\s*/) || [""])[0];
  const body = text.slice(prefix.length);
  const parts = body.split("; ");
  if (parts.length < 4 || !p?.row) return text;
  const keep = parts.filter((seg, i) => i === 0 || (seg.includes("=") && p.row.test(seg.split("=")[0])));
  return keep.length > 1 ? `${prefix}${keep.join("; ")}` : text;
}

export const _test = { labelNamesForeignModel, checkedNumbers };

// ── empty-cell pruning ─────────────────────────────────────────────────────
// A table cell that only says the value is unknown ("—", "not stated" — also what the
// grounding check above leaves behind, "Not verified", "Not specified …"). The Agent API
// answer simply leaves such a value out; so do we: a spec-per-row table drops the row,
// a model-per-row table drops the column. A row whose parameter the user asked about is
// kept and says once that the datasheet does not list it.
// "Not published" is NOT blank: the product finder's server table uses it on purpose.
// "not stated" / "does not explicitly list" / "not explicitly specified in the datasheet"
const UNKNOWN = String.raw`not\s+(?:explicitly\s+|clearly\s+)?(?:stated|verified|specified|listed|given|documented|found|provided|confirmed|shown|mentioned|available\s+in|(?<=explicitly\s+)(?:list|state|specify|mention)s?)`;
const BLANK_CELL = new RegExp(String.raw`^(?:[-–—]+|n\/?a|tbd|\?|unknown|none listed|${UNKNOWN}\b.*)$`, "i");
// ", connector not stated" / "(depth not explicitly stated)" inside an otherwise useful cell
const UNKNOWN_FRAGMENT = new RegExp(String.raw`\s*(?:[,;]\s*|\()[^,;()|]*?\b${UNKNOWN}\b[^,;()|]*\)?`, "gi");
const GUESS_FRAGMENT = /\s*(?:[,;]\s*|\()\s*(?:typical(?:ly)?|industry[- ]standard|approx\.?|approximately|~)[^,;()|]*\)?(?=\s*(?:[,;]|$))/gi;
const SPEC_HEADER = /^(?:spec(?:ification)?s?|parameters?|features?|attributes?|items?|characteristics?|property|properties|rating|metric|criteri(?:on|a))$/i;

export function isBlankCell(cell = "") {
  const c = String(cell).replace(/[*_`]/g, "").trim();
  return !c || BLANK_CELL.test(c);
}

function scrubCell(cell = "") {
  const c = String(cell);
  if (isBlankCell(c)) return c;
  const out = c.replace(UNKNOWN_FRAGMENT, "").replace(GUESS_FRAGMENT, "").replace(/^\s*[,;]\s*/, "").trim();
  // a value only half known ("185 x 73.5 x not explicitly stated") is not a value
  return !out || new RegExp(UNKNOWN, "i").test(out) ? "—" : out;
}

export function pruneUnknownTableCells(text = "", question = "") {
  const lines = String(text || "").split("\n");
  const asked = new Set((String(question).toLowerCase().match(/[a-z]{4,}/g) || []).filter((w) => !["give", "find", "cross", "alternative", "equivalent", "replacement", "what", "which", "with", "from", "that", "this", "part"].includes(w)));
  const askedRow = (label) => (String(label).toLowerCase().match(/[a-z]{4,}/g) || []).some((w) => asked.has(w));
  const split = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  const join = (cells) => `| ${cells.join(" | ")} |`;
  const out = [];
  let removed = 0;
  for (let i = 0; i < lines.length; i++) {
    const isRow = (l) => /^\s*\|.*\|\s*$/.test(l || "");
    if (!(isRow(lines[i]) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || ""))) {
      const prose = scrubProseLine(lines[i], askedRow);
      if (prose === null) removed++;
      else out.push(prose);
      continue;
    }
    // table: header, separator, body
    let j = i + 2;
    while (j < lines.length && isRow(lines[j])) j++;
    const header = split(lines[i]);
    const sep = split(lines[i + 1]);
    let body = lines.slice(i + 2, j).map(split).map((cells) => cells.map((c, k) => (k === 0 ? c : scrubCell(c))));
    const specRows = SPEC_HEADER.test(header[0].replace(/[*_]/g, "")) || header.length === 2;
    let cols = header.map((_, k) => k);
    if (specRows) {
      body = body.filter((cells) => {
        const blank = cells.slice(1).some(isBlankCell);
        if (!blank) return true;
        if (askedRow(cells[0])) {
          for (let k = 1; k < cells.length; k++) if (isBlankCell(cells[k])) cells[k] = "Not listed in the datasheet";
          return true;
        }
        removed++;
        return false;
      });
    } else {
      // model-per-row: drop a value column that is blank in any row (never the first column)
      cols = cols.filter((k) => k === 0 || !body.some((cells) => isBlankCell(cells[k])) || askedRow(header[k]));
      removed += header.length - cols.length;
      for (const cells of body) for (const k of cols) if (isBlankCell(cells[k])) cells[k] = "Not listed in the datasheet";
    }
    if (body.length && cols.length >= 2) {
      out.push(join(cols.map((k) => header[k])), join(cols.map((k) => sep[k] || "---")), ...body.map((cells) => join(cols.map((k) => cells[k] ?? ""))));
    }
    i = j - 1;
  }
  // A heading whose content was all dropped ("## Alternatives" followed straight by the
  // bottom line / next heading) goes too.
  const kept = out.filter((line, k) => {
    if (!/^\s*#{1,6}\s/.test(line)) return true;
    let j = k + 1;
    while (j < out.length && !out[j].trim()) j++;
    return !(j >= out.length || /^\s*#{1,6}\s/.test(out[j]) || /^\s*\*\*bottom line/i.test(out[j]));
  });
  return { text: kept.join("\n").replace(/\n{3,}/g, "\n\n"), removed: removed + out.length - kept.length };
}

/**
 * Prose / bullet line: drop the sentences (bullets: the "; " clauses) that only say a value
 * is not stated ("connector details not stated", "efficiency is not explicitly stated in the
 * datasheet") unless the user asked about that parameter. → null when nothing is left.
 */
function scrubProseLine(line = "", askedRow = () => false) {
  const unknown = new RegExp(String.raw`\b${UNKNOWN}\b`, "i");
  if (!unknown.test(line) || /^\s*#{1,6}\s/.test(line)) return line;
  const bullet = line.match(/^(\s*(?:[-*•]|\d+[.)])\s+(?:\*\*[^*]+\*\*:?\s*)?)([\s\S]*)$/);
  const head = bullet ? bullet[1] : "";
  const body = bullet ? bullet[2] : line;
  const parts = body.split(bullet ? /(?<=[.;!?])\s+/ : /(?<=[.!?])\s+(?=[A-Z*(])/);
  // a sentence carrying the bold verdict ("**functional cross, not a drop-in**") stays
  const kept = parts.filter((p) => !unknown.test(p) || askedRow(p) || (!bullet && p.includes("**")));
  if (kept.length === parts.length) return line;
  const rest = kept.join(" ").replace(/[;,]\s*$/, ".").trim();
  if (!rest) return null;
  return `${head}${rest}`;
}
