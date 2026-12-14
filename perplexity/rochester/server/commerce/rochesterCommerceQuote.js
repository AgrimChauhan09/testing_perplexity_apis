/**
 * Deterministic Rochester catalogue quotes — totals are always quantity × unit price in code.
 */
import { ROCHESTER_COMMERCE_INTENT, resolveRochesterTurnCommerceIntent } from "./rochesterTurnCommerceIntent.js";
import {
  executeRochesterCommerceTool,
  formatCommerceToolTableFromPayload,
} from "./rochesterCommerceTools.js";
import { formatCountEn, formatUsdAmount, tierRangeLabel } from "./rochesterPricingPresentation.js";

const PRIOR_UNIT_PRICE_PATTERNS = [
  /\*\*Unit price:\*\*\s*\$?([\d,]+(?:\.\d{2})?)/i,
  /Unit price:\s*\$?([\d,]+(?:\.\d{2})?)/i,
  /\*\*\$([\d,]+(?:\.\d{2})?)\*\*\s*(?:USD\s+)?(?:each|per unit)/i,
  /\$([\d,]+(?:\.\d{2})?)\s*(?:USD\s+)?each\b/i,
  /at\s+\*\*\$([\d,]+(?:\.\d{2})?)\*\*\s+each/i,
];

/** Parse the last assistant-quoted unit price from thread prose (bullet or bold formats). */
export function extractPreviousUnitPriceFromThread(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role !== "assistant") continue;
    const body = String(list[i].content || "");
    for (const re of PRIOR_UNIT_PRICE_PATTERNS) {
      const m = body.match(re);
      if (m) {
        const v = Number(String(m[1]).replace(/,/g, ""));
        if (Number.isFinite(v) && v > 0) return v;
      }
    }
  }
  return null;
}

function parseToolJson(raw = "") {
  try {
    return JSON.parse(raw);
  } catch {
    return { ok: false };
  }
}

function formatSinglePriceBlock({
  partNumber = "",
  quantity = null,
  unitPriceUsd = null,
  extendedPriceUsd = null,
  tierLabel = "",
  availability = "",
  currency = "USD",
  emphasizeTotal = false,
  verificationNote = false,
}) {
  const lines = [];
  if (partNumber) lines.push(`**${partNumber}** (Rochester catalogue)`);
  if (quantity != null) lines.push(`- **Quantity:** ${formatCountEn(quantity)} units`);
  if (tierLabel) lines.push(`- **Pricing tier:** ${tierLabel}`);
  if (unitPriceUsd != null) {
    lines.push(`- **Unit price:** ${formatUsdAmount(unitPriceUsd)} ${currency} each`);
  } else {
    lines.push("- **Unit price:** Not published in the guest catalogue for this quantity — contact Rochester for a formal quote.");
  }
  if (quantity != null && extendedPriceUsd != null) {
    lines.push(`- **Line total:** ${formatUsdAmount(extendedPriceUsd)} ${currency} (${formatCountEn(quantity)} × ${formatUsdAmount(unitPriceUsd)})`);
  } else if (emphasizeTotal && quantity != null && unitPriceUsd == null) {
    lines.push("- **Line total:** Cannot be calculated without a published unit price.");
  }
  if (availability) lines.push(`- **Availability:** ${availability}`);
  if (verificationNote) {
    lines.push("", "*Revalidated from live Rochester commerce API (not prior chat prose).*");
  }
  lines.push("", "Pricing excludes shipping, taxes, and fees unless stated on rocelec.com.");
  return lines.join("\n").trim();
}

export function computeExtendedTotal(unitPriceUsd, quantity) {
  const u = Number(unitPriceUsd);
  const q = Math.floor(Number(quantity));
  if (!Number.isFinite(u) || !Number.isFinite(q) || q < 1) return null;
  return Math.round(u * q * 100) / 100;
}

function validateLivePricePayload(data = {}, quantity = null) {
  if (!data?.ok) return false;
  const qty = Math.floor(Number(quantity ?? data.quantity));
  if (!Number.isFinite(qty) || qty < 1) return false;
  const unit = data.liveUnitPriceUsd ?? data.unitPriceUsd;
  if (unit != null && (!Number.isFinite(Number(unit)) || Number(unit) <= 0)) return false;
  const ext = data.extendedPriceUsd ?? (unit != null ? computeExtendedTotal(unit, qty) : null);
  if (unit != null && ext != null) {
    const expect = computeExtendedTotal(unit, qty);
    if (expect != null && Math.abs(expect - ext) > 0.02) return false;
  }
  return unit != null || data.tierLabel != null || data.availability != null;
}

