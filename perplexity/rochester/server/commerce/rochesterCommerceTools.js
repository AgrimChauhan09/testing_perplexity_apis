import { createTtlCache } from "../../../server/ttlCache.js";
import { loadRochesterCommerceRecord } from "./rochesterCommerceRecord.js";
import {
  dedupeVolumePricingMarkdown,
  formatNormalizedTiersMarkdownTable,
  formatUsdAmount,
  tierRangeLabel,
} from "./rochesterPricingPresentation.js";
import { tierForQuantity } from "../intent/rochesterProductMemory.js";
import { extractRequestedCatalogPart, normalizePartKey } from "../../../server/partNumbers.js";

const structuredToolCache = createTtlCache({
  ttlMs: Number(process.env.ROCHESTER_TOOL_CACHE_MS) || 90_000,
  maxEntries: 240,
});

export const ROCHESTER_COMMERCE_TOOL_SPECS = [
  {
    type: "function",
    function: {
      name: "get_product_price",
      description:
        "Fetch the unit price (and tier if volume pricing applies) for a Rochester catalogue part at a specific order quantity.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          part_number: { type: "string", description: "Catalogue OPN / MPN." },
          quantity: { type: "integer", description: "Requested unit quantity (>= 1)." },
        },
        required: ["part_number", "quantity"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_all_price_breaks",
      description:
        "Retrieve all published volume pricing tiers for a part, optionally filtered by min/max quantity.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          part_number: { type: "string" },
          min_quantity: { type: "integer", description: "Optional lower bound filter." },
          max_quantity: { type: "integer", description: "Optional upper bound filter." },
        },
        required: ["part_number"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_live_inventory",
      description: "Retrieve current catalogue inventory / availability for a part from Rochester commerce APIs.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          part_number: { type: "string" },
        },
        required: ["part_number"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "verify_product_quote",
      description:
        "Re-fetch live catalogue pricing for a part/qty and compare with a previously quoted unit price when provided.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          part_number: { type: "string" },
          quantity: { type: "integer" },
          previous_price: { type: "number", description: "Previously quoted USD unit price, if any." },
        },
        required: ["part_number", "quantity"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "compare_quantity_prices",
      description: "Compare unit pricing for multiple quantities of the same part.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          part_number: { type: "string" },
          quantities: {
            type: "array",
            items: { type: "integer" },
            minItems: 2,
            maxItems: 12,
          },
        },
        required: ["part_number", "quantities"],
      },
    },
  },
];

function toolCacheKey(name, args = {}) {
  const part = normalizePartKey(args.part_number || "");
  const qty = args.quantity != null ? String(args.quantity) : "";
  const minQ = args.min_quantity != null ? String(args.min_quantity) : "";
  const maxQ = args.max_quantity != null ? String(args.max_quantity) : "";
  const qs = Array.isArray(args.quantities) ? args.quantities.join(",") : "";
  const prev = args.previous_price != null ? String(args.previous_price) : "";
  return `roc|tool|v1|${name}|${part}|q:${qty}|${minQ}|${maxQ}|${qs}|${prev}`;
}

function filterTiersByRange(tiers, minQuantity, maxQuantity) {
  let list = Array.isArray(tiers) ? [...tiers] : [];
  if (minQuantity != null && Number.isFinite(minQuantity)) {
    list = list.filter((t) => t.maxQuantity == null || t.maxQuantity >= minQuantity);
  }
  if (maxQuantity != null && Number.isFinite(maxQuantity)) {
    list = list.filter((t) => t.minQuantity <= maxQuantity);
  }
  return list;
}

function priceRowForQuantity(record, quantity) {
  const tiers = record?.priceTiers || [];
  const tier = tierForQuantity(tiers, quantity);
  const unit = tier?.unitPrice ?? record?.unitPriceUsd ?? null;
  return {
    quantity,
    tierLabel: tier ? tierRangeLabel(tier) : "",
    unitPriceUsd: unit,
    extendedPriceUsd: unit != null && quantity != null ? unit * quantity : null,
    currency: record?.currency || "USD",
  };
}

function partKeysEquivalent(a = "", b = "") {
  const ka = normalizePartKey(a);
  const kb = normalizePartKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const stripRoc = (k) => k.replace(/roc$/i, "");
  return stripRoc(ka) === stripRoc(kb);
}

