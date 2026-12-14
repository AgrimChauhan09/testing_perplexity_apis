/**
 * Per-turn Rochester chat intent (pricing, totals, new part, datasheet) — not catalogue search planning.
 */
import { extractRequestedCatalogPart, extractPartCandidates, normalizePartKey } from "../shared/partNumbers.js";
import { resolveActiveTopicPart } from "../shared/conversationContext.js";
import { parseRequestedUnitCount } from "../shared/conversationEntities.js";
import { isNewPartRequest } from "../intent/rochesterConversationalIntent.js";
import {
  isCommerceConfirmationFollowUp,
  isCompletePricingBreakRequest,
  isCommercePricingTableFollowUp,
  isProcurementQuantityFollowUp,
  isQuantityComparisonRequest,
  isStockOrPriceFollowUp,
  isStockPriceTableRequest,
  isBareQuantityPriceFollowUp,
  isStockInventoryConfirmationQuestion,
  isInventoryAvailabilityQuestion,
  resolveOrderQuantityFromTurn,
} from "../intent/rochesterProductMemory.js";
import { rochesterQueryRequestsCommerce } from "../prompts/rochesterPrompt.js";
import { maskEngineeringHowMuch } from "../intent/rochesterEngineeringSignals.js";

export const ROCHESTER_COMMERCE_INTENT = {
  UNIT_PRICE: "UNIT_PRICE",
  TOTAL_PRICE: "TOTAL_PRICE",
  INVENTORY_LOOKUP: "INVENTORY_LOOKUP",
  DATASHEET_LOOKUP: "DATASHEET_LOOKUP",
  PART_INFORMATION: "PART_INFORMATION",
  UPDATE_QUANTITY: "UPDATE_QUANTITY",
  ALL_PRICE_BREAKS: "ALL_PRICE_BREAKS",
  NEW_PART_REQUEST: "NEW_PART_REQUEST",
  NEW_TOPIC: "NEW_TOPIC",
  PRICE_VERIFICATION: "PRICE_VERIFICATION",
  GENERAL_FOLLOW_UP: "GENERAL_FOLLOW_UP",
};

function lastRequestedQuantityInThread(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 2; i >= 0; i--) {
    if (list[i]?.role !== "user") continue;
    const n = parseRequestedUnitCount(String(list[i].content || ""));
    if (n) return n;
  }
  return null;
}

export function isExplicitTotalPriceRequest(text = "") {
  const q = String(text || "").trim().toLowerCase();
  if (!q) return false;
  return (
    /\b(total|extended)\s+(?:price|cost|amount)\b/.test(q) ||
    /\bshow\s+(?:me\s+)?(?:the\s+)?total\b/.test(q) ||
    /\bare\s+you\s+sure\s+about\s+(?:the\s+)?total\b/.test(q) ||
    (/\bhow\s+much\b/.test(q) && /\bfor\b/.test(q) && /\b(?:units?|pieces?|pcs)\b/.test(q))
  );
}

export function isQuantityUpdateTurn(text = "") {
  const q = String(text || "").trim().toLowerCase();
  if (!q || q.length > 160) return false;
  const hasQty = Boolean(parseRequestedUnitCount(q)) || /\b\d[\d,]*\b/.test(q);
  if (!hasQty) return false;
  return (
    /\b(?:what\s+about|how\s+about|instead|rather|switch\s+to)\b/.test(q) ||
    /\binstead\b/.test(q)
  );
}

function quantityInUpdatePhrase(userQuery = "") {
  const q = String(userQuery || "");
  if (!/\b(?:what\s+about|how\s+about|instead|rather)\b/i.test(q)) return null;
  const m = q.replace(/,/g, "").match(/\b(\d{1,9})\b/);
  return m ? parseInt(m[1], 10) : null;
}

function resolveQuantity(userQuery = "", messages = []) {
  if (isStockInventoryConfirmationQuestion(userQuery)) {
    return lastRequestedQuantityInThread(messages);
  }
  if (isBareQuantityPriceFollowUp(userQuery)) {
    return parseRequestedUnitCount(userQuery) || quantityInUpdatePhrase(userQuery);
  }
  return resolveOrderQuantityFromTurn(userQuery, messages);
}

function resolvePartNumber(userQuery = "", messages = [], topicHint = "") {
  return (
    extractRequestedCatalogPart(userQuery) ||
    topicHint ||
    resolveActiveTopicPart(messages, userQuery) ||
    ""
  );
}

/**
 * @returns {{
 *   intent: string,
 *   partNumber: string,
 *   quantity: number|null,
 *   requiresFreshRetrieval: boolean,
 *   requiresTool: boolean,
 *   includeLineTotal: boolean,
 * }}
 */
