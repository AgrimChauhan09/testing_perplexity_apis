/**
 * Conversation-scoped technical constraints for Rochester retrieval and validation.
 * Follow-ups merge new limits onto prior turns; they do not discard earlier filters
 * unless the user explicitly replaces them.
 */
import { sliceMessagesForActiveTopicWindow } from "../shared/conversationContext.js";
import { extractPartCandidates, extractRequestedCatalogPart, isPartLikeToken } from "../shared/partNumbers.js";
import { extractOutputVoltageHint } from "../catalog/rochesterCatalogFilters.js";
import { productListCountFromQuery } from "../commerce/rochesterCommerceIntent.js";

const REPLACE_PRIOR_RE =
  /\b(instead|rather than|forget|ignore|drop|without|no longer|not the|switch to|change to|replace)\b/i;

const PRODUCT_TYPE_RE =
  /\b(ldo|linear regulator|low[- ]?dropout|regulator|mosfet|fet|mcu|microcontroller|memory|sram|flash|eeprom|op[- ]?amp|operational amplifier|sensor|adc|dac|diode|transistor|igbt|gan|timer|clock|driver|supervisor|connector|relay)\b/i;

const PACKAGE_RE =
  /\b(soic|sot[- ]?\d+|qfn|dfn|msop|tssop|bga|wlcsp|dip|pdip|to-?\d{2,3}|surface[- ]?mount|smd|through[- ]?hole)\b/i;

