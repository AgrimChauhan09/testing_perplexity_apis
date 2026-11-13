/**
 * Device category from datasheet TEXT, not from MPN prefixes.
 *
 * Parametric discovery used manufacturer prefix lists ("TPS|TLV → LDO",
 * "OPA → op amp", "only STM32/MSP are MCUs", "ADS|BQ|STM32 are never LDOs"),
 * tuned to a 13-PDF test pack. That fails for every other manufacturer and
 * family. A datasheet states what the device is; these lexicons read that.
 */

export const CATEGORY_LEXICON = {
  linear_ldo: /\b(?:ldo|low[- ]?dropout|linear (?:voltage )?regulators?|dropout voltage|fixed[- ]output (?:voltage )?regulators?)\b/gi,
  discrete_mosfet: /\b(?:mosfets?|r\s*ds\s*\(?on\)?|drain[- ]to[- ]source|drain[- ]source|gate[- ]source|n-channel|p-channel|trench(?:fet)?)\b/gi,
  microcontroller: /\b(?:microcontrollers?|mcus?|cortex-m\d\+?|flash (?:program )?memory|cpu core|risc cpu|instruction set|nvic|bootloader)\b/gi,
  op_amp: /\b(?:op(?:erational)?[- ]?amp(?:lifier)?s?|gain[- ]bandwidth|slew rate|input offset voltage|rail-to-rail (?:input|output)|zero[- ]drift|common[- ]mode rejection)\b/gi,
  // Competing classes. They are never "requested" by the extractor today, but
  // their datasheets share terms with the classes above (an ADC front end lists
  // PGA offset / bandwidth / slew rate like an op amp), so the class has to be
  // decided by which vocabulary DOMINATES, not by "any op-amp term present".
  adc: /\b(?:analog[- ]to[- ]digital converters?|(?:delta|sigma)[- ]sigma|ΔΣ|[kmg]?sps|data rates?|effective number of bits|enob|integral nonlinearity|analog front[- ]end|afe)\b/gi,
  dac: /\b(?:digital[- ]to[- ]analog converters?|dacs?)\b/gi,
  comparator: /\b(?:comparators?)\b/gi,
  battery_charger: /\b(?:battery chargers?|chargers?|charge (?:current|termination|controller)|li-?ion|li-?polymer|cell charg\w*|battery (?:management|monitors?|packs?|protection)|cell balancing|fuel gauges?)\b/gi,
  switching_regulator: /\b(?:buck|boost|step[- ](?:down|up) (?:converters?|regulators?)|switch(?:ing|ed)?[- ]mode|dc[- ](?:to[- ])?dc converters?|pwm controllers?|switching regulators?)\b/gi,
  voltage_reference: /\b(?:voltage references?|shunt references?|reference voltage tolerance)\b/gi,
};

/** Another class "dominates" when its terms outnumber the requested ones this much. */
const DOMINANCE_RATIO = 2;
const DOMINANCE_MIN = 6;

/** Map requirement shapes ({product_category, require_ldo} / camelCase) to a lexicon key. */
export function requestedCategory(requirements = {}) {
  const cat = requirements.product_category ?? requirements.productCategory ?? null;
  if (cat && CATEGORY_LEXICON[cat]) return cat;
  if (requirements.require_ldo ?? requirements.requireLdo) return "linear_ldo";
  return null;
}

/**
 * @returns {{ category: string|null, own: number, other: number, otherCategory: string|null }}
 *   own   = mentions of the requested category's terms
 *   other = mentions of the strongest OTHER category's terms
 */
export function categoryEvidence(text = "", requirements = {}) {
  const category = requestedCategory(requirements);
  const blob = String(text || "");
  const counts = {};
  for (const [cat, re] of Object.entries(CATEGORY_LEXICON)) counts[cat] = (blob.match(re) || []).length;
  let otherCategory = null;
  let other = 0;
  for (const [cat, n] of Object.entries(counts)) {
    if (cat !== category && n > other) {
      other = n;
      otherCategory = cat;
    }
  }
  return { category, own: category ? counts[category] : 0, other, otherCategory };
}

/**
 * True when the evidence clearly describes a DIFFERENT device class than the
 * one requested (e.g. an ADC datasheet for an LDO search): no requested-class
 * terms at all while another class is clearly mentioned.
 */
export function evidenceIsOtherCategory(text = "", requirements = {}) {
  const ev = categoryEvidence(text, requirements);
  if (!ev.category || !String(text || "").trim()) return false;
  if (ev.own === 0 && ev.other >= 1) return true;
  return ev.other >= DOMINANCE_MIN && ev.other >= ev.own * DOMINANCE_RATIO;
}

/**
 * For a datasheet's IDENTITY text (title / page-1 features & description):
 * the device is whatever class that text talks about most. An MCU whose
 * feature list includes "2 operational amplifiers" is still an MCU, so it is
 * not an op-amp candidate. Stricter than evidenceIsOtherCategory, which is
 * meant for arbitrary query-hit chunks.
 */
export function identityIsOtherCategory(text = "", requirements = {}) {
  const ev = categoryEvidence(text, requirements);
  if (!ev.category || !String(text || "").trim()) return false;
  if (ev.own === 0) return ev.other >= 1;
  return ev.other >= 2 && ev.other > ev.own;
}

/**
 * Identity text that names NO known class at all (a logic buffer / line driver
 * page, or a reference-manual cover with only addresses). Not decisive on its
 * own — the caller checks the query-hit evidence too.
 */
export function identityIsInconclusive(text = "", requirements = {}) {
  const ev = categoryEvidence(text, requirements);
  return Boolean(ev.category) && ev.own === 0 && ev.other === 0;
}

/** Human-readable class names used in validation messages. */
export const CATEGORY_LABEL = {
  linear_ldo: "linear-regulator / LDO",
  discrete_mosfet: "MOSFET",
  microcontroller: "microcontroller",
  op_amp: "operational-amplifier",
  adc: "analog-to-digital converter",
  dac: "digital-to-analog converter",
  comparator: "comparator",
  voltage_reference: "voltage reference",
};

/**
 * Tokens that look part-like but are measurements, literature numbers or
 * document ids ("M400ns", "500MA", "SLVS123", "DocID022799", "DS11585").
 */
export function isMeasurementOrDocToken(token = "") {
  const t = String(token || "").replace(/[-\s/]/g, "");
  if (!t) return true;
  if (/^[A-Z]?\d+(?:\.\d+)?(?:ns|us|µs|ms|ps|mv|ma|ua|na|mhz|khz|ghz|hz|v|a|w|mw|kb|mb|pf|nf|uf|ohms?|°?c|k)$/i.test(t)) return true;
  // Manufacturer literature / document numbers.
  if (/^S[A-Z]{3}\d{3}[A-Z]?$/i.test(t)) return true; // TI literature numbers (SLVS123A)
  if (/^(?:docid|ds|an|um|rm|es|tn)\d{4,}$/i.test(t)) return true; // ST / generic doc ids
  if (/^en\.?dm\d+$/i.test(t)) return true;
  // Package outline codes ("SOT-23", "SOIC8", "TO-220AB", "LQFP100", "QFN32").
  if (/^(?:sot|sod|soic|so|tssop|ssop|msop|qfn|vqfn|dfn|wson|vson|son|lqfp|tqfp|qfp|bga|fbga|lga|dip|pdip|to|dpak|d2pak|sc|lfpak|plcc|wlcsp|csp)\d{1,4}[a-z]{0,3}$/i.test(t)) return true;
  return false;
}
