/**
 * Rochester catalogue stock / volume pricing — consistent commas and markdown tables.
 */

export function formatCountEn(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return String(n ?? "");
  return v.toLocaleString("en-US");
}

/** Match rocelec.com table display (typically 2dp; some lines use 3–4dp). */
export const ROCHESTER_UNIT_PRICE_MAX_DECIMALS = 4;

function inferFractionDigits(value) {
  const v = Number(value);
  if (!Number.isFinite(v)) return 2;
  const s = String(value).trim();
  if (!s.includes(".")) return 2;
  const frac = s.split(".")[1]?.replace(/0+$/, "") || "";
  if (!frac.length) return 2;
  return Math.min(Math.max(frac.length, 2), ROCHESTER_UNIT_PRICE_MAX_DECIMALS);
}

export function formatUsdAmount(amount, { maxFractionDigits = ROCHESTER_UNIT_PRICE_MAX_DECIMALS } = {}) {
  const v = Number(amount);
  if (!Number.isFinite(v)) return String(amount ?? "");
  const inferred = inferFractionDigits(amount);
  const maxFrac = Math.min(
    Math.max(2, Number(maxFractionDigits) || inferred || ROCHESTER_UNIT_PRICE_MAX_DECIMALS),
    ROCHESTER_UNIT_PRICE_MAX_DECIMALS
  );
  const minFrac = Math.min(2, maxFrac);
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: minFrac, maximumFractionDigits: maxFrac })}`;
}

/** Parse "25-99 @ $6.26 · 10000+ @ $5.01" and similar catalogue strings. */
export function parsePublishedPriceTiers(raw = "") {
  const tiers = [];
  const re = /(\d[\d,]*)(?:\s*[-–]\s*(\d[\d,]*))?(\+)?\s*@\s*\$?\s*([0-9]+(?:\.[0-9]+)?)/g;
  const text = String(raw || "");
  let match;
  while ((match = re.exec(text))) {
    const minQuantity = Number(match[1].replace(/,/g, ""));
    const maxQuantity = match[2] ? Number(match[2].replace(/,/g, "")) : null;
    const unitPrice = Number(match[4]);
    if (!Number.isFinite(minQuantity) || minQuantity < 1 || !Number.isFinite(unitPrice) || unitPrice <= 0) {
      continue;
    }
    tiers.push({
      minQuantity,
      maxQuantity: Number.isFinite(maxQuantity) ? maxQuantity : null,
      unitPrice,
    });
  }
  tiers.sort((a, b) => a.minQuantity - b.minQuantity);
  return tiers;
}

export function tierRangeLabel(tier) {
  if (!tier) return "";
  if (tier.maxQuantity == null) return `${formatCountEn(tier.minQuantity)}+`;
  return `${formatCountEn(tier.minQuantity)}–${formatCountEn(tier.maxQuantity)}`;
}

export function formatPriceTiersMarkdownTable(tiers = [], heading = "## Volume pricing") {
  const list = Array.isArray(tiers) ? tiers : [];
  if (!list.length) return "";
  const lines = ["", heading, "", "| Quantity | Unit price |", "| --- | --- |"];
  for (const tier of list) {
    lines.push(`| ${tierRangeLabel(tier)} | ${formatUsdAmount(tier.unitPrice)} |`);
  }
  return lines.join("\n");
}

/** Format tier objects from commerce API the same way as parsed strings. */
export function formatNormalizedTiersMarkdownTable(tiers = []) {
  const list = (Array.isArray(tiers) ? tiers : [])
    .filter((t) => t && Number.isFinite(t.minQuantity) && Number.isFinite(t.unitPrice))
    .map((t) => ({
      minQuantity: t.minQuantity,
      maxQuantity: t.maxQuantity ?? null,
      unitPrice: t.unitPrice,
    }));
  return formatPriceTiersMarkdownTable(list);
}

export function formatPriceTiersInline(tiers = []) {
  const list = Array.isArray(tiers) ? tiers : parsePublishedPriceTiers(tiers);
  return list
    .map((tier) => `${tierRangeLabel(tier)} @ ${formatUsdAmount(tier.unitPrice)}`)
    .join(" · ");
}

/** Comma-group inventory counts and large integers in catalogue prose (not part numbers). */
export function formatCommerceNumberRuns(text = "") {
  let out = String(text || "");
  out = out.replace(/In Stock\s*\(\s*(\d{1,12})\s*\)/gi, (_, n) => `In Stock (${formatCountEn(Number(n))})`);
  out = out.replace(/\bTotal inventory on hand:\s*(\d{1,12})\b/gi, (_, n) =>
    `Total inventory on hand: ${formatCountEn(Number(n))}`
  );
  out = out.replace(/\b(\d{4,12})\s+units?\b/gi, (_, n) => `${formatCountEn(Number(n))} units`);
  return out;
}

const VOLUME_PRICING_TABLE_RE =
  /(?:\n|^)(?:#{1,3}\s*Volume pricing[^\n]*\n+)?\|[^\n]*\bQuantity\b[^\n]*\|[^\n]*\bUnit\s+[Pp]rice[^\n]*\|\s*\n\|[^\n]+\|\s*\n(?:\|[^\n]+\|\s*\n)+/g;

export function dedupeVolumePricingMarkdown(text = "") {
  let out = String(text || "");
  const matches = [...out.matchAll(VOLUME_PRICING_TABLE_RE)];
  if (matches.length <= 1) return out;
  const keepLast = matches[matches.length - 1][0].trim();
  out = out.replace(VOLUME_PRICING_TABLE_RE, "\n");
  const datasheetIdx = out.search(/\n##\s*Datasheet\b/i);
  if (datasheetIdx >= 0) {
    out = `${out.slice(0, datasheetIdx).trimEnd()}\n\n${keepLast}\n${out.slice(datasheetIdx).trimStart()}`;
  } else {
    out = `${out.trimEnd()}\n\n${keepLast}`;
  }
  return out.replace(/\n{3,}/g, "\n\n").trimEnd();
}

function appendTableIfMissing(body = "", table = "") {
  const b = String(body || "");
  const t = String(table || "").trim();
  if (!t || b.includes(t.trim())) return b;
  if (/\|\s*Quantity\s*\|[^\n]*\bUnit\s+[Pp]rice/i.test(b) && t.includes("| Quantity |")) return b;
  return `${b.trimEnd()}${t.startsWith("\n") ? "" : "\n"}${t}`.trimEnd();
}

/** Turn inline tier strings and "Price-tier list" cells into markdown tables. */
export function transformInlinePriceTierContent(text = "") {
  let out = formatCommerceNumberRuns(String(text || ""));

  out = out.replace(/\|\s*Price[- ]tier list\s*\|\s*([^|\n]+)\|/gi, (full, cell) => {
    const tiers = parsePublishedPriceTiers(cell);
    if (!tiers.length) return full.replace(cell, formatCommerceNumberRuns(cell));
    return `| Volume pricing | See table below |${formatPriceTiersMarkdownTable(tiers)}`;
  });

  out = out.replace(/(\|\s*Price tiers\s*\|\s*)([^|\n]+)(\s*\|)/gi, (full, pre, cell, post) => {
    const tiers = parsePublishedPriceTiers(cell);
    if (!tiers.length) {
      return `${pre}${formatCommerceNumberRuns(cell.trim())}${post}`;
    }
    return `${pre}See volume pricing table below${post}${formatPriceTiersMarkdownTable(tiers)}`;
  });

  const lineMatch = out.match(/(?:^|\n)Price tiers:\s*([^\n]+)/i);
  if (lineMatch && !/\|\s*Quantity\s*\|\s*Unit price/i.test(out)) {
    const tiers = parsePublishedPriceTiers(lineMatch[1]);
    if (tiers.length >= 2) {
      out = out.replace(lineMatch[0], "\nSee volume pricing below.");
      out = appendTableIfMissing(out, formatPriceTiersMarkdownTable(tiers));
    }
  }

  if (!/\|\s*Quantity\s*\|\s*Unit\s+[Pp]rice/i.test(out)) {
    const blobTiers = parsePublishedPriceTiers(out);
    if (blobTiers.length >= 3 && /\d+\s*[-–]\s*\d+\s*@/.test(out)) {
      out = appendTableIfMissing(out, formatPriceTiersMarkdownTable(blobTiers));
    }
  }

  return dedupeVolumePricingMarkdown(out);
}