export function resolveRochesterTurnCommerceIntent({
  userQuery = "",
  messages = [],
  topicHint = "",
} = {}) {
  const q = String(userQuery || "").trim();
  const partNumber = resolvePartNumber(q, messages, topicHint);
  const quantity = resolveQuantity(q, messages);

  if (isNewPartRequest(q)) {
    return {
      intent: ROCHESTER_COMMERCE_INTENT.NEW_PART_REQUEST,
      partNumber: "",
      quantity: null,
      requiresFreshRetrieval: false,
      requiresTool: false,
      includeLineTotal: false,
    };
  }

  if (/\b(datasheet|data\s*sheet)\b/i.test(q)) {
    return {
      intent: ROCHESTER_COMMERCE_INTENT.DATASHEET_LOOKUP,
      partNumber: partNumber || extractPartCandidates(q, { max: 1 })[0] || "",
      quantity: null,
      requiresFreshRetrieval: true,
      requiresTool: false,
      includeLineTotal: false,
    };
  }

  if (isInventoryAvailabilityQuestion(q) && partNumber) {
    return {
      intent: ROCHESTER_COMMERCE_INTENT.INVENTORY_LOOKUP,
      partNumber,
      quantity,
      requiresFreshRetrieval: true,
      requiresTool: true,
      includeLineTotal: false,
    };
  }

  if (isStockInventoryConfirmationQuestion(q)) {
    return {
      intent: ROCHESTER_COMMERCE_INTENT.PRICE_VERIFICATION,
      partNumber,
      quantity,
      requiresFreshRetrieval: true,
      requiresTool: true,
      includeLineTotal: false,
      stockConfirmation: true,
    };
  }

  if (isCommerceConfirmationFollowUp(q)) {
    return {
      intent: ROCHESTER_COMMERCE_INTENT.PRICE_VERIFICATION,
      partNumber,
      quantity,
      requiresFreshRetrieval: true,
      requiresTool: true,
      includeLineTotal: true,
    };
  }

  if (isBareQuantityPriceFollowUp(q) && partNumber) {
    const qty = parseRequestedUnitCount(q) || quantityInUpdatePhrase(q);
    return {
      intent: ROCHESTER_COMMERCE_INTENT.UPDATE_QUANTITY,
      partNumber,
      quantity: qty,
      requiresFreshRetrieval: true,
      requiresTool: true,
      includeLineTotal: true,
    };
  }

  if (
    isCompletePricingBreakRequest(q) ||
    isStockPriceTableRequest(q) ||
    isCommercePricingTableFollowUp(q)
  ) {
    return {
      intent: ROCHESTER_COMMERCE_INTENT.ALL_PRICE_BREAKS,
      partNumber,
      quantity,
      requiresFreshRetrieval: true,
      requiresTool: true,
      includeLineTotal: Boolean(quantity),
    };
  }

  if (isQuantityComparisonRequest(q)) {
    return {
      intent: ROCHESTER_COMMERCE_INTENT.UPDATE_QUANTITY,
      partNumber,
      quantity: null,
      requiresFreshRetrieval: true,
      requiresTool: true,
      includeLineTotal: true,
    };
  }

  if (isQuantityUpdateTurn(q) && partNumber) {
    return {
      intent: ROCHESTER_COMMERCE_INTENT.UPDATE_QUANTITY,
      partNumber,
      quantity,
      requiresFreshRetrieval: true,
      requiresTool: true,
      includeLineTotal: true,
    };
  }

  const totalTurn = isExplicitTotalPriceRequest(q);
  const commerceQty =
    isProcurementQuantityFollowUp(q) || isStockOrPriceFollowUp(q) || rochesterQueryRequestsCommerce(q);

  if (totalTurn && partNumber) {
    return {
      intent: ROCHESTER_COMMERCE_INTENT.TOTAL_PRICE,
      partNumber,
      quantity,
      requiresFreshRetrieval: false,
      requiresTool: true,
      includeLineTotal: true,
    };
  }

  if (
    /\b(stock|inventory|availability|in stock)\b/i.test(q) &&
    partNumber &&
    !/\b(price|pricing|cost)\b/i.test(q)
  ) {
    return {
      intent: ROCHESTER_COMMERCE_INTENT.INVENTORY_LOOKUP,
      partNumber,
      quantity,
      requiresFreshRetrieval: true,
      requiresTool: true,
      includeLineTotal: false,
    };
  }

  if (commerceQty && partNumber && quantity != null) {
    const pricedQtyTurn =
      totalTurn || /\b(?:price|pricing|cost|how much)\b/i.test(maskEngineeringHowMuch(q)) || /\bunits?\b/i.test(q);
    return {
      intent: pricedQtyTurn ? ROCHESTER_COMMERCE_INTENT.TOTAL_PRICE : ROCHESTER_COMMERCE_INTENT.UNIT_PRICE,
      partNumber,
      quantity,
      requiresFreshRetrieval: isCommerceConfirmationFollowUp(q),
      requiresTool: true,
      includeLineTotal: true,
    };
  }

  if (commerceQty && partNumber) {
    return {
      intent: ROCHESTER_COMMERCE_INTENT.UNIT_PRICE,
      partNumber,
      quantity,
      requiresFreshRetrieval: false,
      requiresTool: true,
      includeLineTotal: false,
    };
  }

  if (partNumber && normalizePartKey(partNumber)) {
    return {
      intent: ROCHESTER_COMMERCE_INTENT.PART_INFORMATION,
      partNumber,
      quantity,
      requiresFreshRetrieval: false,
      requiresTool: false,
      includeLineTotal: false,
    };
  }

  return {
    intent: ROCHESTER_COMMERCE_INTENT.GENERAL_FOLLOW_UP,
    partNumber: "",
    quantity,
    requiresFreshRetrieval: false,
    requiresTool: false,
    includeLineTotal: false,
  };
}