export function formatPriceVerificationResponse({
  partNumber = "",
  quantity = 1,
  previousUnitUsd = null,
  liveUnitUsd = null,
  tierLabel = "",
  availability = "",
  priceMatchesPrevious = null,
  verifiedViaApi = true,
}) {
  if (!verifiedViaApi) {
    return "I could not complete a live price verification against the Rochester Commerce API for this part. Please retry in a moment or confirm on rocelec.com.";
  }
  const ext = liveUnitUsd != null ? computeExtendedTotal(liveUnitUsd, quantity) : null;
  const lines = [
    `I rechecked **${partNumber}** on the Rochester Commerce API for **${formatCountEn(quantity)}** units.`,
  ];
  if (priceMatchesPrevious === true) {
    lines.push(
      `**Unchanged** — the unit price is still **${formatUsdAmount(liveUnitUsd)}**${tierLabel ? ` (${tierLabel} tier)` : ""}.`
    );
  } else if (priceMatchesPrevious === false && previousUnitUsd != null) {
    lines.push(
      `**Updated** — the earlier quoted unit price was **${formatUsdAmount(previousUnitUsd)}**; the live unit price is now **${formatUsdAmount(liveUnitUsd)}**${tierLabel ? ` (${tierLabel} tier)` : ""}.`
    );
  } else if (previousUnitUsd == null) {
    lines.push(
      `The verified unit price is **${formatUsdAmount(liveUnitUsd)}**${tierLabel ? ` (${tierLabel} tier)` : ""}.`
    );
  } else {
    lines.push(
      `Verified unit price: **${formatUsdAmount(liveUnitUsd)}**${tierLabel ? ` (${tierLabel} tier)` : ""} (prior quote in thread: **${formatUsdAmount(previousUnitUsd)}**).`
    );
  }
  if (ext != null) {
    lines.push(
      `- **Line total:** ${formatUsdAmount(ext)} (${formatCountEn(quantity)} × ${formatUsdAmount(liveUnitUsd)})`
    );
  }
  if (availability) lines.push(`- **Availability:** ${availability}`);
  lines.push("", "*Source: live Rochester commerce guest API (not earlier chat prose).*");
  return lines.join("\n");
}