/** Bind tool lookups to the pipeline-resolved MPN when the model picks a stale thread part. */
export function resolveCommerceToolPartNumber(args = {}, ctx = {}) {
  const requested = String(args.part_number || "").trim();
  const active = String(ctx.activePart || ctx.topicHint || ctx.resolvedPart || "").trim();
  const userNamed = extractRequestedCatalogPart(ctx.userQuery || "");
  if (userNamed) return userNamed;
  if (!active) return requested;
  if (!requested || !partKeysEquivalent(requested, active)) return active;
  return requested;
}

async function getRecord(ctx, partNumber, { bypassCache = false } = {}) {
  return loadRochesterCommerceRecord({
    partNumber,
    clientConfig: ctx.clientConfig,
    fetchImpl: ctx.fetchImpl || fetch,
    bypassCache,
    timeoutMs: ctx.timeoutMs,
  });
}

async function runTool(name, args = {}, ctx = {}) {
  const resolvedPart = resolveCommerceToolPartNumber(args, ctx);
  const part = String(resolvedPart || args.part_number || "").trim();
  if (!part) {
    return { ok: false, error: "part_number is required." };
  }
  const toolArgs = { ...args, part_number: part };
  const modelPart = String(args.part_number || "").trim();
  const partCorrected =
    modelPart && part && !partKeysEquivalent(modelPart, part)
      ? { model_part_number: modelPart, used_part_number: part }
      : null;

  const alwaysFresh = name === "verify_product_quote" || Boolean(ctx.bypassToolCache);
  const cacheKey = toolCacheKey(name, toolArgs);
  if (!alwaysFresh) {
    const cached = structuredToolCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }

  let result;
  if (name === "get_product_price") {
    const quantity = Math.max(1, Math.floor(Number(toolArgs.quantity) || 1));
    const record = await getRecord(ctx, part, { bypassCache: false });
    if (!record) result = { ok: false, error: `No catalogue record for ${part}.` };
    else {
      const price = priceRowForQuantity(record, quantity);
      result = {
        ok: true,
        part_number: record.partNumber || part,
        ...price,
        availability: record.availability,
        sellableUnits: record.sellableUnits,
        source: record.source,
        fetchedAt: record.fetchedAt,
        ...(partCorrected ? { part_corrected: partCorrected } : {}),
      };
    }
  } else if (name === "get_all_price_breaks") {
    const record = await getRecord(ctx, part, { bypassCache: false });
    if (!record) result = { ok: false, error: `No catalogue record for ${part}.` };
    else {
      const tiers = filterTiersByRange(
        record.priceTiers,
        toolArgs.min_quantity,
        toolArgs.max_quantity
      );
      result = {
        ok: true,
        part_number: record.partNumber || part,
        currency: record.currency || "USD",
        tiers,
        tierCount: tiers.length,
        hasCompleteTierData: tiers.length > 0,
        source: record.source,
        fetchedAt: record.fetchedAt,
        ...(partCorrected ? { part_corrected: partCorrected } : {}),
      };
    }
  } else if (name === "get_live_inventory") {
    const record = await getRecord(ctx, part, { bypassCache: false });
    if (!record) result = { ok: false, error: `No catalogue record for ${part}.` };
    else {
      result = {
        ok: true,
        part_number: record.partNumber || part,
        availability: record.availability,
        sellableUnits: record.sellableUnits,
        totalInventoryRaw: record.totalInventoryRaw,
        stockingOptions: record.stockingOptions,
        source: record.source,
        fetchedAt: record.fetchedAt,
      };
    }
  } else if (name === "verify_product_quote") {
    const quantity = Math.max(1, Math.floor(Number(args.quantity) || 1));
    const record = await getRecord(ctx, part, { bypassCache: true });
    if (!record) result = { ok: false, error: `No catalogue record for ${part}.` };
    else {
      const live = priceRowForQuantity(record, quantity);
      const previous = args.previous_price != null ? Number(args.previous_price) : null;
      const matches =
        previous == null || live.unitPriceUsd == null
          ? null
          : Math.abs(live.unitPriceUsd - previous) < 0.011;
      result = {
        ok: true,
        part_number: record.partNumber || part,
        quantity,
        liveUnitPriceUsd: live.unitPriceUsd,
        previousUnitPriceUsd: Number.isFinite(previous) ? previous : null,
        priceMatchesPrevious: matches,
        tierLabel: live.tierLabel,
        availability: record.availability,
        source: record.source,
        fetchedAt: record.fetchedAt,
      };
    }
  } else if (name === "compare_quantity_prices") {
    const quantities = (Array.isArray(args.quantities) ? args.quantities : [])
      .map((q) => Math.floor(Number(q)))
      .filter((q) => Number.isFinite(q) && q >= 1)
      .slice(0, 12);
    if (quantities.length < 2) {
      result = { ok: false, error: "Provide at least two quantities." };
    } else {
      const record = await getRecord(ctx, part, { bypassCache: false });
      if (!record) result = { ok: false, error: `No catalogue record for ${part}.` };
      else {
        const rows = quantities.map((q) => priceRowForQuantity(record, q));
        result = {
          ok: true,
          part_number: record.partNumber || part,
          comparisons: rows,
          source: record.source,
          fetchedAt: record.fetchedAt,
        };
      }
    }
  } else {
    result = { ok: false, error: `Unknown tool: ${name}` };
  }

  if (!alwaysFresh && result?.ok) structuredToolCache.set(cacheKey, result);
  return result;
}