function parseTemperatureRange(q = "") {
  const span = String(q || "").match(
    /(?:^|[\s(,])(-?\d+)\s*(?:°|deg(?:ree)?s?\s*)?(?:to|through|-)\s*(-?\d+)\s*(?:°|deg(?:ree)?s?\s*)?c\b/i
  );
  if (!span) return { tempMinC: null, tempMaxC: null };
  const low = Number(span[1]);
  const high = Number(span[2]);
  if (!Number.isFinite(low) || !Number.isFinite(high)) {
    return { tempMinC: null, tempMaxC: null };
  }
  return { tempMinC: low, tempMaxC: high };
}

/** Single-point minimum operating temperature (e.g. "needs to operate at −40°C"). */
export function parseOperatingTempMinCFromQuery(text = "") {
  const q = String(text || "").replace(/\u2212/g, "-");
  const span = parseTemperatureRange(q);
  if (span.tempMinC != null && span.tempMaxC != null) {
    return Math.min(span.tempMinC, span.tempMaxC);
  }
  const operateAt = q.match(
    /\b(?:must|should|needs?\s+to|has\s+to|required\s+to)\s+(?:operate|work|run|function|survive)\s+(?:at|down\s+to|from|over|up\s+to|between)\s*(-?\d+)\s*(?:°|deg(?:ree)?s?\s*)?c\b/i
  );
  if (operateAt) return Number(operateAt[1]);
  // Calculation conditions are not an operating requirement: "junction temperature at 50°C
  // ambient", "TA = 85°C", "at TC = 100°C", "in 25°C air", "trr at 125°C", "keeps the
  // junction at 175°C" became "Minimum operating temperature required: 50 °C" and the
  // writer answered a range check instead of the asked dissipation / TJ calculation.
  const scrubbed = q
    .replace(/\bt\s?[ajc]\s*=\s*-?\d+\s*(?:°|deg(?:ree)?s?\s*)?\s*c\b/gi, " ")
    .replace(/-?\d+\s*(?:°|deg(?:ree)?s?\s*)?c\s+(?:ambient|air|case|junction)\b/gi, " ")
    .replace(/\b(?:ambient|junction|case|die)(?:\s+temperature)?\s+(?:of|at|=)\s*-?\d+\s*(?:°|deg(?:ree)?s?\s*)?c\b/gi, " ")
    .replace(/\bat\s+-?\d+\s*(?:°|deg(?:ree)?s?\s*)?c\b(?=[^.?!]*\b(?:rise|dissipat|junction|thermal|derat|recovery|loss)\b)/gi, " ")
    .replace(/\b(?:rise|dissipat\w*|junction|thermal|derat\w*|recovery|loss)\b[^.?!]{0,60}?\bat\s+-?\d+\s*(?:°|deg(?:ree)?s?\s*)?c\b/gi, " ");
  if (/\b(?:operate|operating)\s+at\b/i.test(scrubbed)) {
    const m = scrubbed.match(/(-?\d+)\s*(?:°|deg(?:ree)?s?\s*)?c\b/i);
    if (m) return Number(m[1]);
  }
  if (/\b(?:temp|temperature|industrial|extended|cold)\b/i.test(scrubbed)) {
    const m = scrubbed.match(/(-?\d+)\s*(?:°|deg(?:ree)?s?\s*)?c\b/i);
    if (m) return Number(m[1]);
  }
  return null;
}

const MIN_CURRENT_RE =
  /\b(?:at least|minimum|≥|>=|min\.?)\s*(\d+(?:\.\d+)?)\s*(ma|a|ua|µa|μa)\b/i;

function parseCurrentMa(match) {
  if (!match) return null;
  const n = Number(match[1]);
  if (!Number.isFinite(n)) return null;
  const unit = String(match[2] || "ma").toLowerCase();
  if (unit === "a") return n * 1000;
  if (unit === "ua" || unit === "µa" || unit === "μa") return n / 1000;
  return n;
}

/** Extract hard constraints from one user message (generic, no part-specific rules). */
export function extractConstraintsFromText(text = "") {
  const q = String(text || "").trim();
  const out = {
    productTypes: [],
    outputVoltageV: null,
    minOutputCurrentMa: null,
    packageHints: [],
    tempMinC: null,
    tempMaxC: null,
    minFlashKb: null,
    namedPart: "",
  };
  if (!q) return out;

  const namedCandidate =
    extractRequestedCatalogPart(q) || extractPartCandidates(q, { max: 1 })[0] || "";
  out.namedPart = isPartLikeToken(namedCandidate) ? namedCandidate : "";

  const typeMatch = q.match(PRODUCT_TYPE_RE);
  if (typeMatch) out.productTypes.push(typeMatch[1].toLowerCase().replace(/\s+/g, " "));

  const v = extractOutputVoltageHint(q);
  if (v != null) out.outputVoltageV = v;

  const cur = q.match(MIN_CURRENT_RE);
  const ma = parseCurrentMa(cur);
  if (ma != null) out.minOutputCurrentMa = ma;

  for (const m of q.matchAll(new RegExp(PACKAGE_RE.source, "gi"))) {
    const pkg = String(m[0] || "").trim();
    if (pkg && !out.packageHints.includes(pkg.toLowerCase())) out.packageHints.push(pkg.toLowerCase());
  }

  const temp = parseTemperatureRange(q);
  out.tempMinC = temp.tempMinC;
  out.tempMaxC = temp.tempMaxC;
  const tempMinOnly = parseOperatingTempMinCFromQuery(q);
  if (tempMinOnly != null && out.tempMinC == null) {
    out.tempMinC = tempMinOnly;
  }
  if (/\bindustrial\s+temperature\b/i.test(q) && out.tempMinC == null) {
    out.tempMinC = -40;
  }

  const flashMin = q.match(
    /\b(?:at least|minimum|≥|>=)\s*(\d+(?:\.\d+)?)\s*(kb|mb)\s*(?:of\s+)?flash\b/i
  );
  if (flashMin) {
    const n = Number(flashMin[1]);
    const unit = String(flashMin[2] || "kb").toLowerCase();
    out.minFlashKb = unit === "mb" ? Math.round(n * 1024) : Math.round(n);
  }

  return out;
}

function mergeScalar(prev, next, replacePrior) {
  if (next == null || next === "") return prev;
  if (replacePrior || prev == null) return next;
  return next;
}

function mergeArrays(prev = [], next = [], replacePrior) {
  if (!next.length) return [...prev];
  if (replacePrior || !prev.length) return [...new Set(next)];
  return [...new Set([...prev, ...next])];
}

/**
 * Merge constraints across the active topic window + current turn.
 * Refinement follow-ups add filters; explicit "instead" phrasing replaces overlapping fields.
 */
export function mergeConversationConstraints(messages = [], userQuery = "") {
  const scoped = sliceMessagesForActiveTopicWindow(messages);
  const userTurns = scoped.filter((m) => m?.role === "user").map((m) => String(m.content || "").trim());
  const allTexts = [...userTurns, String(userQuery || "").trim()].filter(Boolean);

  let merged = extractConstraintsFromText("");
  for (const text of allTexts) {
    const chunk = extractConstraintsFromText(text);
    const replacePrior = REPLACE_PRIOR_RE.test(text);
    merged = {
      productTypes: mergeArrays(merged.productTypes, chunk.productTypes, replacePrior),
      outputVoltageV: mergeScalar(merged.outputVoltageV, chunk.outputVoltageV, replacePrior),
      minOutputCurrentMa: mergeScalar(merged.minOutputCurrentMa, chunk.minOutputCurrentMa, replacePrior),
      packageHints: mergeArrays(merged.packageHints, chunk.packageHints, replacePrior),
      tempMinC: mergeScalar(merged.tempMinC, chunk.tempMinC, replacePrior),
      tempMaxC: mergeScalar(merged.tempMaxC, chunk.tempMaxC, replacePrior),
      minFlashKb: mergeScalar(merged.minFlashKb, chunk.minFlashKb, replacePrior),
      namedPart: chunk.namedPart || merged.namedPart,
    };
  }
  return merged;
}

/** Catalogue listing ("give me N products") vs parametric technical selection. */
export function classifyRochesterQueryIntent(userQuery = "", messages = []) {
  const q = String(userQuery || "").trim();
  const listPlan = productListCountFromQuery(q);
  const constraints = mergeConversationConstraints(messages, q);
  const hasHardElectrical =
    constraints.outputVoltageV != null ||
    constraints.minOutputCurrentMa != null ||
    constraints.tempMinC != null ||
    constraints.minFlashKb != null ||
    constraints.productTypes.length > 0;

  if (listPlan?.count && !hasHardElectrical) {
    return { kind: "catalog_list", requestedCount: listPlan.count, constraints };
  }
  if (hasHardElectrical || /\b(find|recommend|suggest|need|looking for|filter|match)\b/i.test(q)) {
    return { kind: "technical_selection", requestedCount: listPlan?.count || null, constraints };
  }
  if (constraints.namedPart) {
    return { kind: "part_brief", requestedCount: null, constraints };
  }
  return { kind: "general", requestedCount: listPlan?.count || null, constraints };
}

/** Append active constraints to a commerce/RAG search string (discovery only). */
export function augmentSearchQueryWithConstraints(baseQuery = "", constraints = {}) {
  const parts = [String(baseQuery || "").trim()];
  const c = constraints || {};
  if (c.outputVoltageV != null) parts.push(`${c.outputVoltageV} V`);
  if (c.minOutputCurrentMa != null) parts.push(`${c.minOutputCurrentMa} mA`);
  for (const t of c.productTypes || []) parts.push(t);
  for (const p of c.packageHints || []) parts.push(p);
  if (c.tempMinC != null && c.tempMaxC != null) {
    parts.push(`${c.tempMinC}C to ${c.tempMaxC}C`);
  } else if (c.tempMinC != null) {
    parts.push(`${c.tempMinC}C min`);
  }
  if (c.minFlashKb != null) parts.push(`${c.minFlashKb} KB flash minimum`);
  return parts.filter(Boolean).join(" ").trim();
}

/** Full engineering-selection text for parametric RAG (cumulative user turns in topic). */
export function buildMergedParametricUserQuery(messages = [], userQuery = "") {
  const scoped = sliceMessagesForActiveTopicWindow(messages);
  const userLines = scoped
    .filter((m) => m?.role === "user")
    .map((m) => String(m.content || "").trim())
    .filter(Boolean);
  const tail = String(userQuery || "").trim();
  if (tail && userLines[userLines.length - 1] !== tail) userLines.push(tail);
  return userLines.join(" ").replace(/\s+/g, " ").trim().slice(0, 900);
}

/** Human-readable block for Groq turn instructions (internal — not shown verbatim to user). */
export function formatConstraintsForSynthesis(constraints = {}) {
  const lines = [];
  const c = constraints || {};
  if (c.productTypes?.length) lines.push(`Product type filters (cumulative): ${c.productTypes.join(", ")}`);
  if (c.outputVoltageV != null) lines.push(`Required output voltage: ${c.outputVoltageV} V`);
  if (c.minOutputCurrentMa != null) lines.push(`Minimum output/load current: ${c.minOutputCurrentMa} mA`);
  if (c.packageHints?.length) lines.push(`Package preferences: ${c.packageHints.join(", ")}`);
  if (c.tempMinC != null && c.tempMaxC != null) {
    lines.push(`Operating temperature span mentioned: ${c.tempMinC} °C to ${c.tempMaxC} °C`);
  } else if (c.tempMinC != null) {
    lines.push(`Minimum operating temperature required: ${c.tempMinC} °C`);
  }
  if (c.minFlashKb != null) lines.push(`Minimum program flash: ${c.minFlashKb} KB`);
  if (!lines.length) return "";
  return (
    "ACTIVE TECHNICAL CONSTRAINTS (from this conversation — treat as hard filters unless evidence proves a row fails):\n" +
    lines.map((l) => `- ${l}`).join("\n")
  );
}
