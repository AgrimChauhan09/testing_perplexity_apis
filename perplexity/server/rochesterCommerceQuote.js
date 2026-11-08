/**
 * Deterministic Rochester catalogue quotes — totals are always quantity × unit price in code.
 */
import { ROCHESTER_COMMERCE_INTENT, resolveRochesterTurnCommerceIntent } from "./rochesterTurnCommerceIntent.js";
import {
  executeRochesterCommerceTool,
  formatCommerceToolTableFromPayload,
} from "./rochesterCommerceTools.js";
import { formatCountEn, formatUsdAmount, tierRangeLabel } from "./rochesterPricingPresentation.js";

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
    let previous = null;
    const list = Array.isArray(messages) ? messages : [];
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.role !== "assistant") continue;
      const m = String(list[i].content || "").match(/\*\*\$([\d,]+(?:\.\d{2})?)\*\*\s*(?:each|per unit)/i);
      if (m) {
        previous = Number(m[1].replace(/,/g, ""));
        break;
      }
    }
    const raw = await executeRochesterCommerceTool(
      "verify_product_quote",
      {
        part_number: pack.partNumber,
        quantity: qty,
        previous_price: previous,
      },
      ctx
    );
    const data = parseToolJson(raw);
    if (!data.ok) return null;
    const unit = data.liveUnitPriceUsd;
    const ext = unit != null ? unit * qty : null;
    const matchLine =
      data.priceMatchesPrevious === true
        ? "The live unit price matches what was quoted earlier in this thread."
        : data.priceMatchesPrevious === false
          ? "The live unit price **differs** from the earlier quote — use the live figures below."
          : "";
    return [
      formatSinglePriceBlock({
        partNumber: data.part_number,
        quantity: qty,
        unitPriceUsd: unit,
        extendedPriceUsd: ext,
        tierLabel: data.tierLabel,
        availability: data.availability,
        emphasizeTotal: true,
        verificationNote: true,
      }),
      matchLine,
    ]
      .filter(Boolean)
      .join("\n\n")
      .trim();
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
    if (!data.ok) return null;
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
      ctx
    );
    const data = parseToolJson(raw);
    if (!data.ok) return null;
    const sellable =
      data.sellableUnits != null ? `${formatCountEn(data.sellableUnits)} sellable units` : null;
    return [
      `**${data.part_number}**`,
      sellable ? `- **Sellable units:** ${sellable}` : "",
      data.availability ? `- **Catalogue status:** ${data.availability}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  return null;
}

/** @deprecated import name for tests — extended total is always backend-derived */
export function computeExtendedTotal(unitPriceUsd, quantity) {
  const u = Number(unitPriceUsd);
  const q = Math.floor(Number(quantity));
  if (!Number.isFinite(u) || !Number.isFinite(q) || q < 1) return null;
  return Math.round(u * q * 100) / 100;
}

export { tierRangeLabel, formatUsdAmount };
