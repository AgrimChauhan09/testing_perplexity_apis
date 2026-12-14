/**
 * Structured multi-turn constraints for Rochester Electronics grounded chat.
 * Re-applied on every synthesis turn so follow-ups do not drop filters.
 */

import { collectUserIntroducedParts, parseOrderedProductsFromAssistantBody } from "../shared/conversationEntities.js";
import { pickMessageScopeForSearch, sliceMessagesForActiveTopic, isStandaloneTopicAnchor } from "../shared/conversationContext.js";
import { extractPartCandidates } from "../shared/partNumbers.js";
import { classifyRochesterIntent } from "./rochesterIntent.js";
import { extractLastRochesterClaim } from "./rochesterClaimContext.js";

const FLASH_RE = /\b(?:at least|>=|≥|minimum|min\.?)\s*(\d+(?:\.\d+)?)\s*(?:kb|k\s*b)\s*(?:of\s+)?flash\b/i;
const FLASH_RE2 = /\bflash\b[^.]{0,40}\b(?:at least|>=|≥|minimum)\s*(\d+(?:\.\d+)?)\s*(?:kb|k\s*b)\b/i;
const TEMP_RANGE_RE = /[−-]?\d+\s*°?\s*c\s*to\s*[+]?\s*\d+\s*°?\s*c/i;
const INDUSTRIAL_TEMP_RE = /\bindustrial[- ]temperature\b/i;
const VOLT_RE = /\b(\d+(?:\.\d+)?)\s*v\b/gi;

function emptyState() {
  return {
    partNumbers: [],
    manufacturerFilter: null,
    requireInStock: false,
    flashMinKb: null,
    temperatureNote: null,
    supplyVoltageV: null,
    railToRail: false,
    lowOffset: false,
    gateDriveV: null,
    loadVoltageV: null,
    loadCurrentA: null,
    package: null,
    quantity: null,
    targetDeliveryNote: null,
    rohsRequired: false,
    reachRequired: false,
    complianceNotes: [],
    lowPowerMcu: false,
    priorRecommendedMpns: [],
    threadPartHistory: [],
    removedManufacturerOnly: false,
    removedConstraints: [],
    intentPrimary: null,
    intentSecondary: [],
    lastClaimType: null,
    lastClaimText: "",
  };
}

function extractMpnsFromAssistantTable(content = "") {
  const text = String(content || "");
  const mpns = [];
  for (const line of text.split("\n")) {
    if (!/\|/.test(line) || /part number/i.test(line)) continue;
    const cells = line.split("|").map((c) => c.trim()).filter(Boolean);
    if (cells.length < 2) continue;
    const candidate = cells[1] || cells[0];
    const [part] = extractPartCandidates(candidate, { max: 1 });
    if (part) mpns.push(part);
  }
  return mpns.slice(0, 12);
}

function parseFlashMinKb(text = "") {
  const t = String(text || "");
  let m = FLASH_RE.exec(t) || FLASH_RE2.exec(t);
  if (m) return Number(m[1]);
  m = /\b(\d+)\s*(?:kb|k\s*b)\s+flash\b/i.exec(t);
  if (m) return Number(m[1]);
  return null;
}

function parseTemperature(text = "") {
  const t = String(text || "");
  if (TEMP_RANGE_RE.test(t)) {
    const m = t.match(/([−-]?\d+)\s*°?\s*c\s*to\s*([+]?\s*\d+)\s*°?\s*c/i);
    if (m) return `${m[1].replace("−", "-")}°C to ${m[2].replace(/\s+/g, "")}°C`;
  }
  if (INDUSTRIAL_TEMP_RE.test(t)) return "industrial temperature rating";
  if (/\boperate at\s*[−-]?\d+\s*°?\s*c\b/i.test(t)) {
    const m = /\boperate at\s*([−-]?\d+)\s*°?\s*c\b/i.exec(t);
    if (m) return `operating down to ${m[1].replace("−", "-")}°C`;
  }
  return null;
}