export async function executeRochesterCommerceTool(toolName, rawArgs, ctx = {}) {
  let args = rawArgs;
  if (typeof rawArgs === "string") {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      return JSON.stringify({ ok: false, error: "Invalid tool arguments JSON." });
    }
  }
  const out = await runTool(String(toolName || ""), args || {}, ctx);
  return JSON.stringify(out);
}

function replaceOrAppendVolumePricingTable(text = "", table = "") {
  const block = String(table || "").trim();
  if (!block) return String(text || "");
  let body = dedupeVolumePricingMarkdown(String(text || ""));
  const tableBlockRe =
    /(?:\n|^)(?:#{1,3}\s*Volume pricing[^\n]*\n+)?\|[^\n]*\bQuantity\b[^\n]*\|[^\n]*\bUnit\s+[Pp]rice[^\n]*\|\s*\n\|[^\n]+\|\s*\n(?:\|[^\n]+\|\s*\n)+/;
  if (tableBlockRe.test(body)) {
    return body.replace(tableBlockRe, `\n${block}\n`).trimEnd();
  }
  const sep = body.endsWith("\n") || !body ? "" : "\n";
  return `${body.trimEnd()}${sep}${block.startsWith("\n") ? block : `\n${block}`}`.trimEnd();
}

/**
 * Replace LLM-rounded pricing tables with tiers from commerce tool JSON (full precision).
 */
export function applyAuthoritativeCommercePricingFromTools(text = "", toolResults = []) {
  let out = dedupeVolumePricingMarkdown(String(text || ""));
  const list = Array.isArray(toolResults) ? toolResults : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const tr = list[i];
    const name = String(tr?.name || "");
    const raw = tr?.result ?? tr?.resultPreview;
    if (!raw) continue;
    let payload;
    try {
      payload = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      continue;
    }
    if (!payload?.ok) continue;
    if (name === "get_product_price" && payload.unitPriceUsd != null) {
      const formatted = formatUsdAmount(payload.unitPriceUsd);
      out = out
        .replace(/\*\*Unit price:\*\*\s*\$[0-9,]+(?:\.[0-9]+)?/gi, `**Unit price:** ${formatted}`)
        .replace(/\*\*\$[0-9,]+(?:\.[0-9]+)?\*\*\s*(?:USD\s+)?(?:each|per unit)/gi, `**${formatted}** each`);
    }
    if (name === "get_all_price_breaks" || name === "compare_quantity_prices") {
      const table = formatCommerceToolTableFromPayload(payload);
      if (!table) continue;
      out = replaceOrAppendVolumePricingTable(out, table);
    }
  }
  return dedupeVolumePricingMarkdown(out);
}

/** Deterministic markdown table when the model asks for tabular pricing in the final pass. */
export function formatCommerceToolTableFromPayload(payload = {}) {
  const tiers = payload.tiers;
  if (Array.isArray(tiers) && tiers.length) {
    return formatNormalizedTiersMarkdownTable(tiers);
  }
  const comparisons = payload.comparisons;
  if (Array.isArray(comparisons) && comparisons.length) {
    const lines = ["", "## Volume pricing", "", "| Quantity | Unit price | Extended |", "| --- | --- | --- |"];
    for (const row of comparisons) {
      const q = row.quantity;
      const unit = row.unitPriceUsd != null ? formatUsdAmount(row.unitPriceUsd) : "—";
      const ext =
        row.extendedPriceUsd != null ? formatUsdAmount(row.extendedPriceUsd) : "—";
      const label = row.tierLabel ? `${q.toLocaleString("en-US")} (${row.tierLabel})` : String(q);
      lines.push(`| ${label} | ${unit} | ${ext} |`);
    }
    return lines.join("\n");
  }
  return "";
}
