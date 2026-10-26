/**
 * Deterministic gate for genuinely under-specified technical questions.
 *
 * Bug this fixes: a user asking a generic lifecycle/help question with NO part
 * number, category, manufacturer, or parametric spec (e.g. "Our component
 * manufacturer has discontinued a part we still need. Can Rochester help?")
 * could still pick up stray catalogue rows from a weak fallback search term,
 * and because MISSING_PRODUCT_BLOCK only skips the clarifying question when
 * ANY catalogue rows are present (not when they are actually relevant), Groq
 * would synthesize a confident technical table for parts that have nothing to
 * do with the question (e.g. random SRAM / SCR rows for a vague "a part we
 * need" message).
 *
 * This is a DETERMINISTIC short-circuit (no LLM call), following the same
 * pattern as buildRochesterFulfillmentAnswer / buildRochesterCompliancePolicyAnswer
 * in rochesterDeterministicAnswers.js — it must run and win BEFORE any Groq
 * synthesis happens, so no hallucinated table can ever reach the user.
 */
import { extractPartCandidates, extractRequestedCatalogPart } from "./partNumbers.js";

/** Same category/discovery vocabulary used by the catalogue's own parametric search trigger. */
const CATEGORY_KEYWORD_RE =
  /\b(regulator|ldo|linear|buck|boost|converter|mosfet|transistor|diode|capacitor|resistor|inductor|sensor|adc|dac|fpga|mcu|microcontroller|memory|dram|sram|flash|eeprom|op\s*amp|amplifier|driver|supervisor|reset|clock|oscillator|filter|switch|relay|connector|crystal|led|igbt|sic|gan|rf|wifi|bluetooth|ethernet|phy|transceiver|surface[- ]?mount|smd|sot[- ]?\d|soic|msop|qfn|dfn|bga|wlcsp|package|thyristor|scr|triac|rectifier|optocoupler|zener)\b/i;

const MANUFACTURER_NAME_RE =
  /\b(texas\s+instruments|\bti\b|renesas|analog\s+devices|\badi\b|fairchild|stmicro(?:electronics)?|st\s+micro|nxp|microchip|infineon|on\s*semi|onsemi|ibm|maxim|vishay|rohm|toshiba|diodes\s+inc|broadcom|qorvo|skyworks|maxlinear)\b/i;

const PARAMETRIC_SPEC_RE = /\b\d+(?:\.\d+)?\s*v\b/i;
const CURRENT_FREQ_SPEC_RE = /\b\d+(?:\.\d+)?\s*(ma|a|ua|µa|mhz|ghz|khz)\b/i;

/** Phrasing that signals the user wants product help (vs. a pure company/policy question). */
const SEEKS_PRODUCT_HELP_RE =
  /\b(help|find|recommend|suggest|need|needed|needs|looking for|alternative|replacement|substitute|discontinued|discontinuing|obsolete|obsolescence|eol|end[- ]of[- ]life|nrnd|still\s+need|source|sourcing|can\s+you|can\s+rochester|do\s+you\s+(?:have|carry|stock))\b/i;

/** Phrasing explicit enough that it should still go through the normal pipeline even without a hard signal. */
const EXPLICIT_CATALOGUE_OVERVIEW_RE =
  /\b(tls360|authorized distribution|as6496|exol|extension[- ]of[- ]life|licensed manufactur)\b/i;

function hasOpn(userQuery = "") {
  return Boolean(
    extractRequestedCatalogPart(userQuery) || extractPartCandidates(userQuery, { max: 1 })[0]
  );
}

function hasAnyTechnicalSignal(userQuery = "", conversationState = null) {
  const q = String(userQuery || "");
  if (hasOpn(q)) return true;
  if (CATEGORY_KEYWORD_RE.test(q)) return true;
  if (MANUFACTURER_NAME_RE.test(q)) return true;
  if (PARAMETRIC_SPEC_RE.test(q) || CURRENT_FREQ_SPEC_RE.test(q)) return true;
  if (conversationState?.partNumbers?.length) return true;
  if (conversationState?.threadPartHistory?.length) return true;
  return false;
}

/**
 * True when the user is asking for product help / a replacement / lifecycle
 * assistance but has given us nothing a catalogue search could reasonably
 * key off (no OPN, no category, no manufacturer, no spec, no active thread
 * part). In that state any catalogue rows a fallback search returns are
 * noise, not evidence, and must not be presented as a technical match.
 */
export function isRochesterUnderSpecifiedTechnicalQuery(userQuery = "", conversationState = null) {
  const q = String(userQuery || "").trim();
  if (!q || q.length > 400) return false;
  if (EXPLICIT_CATALOGUE_OVERVIEW_RE.test(q)) return false;
  if (!SEEKS_PRODUCT_HELP_RE.test(q)) return false;
  if (hasAnyTechnicalSignal(q, conversationState)) return false;
  return true;
}

export function buildRochesterClarifyUnspecifiedAnswer() {
  return (
    "I can help with that, but I need a bit more to search Rochester's catalogue accurately — right now there's no part number, category, or manufacturer in your message for me to match against.\n\n" +
    "Please share whichever of these you have:\n" +
    "- The exact manufacturer part number (MPN/OPN) of the discontinued part, or\n" +
    "- If you don't have the MPN, the product category (e.g. MOSFET, LDO regulator, MCU), the original manufacturer, and the key electrical specs (voltage, current, package) it needs to meet\n\n" +
    "With either of those, I can check whether Rochester stocks the original part, offers a licensed-manufactured replacement, or has a verified functional alternative."
  );
}