function applyUserTurn(state, text = "") {
  const t = String(text || "").trim();
  if (!t) return state;

  for (const part of extractPartCandidates(t, { max: 3 })) {
    if (!state.partNumbers.includes(part)) state.partNumbers.push(part);
  }

  if (/\bonly\s+stmicro(?:electronics)?\b/i.test(t)) {
    state.manufacturerFilter = "STMicroelectronics";
    state.removedManufacturerOnly = false;
  }

  if (
    /\b(include other manufacturers|other manufacturers|remove.*manufacturer|not only\s+stmicro)\b/i.test(
      t
    )
  ) {
    state.manufacturerFilter = null;
    state.removedManufacturerOnly = true;
  }

  if (
    /\b(only\s+show|show\s+only|filter\s+to|limit\s+to)\b.*\b(available|in\s+stock|stocked)\b/i.test(
      t
    ) ||
    /\b(available|in\s+stock)\s+(only|now)\b/i.test(t) ||
    /\b(?:that are|which are)\s+in stock\b/i.test(t)
  ) {
    state.requireInStock = true;
  }

  const flash = parseFlashMinKb(t);
  if (flash != null) state.flashMinKb = flash;

  const temp = parseTemperature(t);
  if (temp) state.temperatureNote = temp;

  if (/\blow[- ]power\b/i.test(t) && /\bmicrocontroller|mcu\b/i.test(t)) {
    state.lowPowerMcu = true;
  }

  if (/\bsingle\s+5\s*v\b/i.test(t) || /\b5\s*v\s+supply\b/i.test(t)) {
    state.supplyVoltageV = 5;
  }

  if (/\brail[- ]to[- ]rail\b/i.test(t)) state.railToRail = true;
  if (/\blow\s+offset\b/i.test(t)) state.lowOffset = true;

  if (/\b3\.3\s*v\b/i.test(t) && /\b(gate|microcontroller|logic)\b/i.test(t)) {
    state.gateDriveV = 3.3;
  }
  if (/\b24\s*v\b/i.test(t) && /\b(load|switch)\b/i.test(t)) {
    state.loadVoltageV = 24;
  }
  // "a load of 0.1 A to 1.1 A" is a range, not 0.1 A; a later "… out at 1.1 A" replaces it
  // (the writer answered a 0.1 A dissipation question that nobody asked).
  const loadRange = /\b(\d+(?:\.\d+)?)\s*a?\s*(?:to|–|-)\s*(\d+(?:\.\d+)?)\s*a\b/i.exec(t);
  const loadA = /\b(\d+(?:\.\d+)?)\s*a\b/i.exec(t);
  const atA = /\bat\s+(\d+(?:\.\d+)?)\s*a\b/i.exec(t);
  if (loadRange && /\bload\b/i.test(t)) state.loadCurrentA = `${loadRange[1]} to ${loadRange[2]}`;
  else if (loadA && /\bload\b/i.test(t)) state.loadCurrentA = Number(loadA[1]);
  else if (atA) state.loadCurrentA = Number(atA[1]);

  const qty = /\b([\d,]+)\s*(?:units?|pcs|pieces)\b/i.exec(t);
  if (qty) state.quantity = qty[1].replace(/,/g, "");

  if (/\brohs[- ]?compliant\b/i.test(t)) state.rohsRequired = true;
  if (/\breach\b/i.test(t) && /\b(compliant|require)/i.test(t)) state.reachRequired = true;
  if (/\b(itar|ear|eccn|aerospace|automotive|medical|defense)\b/i.test(t)) {
    const note = t.match(/\b(itar|ear|eccn|aerospace|automotive|medical|defense)[^.]{0,60}/i);
    if (note) state.complianceNotes.push(note[0].trim().slice(0, 80));
  }

  const delivery = /\b(deliver|delivery|ship)\b[^.]{0,40}\b(by|before|on)\s+([A-Za-z0-9 ,/-]+)/i.exec(t);
  if (delivery) state.targetDeliveryNote = delivery[0].trim().slice(0, 100);

  if (/\b(same package|package as)\b/i.test(t)) {
    state.package = state.package || "same as current device (user-stated)";
  }

  const keepingTemp = /\bkeep\b[^.]{0,40}\b(?:temperature|industrial)\b/i.test(t);
  const keepingStock = /\bkeep\b[^.]{0,40}\b(?:in\s+stock|stock)\b/i.test(t);
  const removeFlash = /\b(?:no longer|remove|drop|without)\b[^.]{0,40}\bflash\b/i.test(t);
  const removeTemp =
    !keepingTemp &&
    /\b(?:no longer|remove|drop|without)\b[^.]{0,40}\b(?:temperature|industrial)\b/i.test(t);
  const removeRohs = /\b(?:no longer|remove|drop|without)\b[^.]{0,40}\brohs\b/i.test(t);
  const removeMfr = /\b(?:no longer|remove|drop|without)\b[^.]{0,40}\bmanufacturer\b/i.test(t);
  const removeStock =
    !keepingStock &&
    /\b(?:no longer|remove|drop|without)\b[^.]{0,40}\b(?:in\s+stock|stock\s+filter)\b/i.test(t);
  if (removeFlash) {
    state.flashMinKb = null;
    state.removedConstraints.push("flash");
  }
  if (removeTemp) {
    state.temperatureNote = null;
    state.removedConstraints.push("temperature");
  }
  if (removeRohs) {
    state.rohsRequired = false;
    state.removedConstraints.push("rohs");
  }
  if (removeMfr) {
    state.manufacturerFilter = null;
    state.removedManufacturerOnly = true;
    state.removedConstraints.push("manufacturer");
  }
  if (removeStock) {
    state.requireInStock = false;
    state.removedConstraints.push("in_stock");
  }

  return state;
}

/**
 * Walk the thread and accumulate constraints; assistant tables seed prior MPNs.
 */