export async function tryDeterministicCommerceAnswer({
  intentPack,
  userQuery = "",
  messages = [],
  topicHint = "",
  clientConfig = {},
  fetchImpl = fetch,
  timeoutMs,
} = {}) {
  const pack =
    intentPack ||
    resolveRochesterTurnCommerceIntent({
      userQuery,
      messages,
      topicHint,
    });

  const ctx = {
    clientConfig,
    fetchImpl,
    timeoutMs,
    userQuery,
    topicHint,
    activePart: pack.partNumber || topicHint,
    bypassToolCache: pack.requiresFreshRetrieval,
  };

  if (!pack.requiresTool || !pack.partNumber) return null;

  if (pack.intent === ROCHESTER_COMMERCE_INTENT.ALL_PRICE_BREAKS) {
    const raw = await executeRochesterCommerceTool(
      "get_all_price_breaks",
      { part_number: pack.partNumber },
      ctx
    );
    const data = parseToolJson(raw);
    if (!data.ok) return null;
    const table = formatCommerceToolTableFromPayload(data);
    if (!table) {
      return `Rochester's guest API did not return volume pricing tiers for **${data.part_number || pack.partNumber}**.`;
    }
    const lines = [
      `Published volume pricing for **${data.part_number || pack.partNumber}**:`,
      table,
    ];
    if (pack.quantity != null && data.tiers?.length) {
      const priceRaw = await executeRochesterCommerceTool(
        "get_product_price",
        { part_number: pack.partNumber, quantity: pack.quantity },
        ctx
      );
      const price = parseToolJson(priceRaw);
      if (price.ok) {
        lines.push(
          "",
          formatSinglePriceBlock({
            partNumber: price.part_number,
            quantity: price.quantity,
            unitPriceUsd: price.unitPriceUsd,
            extendedPriceUsd: price.extendedPriceUsd,
            tierLabel: price.tierLabel,
            availability: price.availability,
            currency: price.currency,
            emphasizeTotal: true,
          })
        );
      }
    }
    return lines.join("\n").trim();
  }

  if (pack.intent === ROCHESTER_COMMERCE_INTENT.PRICE_VERIFICATION && pack.stockConfirmation) {
    const raw = await executeRochesterCommerceTool(
      "get_live_inventory",
      { part_number: pack.partNumber },
      { ...ctx, bypassToolCache: true }
    );
    const data = parseToolJson(raw);
    if (!data.ok) return null;
    const sellable = data.sellableUnits;
    const lines = [
      `Yes — Rochester's catalogue currently lists **${data.part_number || pack.partNumber}** with **${sellable != null ? `${formatCountEn(sellable)} units` : "inventory"}** reported.`,
    ];
    if (data.availability) lines.push(`- **Status:** ${data.availability}`);
    if (pack.quantity != null && sellable != null) {
      lines.push(
        pack.quantity <= sellable
          ? `That covers your earlier request for **${formatCountEn(pack.quantity)}** units.`
          : `Your earlier request for **${formatCountEn(pack.quantity)}** units may need Rochester confirmation beyond the listed quantity.`
      );
    }
    lines.push(
      "",
      "*Revalidated from live Rochester commerce API (not prior chat prose).*"
    );
    return lines.join("\n");
  }

  if (pack.intent === ROCHESTER_COMMERCE_INTENT.PRICE_VERIFICATION) {
    const qty = Math.max(1, pack.quantity || 1);
    const previous = extractPreviousUnitPriceFromThread(messages);
    const raw = await executeRochesterCommerceTool(
      "verify_product_quote",
      {
        part_number: pack.partNumber,
        quantity: qty,
        previous_price: previous,
      },
      { ...ctx, bypassToolCache: true }
    );
    const data = parseToolJson(raw);
    if (!validateLivePricePayload(data, qty)) return null;
    return formatPriceVerificationResponse({
      partNumber: data.part_number || pack.partNumber,
      quantity: qty,
      previousUnitUsd: previous,
      liveUnitUsd: data.liveUnitPriceUsd,
      tierLabel: data.tierLabel,
      availability: data.availability,
      priceMatchesPrevious: data.priceMatchesPrevious,
      verifiedViaApi: true,
    });
  }

  if (
    pack.intent === ROCHESTER_COMMERCE_INTENT.TOTAL_PRICE ||
    pack.intent === ROCHESTER_COMMERCE_INTENT.UNIT_PRICE ||
    pack.intent === ROCHESTER_COMMERCE_INTENT.UPDATE_QUANTITY
  ) {
    const qty = Math.max(1, pack.quantity || 1);
    const raw = await executeRochesterCommerceTool(
      "get_product_price",
      { part_number: pack.partNumber, quantity: qty },
      { ...ctx, bypassToolCache: pack.requiresFreshRetrieval || pack.intent === ROCHESTER_COMMERCE_INTENT.UPDATE_QUANTITY }
    );
    const data = parseToolJson(raw);
    if (!validateLivePricePayload(data, qty)) return null;
    return formatSinglePriceBlock({
      partNumber: data.part_number,
      quantity: data.quantity ?? qty,
      unitPriceUsd: data.unitPriceUsd,
      extendedPriceUsd: data.extendedPriceUsd,
      tierLabel: data.tierLabel,
      availability: data.availability,
      currency: data.currency,
      emphasizeTotal: pack.includeLineTotal || pack.intent === ROCHESTER_COMMERCE_INTENT.TOTAL_PRICE,
    });
  }

  if (pack.intent === ROCHESTER_COMMERCE_INTENT.INVENTORY_LOOKUP) {
    const raw = await executeRochesterCommerceTool(
      "get_live_inventory",
      { part_number: pack.partNumber },
      { ...ctx, bypassToolCache: pack.requiresFreshRetrieval }
    );
    const data = parseToolJson(raw);
    if (!data.ok) return null;
    const sellable = data.sellableUnits;
    const lines = [`**${data.part_number || pack.partNumber}**`];
    if (sellable != null) {
      lines.push(`- **Sellable units:** ${formatCountEn(sellable)}`);
    }
    if (data.availability) lines.push(`- **Catalogue status:** ${data.availability}`);
    const needQty = pack.quantity;
    if (needQty != null && sellable != null) {
      lines.push(
        needQty <= sellable
          ? `Yes — listed inventory can cover **${formatCountEn(needQty)}** units.`
          : `Listed inventory (**${formatCountEn(sellable)}** units) may not cover **${formatCountEn(needQty)}** units — confirm with Rochester.`
      );
    } else if (/\b(?:available|in stock)\b/i.test(userQuery)) {
      lines.push(
        sellable != null && sellable > 0
          ? "Yes — this part shows availability in the Rochester guest catalogue."
          : "No confident in-stock signal from the guest catalogue — contact Rochester to confirm."
      );
    }
    lines.push("", "*Source: Rochester commerce guest API.*");
    return lines.filter(Boolean).join("\n");
  }

  return null;
}

export { tierRangeLabel, formatUsdAmount };