export function buildRochesterConversationState(messages = [], userQuery = "") {
  const state = emptyState();
  const all = Array.isArray(messages) ? messages : [];
  const q = String(userQuery || "").trim();
  const list = q
    ? isStandaloneTopicAnchor(q, all)
      ? sliceMessagesForActiveTopic(all)
      : pickMessageScopeForSearch(all, q)
    : sliceMessagesForActiveTopic(all);
  state.threadPartHistory = collectUserIntroducedParts(list);

  for (const msg of list) {
    if (!msg) continue;
    if (msg.role === "user") {
      applyUserTurn(state, msg.content);
    } else if (msg.role === "assistant") {
      const fromTable = extractMpnsFromAssistantTable(msg.content);
      const fromList = parseOrderedProductsFromAssistantBody(msg.content);
      if (fromList.length >= fromTable.length) {
        state.priorRecommendedMpns = fromList.slice(0, 12);
      } else if (fromTable.length) {
        state.priorRecommendedMpns = fromTable;
      }
    }
  }

  const lastUser = [...list].reverse().find((m) => m?.role === "user");
  const lastClaim = extractLastRochesterClaim(list.slice(0, -1));
  state.lastClaimType = lastClaim.type;
  state.lastClaimText = lastClaim.text;
  const classified = classifyRochesterIntent(lastUser?.content || "", state);
  state.intentPrimary = classified.primary;
  state.intentSecondary = classified.secondary;

  state.searchAugment = buildSearchAugment(state);
  state.promptBlock = formatStateForPrompt(state);
  return state;
}

function buildSearchAugment(state) {
  const parts = [];
  if (state.manufacturerFilter) parts.push(state.manufacturerFilter);
  if (state.requireInStock) parts.push("in stock");
  if (state.flashMinKb) parts.push(`${state.flashMinKb}KB flash`);
  if (state.temperatureNote) parts.push(state.temperatureNote);
  if (state.supplyVoltageV) parts.push(`${state.supplyVoltageV}V`);
  if (state.gateDriveV) parts.push(`${state.gateDriveV}V gate logic`);
  if (state.loadVoltageV) parts.push(`${state.loadVoltageV}V load`);
  if (state.partNumbers[0]) parts.push(state.partNumbers[0]);
  return parts.join(" ").trim();
}

export function formatStateForPrompt(state) {
  if (!state) return "";
  const lines = ["ACTIVE CONVERSATION CONSTRAINTS (mandatory on this turn):"];
  const add = (label, value) => {
    if (value != null && value !== "" && value !== false) lines.push(`- ${label}: ${value}`);
  };
  add("Part number(s)", state.partNumbers.join(", ") || null);
  add("Manufacturer filter", state.manufacturerFilter);
  if (state.removedManufacturerOnly && !state.manufacturerFilter) {
    lines.push("- Manufacturer filter: removed (keep all other constraints below)");
  }
  add("In stock only", state.requireInStock ? "yes" : null);
  add("Flash (minimum)", state.flashMinKb != null ? `${state.flashMinKb} KB` : null);
  add("Temperature", state.temperatureNote);
  add("Supply voltage", state.supplyVoltageV != null ? `${state.supplyVoltageV} V` : null);
  add("Rail-to-rail", state.railToRail ? "required" : null);
  add("Low offset", state.lowOffset ? "required" : null);
  add("Gate drive (logic)", state.gateDriveV != null ? `${state.gateDriveV} V` : null);
  add("Load", state.loadVoltageV != null ? `${state.loadVoltageV} V` : null);
  if (state.loadCurrentA != null) lines.push(`- Load current: ${state.loadCurrentA} A`);
  add("Package", state.package);
  add("Quantity", state.quantity);
  add("RoHS required", state.rohsRequired ? "yes" : null);
  add("REACH required", state.reachRequired ? "yes" : null);
  if (state.complianceNotes.length) {
    lines.push(`- Compliance / qualification notes: ${state.complianceNotes.join("; ")}`);
  }
  add("Target delivery", state.targetDeliveryNote);
  add("Low-power MCU", state.lowPowerMcu ? "yes" : null);
  if (state.intentPrimary) {
    lines.push(`- Conversation intent (latest turn): ${state.intentPrimary}`);
  }
  if (state.priorRecommendedMpns.length) {
    lines.push(`- Prior recommended parts (order): ${state.priorRecommendedMpns.join(", ")}`);
  }
  if (state.threadPartHistory?.length) {
    lines.push(`- Parts in this topic only (order): ${state.threadPartHistory.join(", ")}`);
  }
  lines.push(
    "- Treat each requirement above as a HARD filter unless the user marked it optional (apply internally — do not print a requirement checklist table).",
    "- In the user-facing answer, mention only specs you can verify from catalogue/datasheet results; omit unverified fields instead of listing Unknown or Not listed.",
    "- Rank exact vs partial matches in your reasoning, but describe outcomes in natural prose and Attribute | Value tables.",
    "- When the user removes only the manufacturer filter, keep temperature, stock, flash, voltage, and package constraints."
  );
  return lines.join("\n");
}
