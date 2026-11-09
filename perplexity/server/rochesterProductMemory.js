/**
 * Per-product conversation memory — attributes stay bound to one MPN; merge, never wipe.
 */
import {
  buildUnderspecifiedComparisonReply,
  collectRecentAssistantProductOrder,
  collectUserIntroducedParts,
  isComparisonOrPluralReferenceQuery,
  isComparisonSummaryRequest,
  isOrdinalProductReferenceQuery,
  parseProductListingTableHeader,
  parseRequestedUnitCount as parseRequestedUnitCountShared,
  pendingCommerceQuantityAwaitingMpn,
  resolveComparisonPairFromThread,
  resolveOrdinalProductIndex,
} from "./conversationEntities.js";
import {
  isAttributeFacetQuestion,
  collectCanonicalAssistantProductOrder,
  isDenialReassuranceFollowUp,
  isPartIdentityConfirmationFollowUp,
} from "./conversationContext.js";
import { resolveActivePartForFollowUp } from "./conversationEntityResolve.js";
import {
  parsePublishedPriceTiers,
  tierRangeLabel,
  formatCountEn,
  formatUsdAmount,
  formatPriceTiersMarkdownTable,
} from "./rochesterPricingPresentation.js";
import { extractPartCandidates, normalizePartKey } from "./partNumbers.js";
import {
  isBetterCatalogRowForOpn,
  partFromCatalogRow,
} from "./rochesterCatalogExtract.js";

function extractLastUserQuery(messages = []) {
  const lastUser = [...messages].reverse().find((m) => m?.role === "user");
  return lastUser ? String(lastUser.content || "").trim() : "";
}

const FACET_LABEL = {
  partNumber: "Part Number",
  rochesterSku: "Rochester SKU",
  manufacturer: "Manufacturer",
  category: "Category",
  technologySubcategory: "Technology Subcategory",
  technologyGroup: "Technology Group",
  genericPn: "Generic PN",
  lifecycle: "Manufacturer life cycle",
  package: "Package",
  packaging: "Packaging",
  description: "Description",
  msl: "Moisture sensitivity",
  rohs: "RoHS",
  leadFree: "Lead-free",
  stock: "Stock",
  price: "Price",
  priceTiers: "Published price tiers",
  voltage: "Voltage",
  frequency: "Frequency",
  memory: "Memory",
  eccn: "ECCN",
  hts: "HTS",
  tls360: "TLS360",
};

const COMPARISON_ROW_KEYS = [
  "category",
  "package",
  "manufacturer",
  "memory",
  "voltage",
  "frequency",
  "price",
  "stock",
  "rohs",
  "leadFree",
  "description",
];

function emptyRecord(part = "") {
  return { partNumber: part, fields: Object.create(null) };
}

function normalizeFieldValue(raw = "") {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .replace(/\s+\./g, ".")
    .trim();
}

function valuesEqual(a, b) {
  const x = normalizeFieldValue(a).toLowerCase();
  const y = normalizeFieldValue(b).toLowerCase();
  if (!x || !y) return x === y;
  if (x === y) return true;
  if (/^\$/.test(x) && /^\$/.test(y)) return x === y;
  return false;
}

/** Add a value to one product field; keep prior values; record conflicts instead of overwriting. */
export function assignProductField(rec, fieldKey, rawValue) {
  if (!rec || !fieldKey) return;
  const val = normalizeFieldValue(rawValue);
  if (!val || /^unknown$|^not listed$|^n\/a$/i.test(val)) return;
  if (!rec.fields[fieldKey]) rec.fields[fieldKey] = { values: [] };
  const bucket = rec.fields[fieldKey];
  if (bucket.values.some((v) => valuesEqual(v, val))) return;
  bucket.values.push(val);
  if (fieldKey === "partNumber") rec.partNumber = bucket.values[0];
}

export function getFieldValues(rec, fieldKey) {
  if (!rec?.fields?.[fieldKey]?.values?.length) return [];
  return [...rec.fields[fieldKey].values];
}

export function getPrimaryField(rec, fieldKey) {
  const vals = getFieldValues(rec, fieldKey);
  return vals[0] || "";
}

function fieldKeyFromLabel(label = "") {
  const l = String(label).replace(/\*+/g, "").trim().toLowerCase();
  if (/^manufacturer opn$|^part number$|^opn$/.test(l)) return "partNumber";
  if (/rochester sku|^sku$/.test(l)) return "rochesterSku";
  if (/^manufacturer$/.test(l)) return "manufacturer";
  if (/^category$/.test(l)) return "category";
  if (/technology\s*subcategory/.test(l)) return "technologySubcategory";
  if (/technology\s*group/.test(l)) return "technologyGroup";
  if (/^generic\s*pn$/.test(l)) return "genericPn";
  if (/manufacturer\s*life\s*cycle|life\s*cycle/.test(l)) return "lifecycle";
  if (/^package$/.test(l)) return "package";
  if (/^description$/.test(l)) return "description";
  if (/moisture\s*sensitivity/.test(l)) return "msl";
  if (/^rohs$/.test(l)) return "rohs";
  if (/lead[- ]?free/.test(l)) return "leadFree";
  if (/availability|^stock/.test(l)) return "stock";
  if (/inventory on hand|total inventory/.test(l)) return "stock";
  if (/price\s*(?:tiers?|breaks?|ranges?)/.test(l)) return "priceTiers";
  if (/price|pricing/.test(l)) return "price";
  if (/packaging/.test(l)) return "packaging";
  if (/^voltage|^operating voltage/.test(l)) return "voltage";
  if (/^frequency/.test(l)) return "frequency";
  if (/^memory|memory capacity/.test(l)) return "memory";
  if (/^eccn$/.test(l)) return "eccn";
  if (/^hts$/.test(l)) return "hts";
  if (/^tls360$/.test(l)) return "tls360";
  return "";
}

function recordForPart(memory, part) {
  const key = normalizePartKey(part);
  if (!key) return null;
  if (!memory.byPart.has(key)) {
    memory.byPart.set(key, emptyRecord(part));
  }
  return memory.byPart.get(key);
}

function ingestCatalogSnippet(memory, part, snippet = "") {
  const rec = recordForPart(memory, part);
  if (!rec || !snippet) return;
  for (const line of String(snippet).split("\n")) {
    const trimmed = line.trim();
    if (/\blast\s*time\s*(buy|ship)\b/i.test(trimmed)) continue;
    const m = /^([^:]+):\s*(.+)$/.exec(trimmed);
    if (!m) continue;
    const fk = fieldKeyFromLabel(m[1]);
    if (fk) assignProductField(rec, fk, m[2]);
  }
}

const LINE_LABEL_PATTERNS = [
  ["manufacturer", /\bmanufacturer\s*:\s*([^|—–,\n]+)/i],
  ["package", /\bpackage\s*:\s*([^|—–,\n]+)/i],
  ["category", /\bcategory\s*:\s*([^|—–,\n]+)/i],
  ["stock", /\b(?:stock|availability)\s*:\s*([^|—–,\n]+)/i],
  ["price", /\b(?:price|pricing)\s*:\s*([^|—–,\n]+)/i],
  ["rohs", /\brohs\s*:\s*([^|—–,\n]+)/i],
  ["description", /\bdescription\s*:\s*([^|—–,\n]+)/i],
];

/** Bind labeled/em-dash attributes on one list line to a single MPN. */
function ingestAttributesForListLine(memory, lineText = "", part = "") {
  const rec = recordForPart(memory, part);
  if (!rec || !lineText) return;
  assignProductField(rec, "partNumber", part);

  for (const [fieldKey, pattern] of LINE_LABEL_PATTERNS) {
    const m = pattern.exec(lineText);
    if (m) assignProductField(rec, fieldKey, m[1].replace(/\*+/g, "").trim());
  }

  if (getPrimaryField(rec, "manufacturer")) return;
  const manuBetween = /[—–-]\s*\*?\*?\s*([^—–|*\n]{2,80}?)\s*(?:\*?\*?\s*[—–-]\s*Package\s*:|$)/i.exec(
    lineText
  );
  if (manuBetween) {
    const value = manuBetween[1].replace(/\*+/g, "").trim();
    if (value && !extractPartCandidates(value, { max: 1 }).length) {
      assignProductField(rec, "manufacturer", value);
    }
  }
}

function ingestProductListingTable(memory, body = "") {
  let cols = null;
  for (const line of String(body).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.includes("|")) continue;
    const cells = trimmed
      .split("|")
      .map((c) => c.trim())
      .filter(Boolean);
    if (cells.length < 3 || cells.every((c) => /^:?-{3,}:?$/.test(c))) continue;
    if (/part\s*number/i.test(cells.join(" "))) {
      cols = parseProductListingTableHeader(cells);
      continue;
    }
    if (!cols || !/^\d+$/.test(cells[0])) continue;
    const partCell = cells[cols.part >= 0 ? cols.part : 1] || "";
    const [part] = extractPartCandidates(partCell, { max: 1 });
    if (!part) continue;
    const rec = recordForPart(memory, part);
    assignProductField(rec, "partNumber", part);
    if (cols.manufacturer >= 0 && cells[cols.manufacturer]) {
      assignProductField(rec, "manufacturer", cells[cols.manufacturer]);
    }
    if (cols.package >= 0 && cells[cols.package]) {
      assignProductField(rec, "package", cells[cols.package]);
    }
    if (cols.category >= 0 && cells[cols.category]) {
      assignProductField(rec, "category", cells[cols.category]);
    }
    if (cols.description >= 0 && cells[cols.description]) {
      assignProductField(rec, "description", cells[cols.description]);
    }
    if (cols.stock >= 0 && cells[cols.stock]) {
      assignProductField(rec, "stock", cells[cols.stock]);
    }
    if (cols.price >= 0 && cells[cols.price]) {
      assignProductField(rec, "price", cells[cols.price]);
    }
  }
}

/** Per-MPN prose blocks (## MPN or standalone MPN line + Manufacturer: …). */
function ingestProseProductSections(memory, body = "") {
  const text = String(body || "");
  const chunks = text.split(/\n(?=#{1,3}\s+[A-Z0-9]|\n[A-Z0-9][A-Z0-9._\-/]{5,}\s*\n)/);
  for (const chunk of chunks) {
    const lines = chunk.trim().split("\n");
    if (!lines.length) continue;
    const head = lines[0].trim();
    let part = "";
    const heading = /^#{1,3}\s+(.+)$/.exec(head);
    if (heading) {
      [part] = extractPartCandidates(heading[1], { max: 1 });
    } else {
      [part] = extractPartCandidates(head, { max: 1 });
    }
    if (!part) continue;
    const rec = recordForPart(memory, part);
    assignProductField(rec, "partNumber", part);
    const kvLine =
      /^\s*(?:[-*]\s*)?(?:\*\*)?(Category|Package|Manufacturer|Product family|RoHS|Availability|Stock|Price|Pricing|Voltage|Frequency|Memory|Lead[- ]?free|Life[- ]?cycle)(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.+)$/i;
    for (let i = 1; i < lines.length; i += 1) {
      const m = kvLine.exec(lines[i].trim());
      if (!m) continue;
      const fk = fieldKeyFromLabel(m[1]);
      if (fk) assignProductField(rec, fk, m[2].replace(/\*+\s*$/, "").trim());
      else if (/product family/i.test(m[1])) assignProductField(rec, "category", m[2].trim());
    }
  }
}

function ingestAssistantText(memory, text = "", hintPart = "") {
  const body = String(text)
    .replace(/\n##\s*Related questions[\s\S]*$/i, "")
    .replace(/\n##\s*Datasheet[\s\S]*$/i, "")
    .trim();
  ingestProductListingTable(memory, body);
  ingestProseProductSections(memory, body);
  const parts = extractPartCandidates(body, { max: 4 });
  const primary = hintPart || parts[0] || "";
  let tablePartColumns = [];

  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    const numbered = /^(\d+)[.)]\s+(.+)$/.exec(trimmed);
    const bullet = /^(?:[-*•]|\u2022)\s+(.+)$/.exec(trimmed);
    const segment = numbered ? numbered[2] : bullet ? bullet[1] : "";
    if (segment) {
      const [linePart] = extractPartCandidates(segment, { max: 1 });
      if (linePart) ingestAttributesForListLine(memory, segment, linePart);
    }
    const dashList = /^([A-Z0-9][A-Z0-9._\-/]{4,})\s*[—–-]\s+(.+)$/.exec(trimmed);
    if (dashList) {
      ingestAttributesForListLine(memory, trimmed, dashList[1]);
    }
  }

  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.includes("|")) continue;
    const cells = trimmed
      .split("|")
      .map((c) => c.trim())
      .filter(Boolean);
    if (cells.length < 2) continue;

    // Comparison tables identify each product in the header. Preserve that
    // column-to-part binding when ingesting later rows.
    if (/^attribute$/i.test(cells[0])) {
      tablePartColumns = cells.slice(1).map((cell) =>
        extractPartCandidates(cell, { max: 1 })[0] || ""
      );
      continue;
    }
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;

    const fk = fieldKeyFromLabel(cells[0]);
    if (!fk) {
      tablePartColumns = [];
      continue;
    }

    if (tablePartColumns.length && cells.length > 2) {
      for (let i = 1; i < cells.length; i += 1) {
        const rowPart = tablePartColumns[i - 1];
        if (!rowPart || !cells[i] || /^not available$/i.test(cells[i])) continue;
        assignProductField(recordForPart(memory, rowPart), fk, cells[i]);
      }
      continue;
    }

    const rowPart =
      fk === "partNumber"
        ? cells[1]
        : extractPartCandidates(cells.join(" "), { max: 1 })[0] || primary;
    const rec = recordForPart(memory, rowPart || primary);
    if (!rec) continue;
    assignProductField(rec, fk, fk === "partNumber" ? cells[1] : cells[1]);
  }

  // Single-product blocks: bind KV lines only when one MPN is in scope.
  const listParts = collectRecentAssistantProductOrder([{ role: "assistant", content: body }]);
  const kvLine =
    /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*)?(Category|Package|Manufacturer|RoHS|Availability|Stock|Price|Pricing|Voltage|Frequency|Memory|Lead[- ]?free)(?:\*\*)?\s*:\s*(?:\*\*)?\s*([^\n|]+)/gi;
  let m;
  if (primary) {
    const rec = recordForPart(memory, primary);
    while (rec && (m = kvLine.exec(body))) {
      const fk = fieldKeyFromLabel(m[1]);
      if (fk) assignProductField(rec, fk, m[2].replace(/\*+\s*$/, ""));
    }
    ingestCommerceProse(memory, body, primary);
  }

  const memFromDesc = /\b(\d+\s*k\s*[×x]\s*\d+|\d+\s*kb(?:it)?|\d+\s*mb)\b/i.exec(body);
  if (primary && memFromDesc) {
    assignProductField(recordForPart(memory, primary), "memory", memFromDesc[0]);
  }

  if (primary) recordForPart(memory, primary);
}

/** Commerce-style assistant prose (stock/price sentences without "Stock:" labels). */
function ingestCommerceProse(memory, body = "", part = "") {
  const rec = recordForPart(memory, part);
  if (!rec || !body) return;
  const text = String(body);
  const stockListed = /\blists?\s+([\d,]+)\s+in stock\b/i.exec(text);
  if (stockListed) assignProductField(rec, "stock", stockListed[1].replace(/,/g, ""));
  const stockPlain = /\b([\d,]+)\s+units?\s+in stock\b/i.exec(text);
  if (stockPlain && !getPrimaryField(rec, "stock")) {
    assignProductField(rec, "stock", stockPlain[1].replace(/,/g, ""));
  }
  if (!getPrimaryField(rec, "stock")) {
    const stockShort = /\b([\d,]+)\s+in stock\b/i.exec(text);
    if (stockShort) assignProductField(rec, "stock", stockShort[1].replace(/,/g, ""));
  }
  const unitPrice = /\bat\s+\$([\d,.]+)\s+each\b/i.exec(text);
  if (unitPrice) assignProductField(rec, "price", `$${unitPrice[1]}`);
  const unitPriceBold = /unit price is \*\*\$([\d,.]+)\*\*/i.exec(text);
  if (unitPriceBold && !getPrimaryField(rec, "price")) {
    assignProductField(rec, "price", `$${unitPriceBold[1]}`);
  }
  const eachBold = /\*\*\$([\d,.]+)\*\*\s*\([^)]*quantity tier\)/i.exec(text);
  if (eachBold && !getPrimaryField(rec, "price")) {
    assignProductField(rec, "price", `$${eachBold[1]}`);
  }
}

/** Build memory from the full thread (each MPN keeps its own attribute map). */
export function buildRochesterProductMemory(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const memory = {
    byPart: new Map(),
    userPartOrder: collectUserIntroducedParts(list),
    assistantProductOrder: collectRecentAssistantProductOrder(list),
    activePart: "",
    previousPart: "",
  };

  let lastUserPart = "";
  for (const msg of list) {
    if (!msg) continue;
    if (msg.role === "user") {
      const [p] = extractPartCandidates(String(msg.content || ""), { max: 1 });
      if (p) lastUserPart = p;
      continue;
    }
    if (msg.role !== "assistant") continue;
    ingestAssistantText(memory, msg.content, lastUserPart);
  }

  for (const part of memory.userPartOrder) {
    recordForPart(memory, part);
  }

  memory.canonicalListOrder = collectCanonicalAssistantProductOrder(list);
  memory.assistantProductOrder =
    memory.canonicalListOrder.length >= 2
      ? memory.canonicalListOrder
      : collectRecentAssistantProductOrder(list);

  memory.activePart = resolveActivePartForFollowUp(list, extractLastUserQuery(list));
  memory.cheapestPart = "";
  const order = memory.assistantProductOrder;
  const priced = [];
  for (const part of order) {
    const p = parseUnitPriceUsd(getPrimaryField(getProductRecord(memory, part), "price"));
    if (p != null) priced.push({ part, p });
  }
  if (priced.length) {
    priced.sort((a, b) => a.p - b.p);
    memory.cheapestPart = priced[0].part;
  }

  if (order.length >= 2) {
    const activeKey = normalizePartKey(memory.activePart);
    const idx = order.findIndex((p) => normalizePartKey(p) === activeKey);
    memory.previousPart = idx > 0 ? order[idx - 1] : order[order.length - 2] || "";
  }

  return memory;
}

export function getProductRecord(memory, part = "") {
  const key = normalizePartKey(part);
  return key ? memory?.byPart?.get(key) || null : null;
}

export function formatFieldAnswer(rec, fieldKey) {
  const label = FACET_LABEL[fieldKey] || fieldKey;
  const vals = getFieldValues(rec, fieldKey);
  if (!vals.length) return null;
  if (vals.length === 1) {
    if (fieldKey === "manufacturer") {
      const p = rec.partNumber || "";
      return p
        ? `The manufacturer of **${p}** is **${vals[0]}**.`
        : `Manufacturer: **${vals[0]}**.`;
    }
    if (fieldKey === "description" && vals[0].length > 120) {
      return `${label}: ${vals[0].slice(0, 117)}…`;
    }
    if (fieldKey === "voltage" && /operating/i.test(String(rec._voltageQuery || ""))) {
      return `The listed voltage rating is ${vals[0]}.`;
    }
    return `${label}: ${vals[0]}.`;
  }
  if (fieldKey === "stock") {
    return `The stock information is conflicting: one record shows ${vals[0]}, while another lists ${vals[1] || vals.slice(1).join(", ")}.`;
  }
  return `The ${label.toLowerCase()} information is conflicting: ${vals.join(" / ")}.`;
}

export function isFacetAttributeFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 240) return false;
  if (isAttributeFacetQuestion(q)) return true;
  if (isOrdinalProductReferenceQuery(q)) return true;
  if (/\b(who|what)\s+is\b/i.test(q) && /\b(manufacturer|category|package|rohs|description|voltage)\b/i.test(q)) {
    return true;
  }
  if (requiresFreshCatalogSearch(q)) return false;
  if (/\b(stock|availability|price|pricing|inventory|in stock|units available)\b/i.test(q)) {
    return false;
  }
  if (/\b(full|complete|all)\s+(spec|detail)/i.test(q)) return false;
  if (/\b(give|show|list|tell me)\s+(me\s+)?(the\s+)?(spec|detail)/i.test(q)) return false;
  if (isComparisonOrPluralReferenceQuery(q) && !/\b(its|their)\b/i.test(q)) return false;
  return (
    (/\b(this|that)\s+product\b/i.test(q) &&
      /\b(rohs|lead[- ]?free|package|compliant|eccn|hts)\b/i.test(q)) ||
    (/\b(is that|is this|is it)\b/i.test(q) &&
      /\bpart\b/i.test(q) &&
      /\b(stmicro|stmicroelectronics|manufacturer|made by)\b/i.test(q)) ||
    /\b(is|are)\b[\s\S]{0,50}\brohs\b/i.test(q) ||
    /\b(what is|what's|and)\s+(its|their|the)\s+(category|package|manufacturer|rohs|description|voltage|frequency|memory|price|stock)\b/i.test(
      q
    ) ||
    /\bwhat about\s+(its|their|the)\s+(category|package|manufacturer|rohs|description|voltage|frequency|memory)\b/i.test(
      q
    ) ||
    /\b(its|their)\s+(category|package|manufacturer|rohs|voltage|frequency|memory|price|stock)\b/i.test(q) ||
    /\bwhat was its\s+(category|package|price|stock|voltage)\b/i.test(q) ||
    /\boperating voltage\b/i.test(q)
  );
}

/** Temperature/voltage/current/etc. — not a procurement quantity. */
export function isEngineeringSpecNumericTurn(text = "") {
  const q = String(text || "").trim();
  if (!q) return false;
  if (/[°º]\s*[cf]\b|[°º][cf]\b/i.test(q)) return true;
  if (/\b(?:celsius|fahrenheit|kelvin)\b/i.test(q)) return true;
  if (
    /\b(?:operat(?:e|ing|ion)|storage|ambient|junction|extended|industrial|military)\b/i.test(q) &&
    /\b(?:temp|temperature)\b/i.test(q)
  ) {
    return true;
  }
  if (/\b(?:must|should|needs?\s+to|has\s+to)\s+(?:operate|work|run|function|survive)\s+(?:at|down\s+to|from|over|up\s+to|between)\b/i.test(q)) {
    return true;
  }
  if (/\b(?:operate|operating)\s+at\b/i.test(q)) return true;
  if (
    /\b[-−]?\d+(?:\.\d+)?\s*(?:mv|v|kv|ma|ua|µa|a|hz|khz|mhz|ghz|pf|nf|uf|µf|mf|uh|mh|ppm|db|ohm|Ω|kohm|mohm|bits?|kb|mb)\b/i.test(q)
  ) {
    return true;
  }
  return false;
}

export function isStockOrPriceFollowUp(text = "") {
  const q = String(text || "").trim().toLowerCase();
  if (!q || q.length > 160) return false;
  if (isCommerceConfirmationFollowUp(text)) return true;
  if (isCommercePricingTableFollowUp(text)) return true;
  if (isStockPriceTableRequest(text)) return true;
  return (
    /\b(stock|availability|price|pricing|inventory|in stock|how many|units available|cost)\b/.test(q) ||
    /\bhow much\b/.test(q) ||
    /\bwhat would (?:be )?(?:the )?(?:that|it|this )?cost\b/.test(q) ||
    /\bwhat(?:'s| is) the (cost|price)\b/.test(q)
  );
}

/**
 * User doubts listed inventory ("are you sure you have 9,000 units?") — not a new order quantity.
 */
export function isStockInventoryConfirmationQuestion(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 240) return false;
  if (!/\b(are you sure|you sure|really|actually|confirm)\b/i.test(q)) return false;
  return (
    /\b(?:you|we|they|there)\s+(?:have|got)\b/i.test(q) ||
    /\b(?:that|this)\s+\d[\d,]*\s*units?\b/i.test(q) ||
    (/\b\d[\d,]*\s*units?\b/i.test(q) &&
      /\b(?:have|inventory|stock|available|on hand)\b/i.test(q))
  );
}

/** Availability / stock question — not price scepticism ("Is it available?"). */
export function isInventoryAvailabilityQuestion(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 220) return false;
  if (isStockInventoryConfirmationQuestion(q)) return false;
  if (
    /\b(are you sure|you sure|correct|verify|right)\b/i.test(q) &&
    /\b(price|pricing|cost)\b/i.test(q)
  ) {
    return false;
  }
  if (/\b(?:is it|are they|is this)\s+(?:still\s+)?(?:available|in stock|orderable)\b/i.test(q)) {
    return true;
  }
  if (/\b(?:do you|have you)\s+have\s+(?:enough\s+)?(?:stock|inventory)\b/i.test(q)) return true;
  if (
    /\b(?:enough|sufficient)\s+stock\b/i.test(q) ||
    /\bstock\s+for\s+\d/i.test(q)
  ) {
    return true;
  }
  if (/\bavailability\b/i.test(q) && !/\b(price|pricing|cost|tier)\b/i.test(q)) return true;
  return false;
}

/** User doubts or asks to re-check live catalogue stock/price for the active MPN. */
export function isCommerceConfirmationFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 200) return false;
  if (isInventoryAvailabilityQuestion(q)) return false;
  if (isStockInventoryConfirmationQuestion(q)) return true;
  const priceContext = /\b(price|pricing|cost)\b/i.test(q);
  const stockContext = /\b(stock|inventory|in stock|out of stock)\b/i.test(q);
  if (priceContext && /\b(are you sure|you sure|give\s+correct|correct)\b/i.test(q)) {
    return true;
  }
  if (priceContext && /\b(?:is (?:that|this|it) (?:the )?)?correct\b/i.test(q)) return true;
  if (/\b(?:is (?:that|this) )?(?:the )?correct (?:price|pricing)\b/i.test(q)) return true;
  if (/\bcorrect price\b/i.test(q)) return true;
  if (isDenialReassuranceFollowUp(q) && !priceContext && !stockContext) return false;
  return (
    (/\b(are you sure|you sure)\b/i.test(q) && priceContext) ||
    (/\b(are you sure|you sure)\b/i.test(q) && stockContext) ||
    (/\b(is that (the )?right|give\s+correct)\b/i.test(q) && priceContext) ||
    (/\b(right now|currently|at the moment)\b/i.test(q) && stockContext)
  );
}

/** Bare "and for 1" / "what about 50" price follow-ups on the active MPN. */
export function isBareQuantityPriceFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 56) return false;
  if (isStockInventoryConfirmationQuestion(q)) return false;
  if (isEngineeringSpecNumericTurn(q)) return false;
  if (/\bhow\s+much\b/i.test(q)) return false;
  if (/\b(?:price|cost|pricing)\s+(?:of|for)\b/i.test(q)) return false;
  return (
    /^(?:and\s+)?for\s+\d{1,9}\b/i.test(q) ||
    /^(?:what|how)\s+about\s+\d{1,9}\b/i.test(q)
  );
}

/** Price/stock table follow-up with no MPN in the message (e.g. "give me table range 0-1000"). */
export function isCommercePricingTableFollowUp(text = "") {
  const q = String(text || "").trim().toLowerCase();
  if (isCompletePricingBreakRequest(text) || isStockPriceTableRequest(text)) return true;
  if (/\b(give\s+me|show\s+me|show)\b/.test(q) && /\btable\b/.test(q)) {
    if (/\b(price|pricing|tier|break|stock|unit|volume)\b/.test(q)) return true;
    if (/\d\s*[-–]\s*\d/.test(q)) return true;
    if (/\bfrom\s+\d/.test(q)) return true;
  }
  if (/\btable\b/.test(q) && /\b(range|tier|break|pricing|price)\b/.test(q)) return true;
  return false;
}

/** User wants the full volume-pricing structure (not a single qty quote). */
export function isCompletePricingBreakRequest(text = "") {
  const q = String(text || "").trim().toLowerCase();
  if (!q || q.length > 280) return false;
  if (/\b(price|pricing)\s*breaks?\b/.test(q)) return true;
  if (/\ball\s+(?:the\s+)?(?:price|pricing)\s*(?:tiers?|breaks?|levels?|steps?)\b/.test(q)) {
    return true;
  }
  if (/\b(volume|quantity)\s+pricing\b/.test(q) && /\btiers?\b/.test(q)) return true;
  if (
    /\b(price|pricing|tier|break)\b/.test(q) &&
    /\b(?:from|starting)\b/.test(q) &&
    (/\bto\b/.test(q) || /\d\s*[-–]\s*\d/.test(q))
  ) {
    return true;
  }
  return false;
}

export function isStockPriceTableRequest(text = "") {
  const q = String(text || "").trim().toLowerCase();
  if (isCompletePricingBreakRequest(text)) return true;
  return (
    /\b(table|tier(?:s)?|breakdown|price\s*list)\b/.test(q) &&
    /\b(price|pricing|stock|availability|inventory|unit)\b/.test(q)
  );
}

export function isQuantityComparisonRequest(text = "") {
  const q = String(text || "").trim();
  return (
    /\bcompare\b/i.test(q) &&
    (q.match(/\b\d[\d,]*\b/g) || []).length >= 2 &&
    /\b(price|pricing|cost|units?|qty|quantity)\b/i.test(q)
  );
}

function isExplicitTotalPriceRequestLocal(text = "") {
  const q = String(text || "").trim().toLowerCase();
  if (!q) return false;
  return (
    /\b(total|extended)\s+(?:price|cost|amount)\b/.test(q) ||
    /\bshow\s+(?:me\s+)?(?:the\s+)?total\b/.test(q) ||
    (/\bhow\s+much\b/.test(q) && /\bfor\b/.test(q) && /\b(?:units?|pieces?|pcs)\b/.test(q))
  );
}

/** Supply / fulfill / quantity follow-ups on the active MPN. */
export function isProcurementQuantityFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 220) return false;
  if (isEngineeringSpecNumericTurn(q)) return false;
  if (isBareQuantityPriceFollowUp(q)) return true;
  if (parseRequestedUnitCount(q)) return true;
  if (/\bneed\s+[\d,]+/i.test(q)) return true;
  // The quantity can be stated on the preceding turn: "I need 5,000 pieces"
  // → "What would that cost?". Route this as procurement so the live
  // catalogue price tier is used instead of a datasheet-RAG response.
  if (
    /\b(?:what|how much)\s+(?:would|will|does)\s+(?:be\s+)?(?:the\s+)?(?:total\s+)?cost\b/i.test(q) ||
    /\b(?:what|how much)\s+(?:would|will|does)\s+(?:that|it|this)\s+(?:cost|be)\b/i.test(q) ||
    /\bhow\s+much\s+(?:is|for|would)\s+(?:that|it|this|the\s+cost)\b/i.test(q) ||
    /\b(?:what(?:'s|\s+is)\s+(?:the\s+)?)?(?:total|extended)\s+cost\b/i.test(q) ||
    /\b(?:what(?:'s|\s+is)\s+(?:the\s+)?)extended\s+price\b/i.test(q)
  ) {
    return true;
  }
  if (/\b(whole|full|entire|all)\s+(of\s+the\s+)?quantity\b/i.test(q)) return true;
  if (/\bcan\s+you\s+supply\b/i.test(q)) return true;
  if (/\bfor\s+\d[\d,]*\b/i.test(q)) return true;
  if (/\b(supply|fulfill|ship|allocate)\b/i.test(q) && /\b(whole|full|all|quantity|that many|those)\b/i.test(q)) {
    return true;
  }
  return false;
}

function parseStockCountFromField(stockRaw = "") {
  const m = String(stockRaw).replace(/,/g, "").match(/(\d{1,12})/);
  return m ? parseInt(m[1], 10) : null;
}

function parseRequestedUnitCount(text = "") {
  const raw = String(text || "");
  if (isEngineeringSpecNumericTurn(raw)) return null;
  const shared = parseRequestedUnitCountShared(raw);
  if (shared) return shared;
  const q = raw.replace(/,/g, "");

  let m = q.match(/\b(\d{1,9})\s*(?:units?|pcs|pieces?|qty)\b/i);
  if (m) return parseInt(m[1], 10);

  m = q.match(
    /\b(?:need|order|buy|want|purchase|require)\s+(?!to\b)(?:about|around|approximately\s+)?(\d{1,9})\b/i
  );
  if (m) return parseInt(m[1], 10);

  m = q.match(/\b(\d{1,9})\s*[- ]?\s*(?:unit|units)\s*build\b/i);
  if (m) return parseInt(m[1], 10);

  m = q.match(/\bfor\s+(\d{1,9})\b/i);
  if (m) return parseInt(m[1], 10);

  return null;
}

function resolveSellableUnitCountFromRecord(rec) {
  if (!rec) return null;
  let best = null;
  for (const v of getFieldValues(rec, "stock")) {
    const n = parseStockCountFromField(v);
    if (n != null) best = best == null ? n : Math.max(best, n);
  }
  return best;
}

function formatStockAvailabilityProse(rec, activePart = "") {
  const stockValues = getFieldValues(rec, "stock");
  const sellable = resolveSellableUnitCountFromRecord(rec);
  const statusLine = stockValues.find((v) => /stockingoptions|out of stock|in stock/i.test(v)) || stockValues[0] || "";
  const mpn = activePart ? ` for **${activePart}**` : "";
  if (sellable != null && sellable > 0) {
    if (/out of stock/i.test(statusLine) && !/in stock\s*\(/i.test(statusLine)) {
      return `Rochester's commerce record${mpn} shows **${formatCount(sellable)}** units on hand. StockingOptions is Out of Stock — confirm whether the full quantity is orderable online with Rochester before committing.`;
    }
    return `Rochester's catalogue${mpn} shows **${formatCount(sellable)}** units available (${statusLine || "in stock"}).`;
  }
  if (statusLine) return `Catalogue availability${mpn}: ${statusLine.replace(/^Availability:\s*/i, "")}.`;
  return null;
}

function buildStockPriceTableAnswer(rec, activePart = "", userQuery = "", messages = []) {
  const tiers = priceTiersFromRecord(rec);
  if (!tiers.length) return null;
  const availability = formatStockAvailabilityProse(rec, activePart);
  const table = formatPriceTiersMarkdownTable(tiers, "## Volume pricing (Rochester catalogue)");
  const requested =
    parseRequestedUnitCount(userQuery) || pendingCommerceQuantityAwaitingMpn(messages, userQuery) || lastRequestedQuantityInThread(messages);
  const lines = [];
  if (availability) lines.push(availability);
  lines.push(table);
  if (requested) {
    const tier = tierForQuantity(tiers, requested);
    if (tier) {
      lines.push(
        "",
        `For **${formatCount(requested)}** units, the applicable tier is **${tierRangeLabel(tier)}** at **${formatUsd(tier.unitPrice)}** (estimated extended **${formatUsd(tier.unitPrice * requested)}**).`
      );
    }
  }
  lines.push("", `*Source: Rochester commerce guest API catalogue row for **${activePart}**.*`);
  return lines.join("\n").trim();
}

function buildQuantityComparisonAnswer(rec, activePart = "", userQuery = "") {
  if (!isQuantityComparisonRequest(userQuery)) return null;
  const tiers = priceTiersFromRecord(rec);
  if (!tiers.length) return null;
  const nums = (userQuery.match(/\b(\d[\d,]*)\b/g) || [])
    .map((n) => parseInt(String(n).replace(/,/g, ""), 10))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (nums.length < 2) return null;
  const unique = [...new Set(nums)].slice(0, 3);
  const rows = unique.map((qty) => {
    const tier = tierForQuantity(tiers, qty);
    const unit = tier?.unitPrice ?? parseUnitPriceUsd(getPrimaryField(rec, "price"));
    const ext = unit != null ? unit * qty : null;
    return `| ${formatCount(qty)} | ${tier ? tierRangeLabel(tier) : "—"} | ${unit != null ? formatUsd(unit) : "—"} | ${ext != null ? formatUsd(ext) : "—"} |`;
  });
  const availability = formatStockAvailabilityProse(rec, activePart);
  return [
    availability || `Quantity comparison for **${activePart}** from published price tiers:`,
    "",
    "## Price comparison",
    "",
    "| Quantity | Tier | Unit price | Extended |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    `*Source: Rochester commerce catalogue for **${activePart}**.*`,
  ]
    .filter(Boolean)
    .join("\n");
}

function lastRequestedQuantityInThread(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 2; i >= 0; i--) {
    if (list[i]?.role !== "user") continue;
    const body = String(list[i].content || "");
    if (isStockInventoryConfirmationQuestion(body)) continue;
    const n = parseRequestedUnitCount(body);
    if (n) return n;
  }
  return null;
}

/** Order quantity for this turn — never treat scepticism stock counts as a new order size. */
export function resolveOrderQuantityFromTurn(userQuery = "", messages = []) {
  if (isStockInventoryConfirmationQuestion(userQuery)) {
    return lastRequestedQuantityInThread(messages);
  }
  return (
    parseRequestedUnitCount(userQuery) ||
    pendingCommerceQuantityAwaitingMpn(messages, userQuery) ||
    lastRequestedQuantityInThread(messages)
  );
}

function parsePublishedPriceTiersLocal(raw = "") {
  return parsePublishedPriceTiers(raw);
}

function priceTiersFromRecord(rec) {
  const values = getFieldValues(rec, "priceTiers");
  let best = [];
  for (const value of values) {
    const parsed = parsePublishedPriceTiersLocal(value);
    if (parsed.length > best.length) best = parsed;
  }
  return best;
}

function formatCount(n) {
  return formatCountEn(n);
}

function formatUsd(amount) {
  return formatUsdAmount(amount);
}

function tierRangeLabelLocal(tier) {
  return tierRangeLabel(tier);
}

export function tierForQuantity(tiers, quantity) {
  if (!tiers.length || quantity == null) return null;
  const qty = Math.floor(quantity);
  const hit = tiers.find(
    (tier) => qty >= tier.minQuantity && (tier.maxQuantity == null || qty <= tier.maxQuantity)
  );
  if (hit) return hit;
  if (qty < tiers[0].minQuantity) return tiers[0];
  return tiers[tiers.length - 1];
}

function parseReelQuantityFromPackaging(packagingRaw = "") {
  const text = String(packagingRaw || "");
  const m = text.replace(/,/g, "").match(/(\d{1,9})\s*(?:units?\s*)?(?:per\s*)?reel/i);
  if (m) return parseInt(m[1], 10);
  const m2 = text.replace(/,/g, "").match(/reel[^0-9]{0,24}(\d{1,9})/i);
  return m2 ? parseInt(m2[1], 10) : null;
}

/** STRICT COMMERCE MODE prose — no markdown tables (matches rochesterPrompt.js). */
export function tryAnswerProcurementFromMemory(userQuery = "", activePart = "", memory = null, messages = []) {
  const qtyFollowUp = isProcurementQuantityFollowUp(userQuery);
  const priceFollowUp = isStockOrPriceFollowUp(userQuery);
  const pendingQty = pendingCommerceQuantityAwaitingMpn(messages, userQuery);
  const confirmFollowUp = isCommerceConfirmationFollowUp(userQuery);
  const tableFollowUp = isStockPriceTableRequest(userQuery);
  const compareQty = isQuantityComparisonRequest(userQuery);
  if (
    !memory ||
    !activePart ||
    (!qtyFollowUp && !priceFollowUp && !pendingQty && !confirmFollowUp && !tableFollowUp && !compareQty)
  ) {
    return null;
  }
  const rec = getProductRecord(memory, activePart);
  if (!rec) return null;

  if (tableFollowUp) {
    const tableAnswer = buildStockPriceTableAnswer(rec, activePart, userQuery, messages);
    if (tableAnswer) return tableAnswer;
    return null;
  }
  if (compareQty) {
    return buildQuantityComparisonAnswer(rec, activePart, userQuery);
  }

  const stockValues = getFieldValues(rec, "stock");
  let stock = resolveSellableUnitCountFromRecord(rec);
  if (stock == null) {
    for (const v of stockValues) {
      const n = parseStockCountFromField(v);
      if (n != null) {
        stock = n;
        break;
      }
    }
  }
  const priceRaw = getPrimaryField(rec, "price");
  const tiers = priceTiersFromRecord(rec);
  const stockConfirmOnly = isStockInventoryConfirmationQuestion(userQuery);
  const requested = stockConfirmOnly
    ? lastRequestedQuantityInThread(messages)
    : resolveOrderQuantityFromTurn(userQuery, messages);
  const wholeQtyPhrase =
    /\b(whole|full|entire|all)\s+(of\s+the\s+)?quantity\b/i.test(userQuery) ||
    /\bsupply\s+the\s+whole\b/i.test(userQuery) ||
    /\b(can|could)\s+you\s+supply\b/i.test(userQuery);

  let targetQty = requested;
  if (wholeQtyPhrase) {
    const priorQty = lastRequestedQuantityInThread(messages);
    targetQty = priorQty ?? (stock != null ? stock : requested);
  }
  if (targetQty == null && stock == null) return null;

  const matched = tierForQuantity(tiers, targetQty);
  const unitPrice = matched?.unitPrice ?? parseUnitPriceUsd(priceRaw);
  const tierLabel = matched ? tierRangeLabel(matched) : "";
  const packaging = getPrimaryField(rec, "packaging");
  const reelQty = parseReelQuantityFromPackaging(packaging);

  const paragraphs = [];

  if (stockConfirmOnly && stock != null) {
    paragraphs.push(
      `Yes — Rochester's catalogue currently shows **${formatCount(stock)}** units in stock for **${activePart}**.`
    );
    if (targetQty != null) {
      if (targetQty <= stock) {
        paragraphs.push(
          `That inventory covers your earlier request for **${formatCount(targetQty)}** units.`
        );
      } else {
        paragraphs.push(
          `Your earlier request for **${formatCount(targetQty)}** units exceeds the quantity listed online; confirm fulfillment with Rochester before committing.`
        );
      }
    }
    paragraphs.push(
      "I'd still verify live stock with Rochester before ordering, since catalogue numbers can change.",
      "*Revalidated from the Rochester commerce catalogue record for this thread (not prior chat prose).*"
    );
    return paragraphs.join("\n\n").trim();
  } else if (stock != null && targetQty != null) {
    if (targetQty <= stock) {
      paragraphs.push(
        `Yes — Rochester's catalogue shows **${formatCount(stock)}** units in stock for **${activePart}**, which covers your request for **${formatCount(targetQty)}** units.`
      );
    } else {
      paragraphs.push(
        `Rochester's catalogue shows **${formatCount(stock)}** units in stock for **${activePart}**. That is below your request for **${formatCount(targetQty)}** units; supply beyond listed stock requires confirmation through Rochester Contact Us.`
      );
    }
  } else if (stock != null) {
    paragraphs.push(
      `Rochester's catalogue shows **${formatCount(stock)}** units in stock for **${activePart}**.`
    );
  }

  const wantsLineTotal =
    isExplicitTotalPriceRequestLocal(userQuery) ||
    /\bhow\s+much\b/i.test(userQuery) ||
    qtyFollowUp;
  if (unitPrice != null && targetQty != null) {
    const ext = unitPrice * targetQty;
    const tierPhrase = tierLabel ? ` (${tierLabel} quantity tier)` : "";
    paragraphs.push(
      `At **${formatCount(targetQty)}** pieces, the applicable unit price is **${formatUsd(unitPrice)}**${tierPhrase}` +
        (wantsLineTotal
          ? `, for a line total of **${formatUsd(ext)}** (${formatCount(targetQty)} × ${formatUsd(unitPrice)}) before shipping, taxes, and order fees.`
          : `, for an estimated extended price of about **${formatUsd(ext)}** before shipping, taxes, and order fees.`)
    );
  } else if (unitPrice != null) {
    paragraphs.push(
      `Rochester lists **${activePart}** at **${formatUsd(unitPrice)}** each` +
        (stock != null ? ` with **${formatCount(stock)}** units in stock` : "") +
        `. Share a quantity if you need an extended total.`
    );
  }

  if (
    wholeQtyPhrase &&
    reelQty &&
    targetQty != null &&
    stock != null &&
    targetQty <= stock
  ) {
    const fullReels = Math.floor(targetQty / reelQty);
    if (fullReels >= 1) {
      paragraphs.push(
        `Packaging is listed at **${formatCount(reelQty)}** units per reel, so **${formatCount(targetQty)}** units would be **${formatCount(fullReels)}** full reel(s).`
      );
    }
  }

  if (confirmFollowUp && stock == null && !unitPrice) {
    const availability = formatStockAvailabilityProse(rec, activePart);
    if (availability) paragraphs.push(availability);
  }

  if (paragraphs.length) {
    paragraphs.push(
      "I'd verify live stock and obtain a formal quote from Rochester before committing, since inventory and pricing can change."
    );
    if (confirmFollowUp) {
      paragraphs.push(
        "*Revalidated from the Rochester commerce catalogue record for this thread (not prior chat prose).*"
      );
    }
  }

  if (!paragraphs.length) return null;
  return paragraphs.join("\n\n").trim();
}

/** Follow-up about the prior multi-part table (not a live re-quote). */
const MANUFACTURER_LIST_FILTER_HINTS = [
  { re: /\bstmicro(?:electronics)?\b|\bst\s+micro\b/i, label: "STMicroelectronics" },
  { re: /\banalog\s+devices\b|\b(?:^|\s)adi(?:\s|$)/i, label: "Analog Devices" },
  { re: /\btexas\s+instruments\b/i, label: "Texas Instruments" },
  { re: /\bnational\s+semiconductor\b/i, label: "National Semiconductor" },
  { re: /\brenesas\b/i, label: "Renesas" },
  { re: /\binfineon\b/i, label: "Infineon" },
  { re: /\bmicrochip\b/i, label: "Microchip" },
  { re: /\bnxp\b/i, label: "NXP" },
];

function manufacturerFilterLabelFromQuery(q = "") {
  for (const row of MANUFACTURER_LIST_FILTER_HINTS) {
    if (row.re.test(q)) return row.label;
  }
  return "";
}

function manufacturerFieldMatchesLabel(manufacturer = "", label = "") {
  const m = String(manufacturer || "").toLowerCase();
  const l = String(label || "").toLowerCase();
  if (!m || !l) return false;
  if (m.includes(l)) return true;
  if (l.includes("stmicro") && (/\bstm\b/.test(m) || /stmicro/.test(m))) return true;
  if (l.includes("analog") && (/\banalog\b/.test(m) || /\bana\b/.test(m))) return true;
  if (l.includes("texas") && /\bti\b/.test(m)) return true;
  return false;
}

export function resolveCheapestPartFromMemory(memory = null) {
  if (memory?.cheapestPart) return memory.cheapestPart;
  const order = memory?.assistantProductOrder || [];
  const priced = [];
  for (const part of order) {
    const p = parseUnitPriceUsd(getPrimaryField(getProductRecord(memory, part), "price"));
    if (p != null) priced.push({ part, p });
  }
  if (!priced.length) return "";
  priced.sort((a, b) => a.p - b.p);
  return priced[0].part;
}

export function isDatasheetForPriorListCheapestFollowUp(text = "") {
  const q = String(text || "").trim();
  return (
    /\b(datasheet|data\s*sheet|pdf)\b/i.test(q) &&
    /\b(cheapest|lowest\s+price|least\s+expensive|lowest\s+cost)\b/i.test(q)
  );
}

export function isPriorProductListFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 200) return false;
  if (isDatasheetForPriorListCheapestFollowUp(q)) return true;
  if (/\bany\b/i.test(q) && /\bfrom\b/i.test(q) && manufacturerFilterLabelFromQuery(q)) {
    return true;
  }
  if (/\b(cheapest|lowest price|least expensive|most expensive|highest price|priciest|lowest cost)\b/i.test(q)) {
    return true;
  }
  if (
    /\b(only\s+show|show\s+only|filter\s+to|limit\s+to)\b[\s\S]{0,40}\b(in\s*stock|stock)\b/i.test(q) ||
    /^\s*only\s+in[- ]?stock\s*$/i.test(q)
  ) {
    return true;
  }
  if (/\bwhich\s+(one|part)\b/i.test(q) && /\b(cheap|price|stock|cost)\b/i.test(q)) {
    return true;
  }
  return false;
}

function parseUnitPriceUsd(raw = "") {
  const n = Number(String(raw).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Cheapest / in-stock filter against the last assistant product list in memory. */
export function tryAnswerPriorProductListFollowUp(userQuery = "", memory = null) {
  const order = memory?.assistantProductOrder || [];
  if (order.length < 2) return null;
  const q = String(userQuery || "").trim();

  if (
    /\b(only\s+show|show\s+only|filter\s+to|limit\s+to)\b[\s\S]{0,40}\b(in\s*stock|stock)\b/i.test(q) ||
    /^\s*only\s+in[- ]?stock\s*$/i.test(q)
  ) {
    const notInStock = [];
    for (const part of order) {
      const rec = getProductRecord(memory, part);
      const stock = getPrimaryField(rec, "stock");
      if (!/in stock/i.test(stock || "")) notInStock.push(part);
    }
    if (!notInStock.length) {
      return (
        `All **${order.length}** parts from the list I just showed are already marked **in stock** in the Rochester catalogue ` +
        `(${order.join(", ")}). Nothing was removed — the table was already in-stock only.`
      );
    }
    const inStock = order.filter((p) => !notInStock.includes(p));
    return `From that list, in stock: **${inStock.join(", ")}**. Not shown as in stock: ${notInStock.join(", ")}.`;
  }

  if (/\bany\b/i.test(q) && /\bfrom\b/i.test(q)) {
    const label = manufacturerFilterLabelFromQuery(q);
    if (!label) return null;
    const matches = [];
    const others = [];
    for (const part of order) {
      const rec = getProductRecord(memory, part);
      const manu = getPrimaryField(rec, "manufacturer");
      if (manufacturerFieldMatchesLabel(manu, label)) matches.push(part);
      else others.push(part);
    }
    if (!matches.length) {
      return `None of the **${order.length}** parts from the prior table are listed under **${label}** (manufacturers in that list: ${order
        .map((p) => getPrimaryField(getProductRecord(memory, p), "manufacturer") || p)
        .join("; ")}).`;
    }
    return `Yes — from the prior table, **${matches.length}** part(s) are from **${label}**: **${matches.join(", ")}**${
      others.length ? `. Others in that list are not labeled ${label} (${others.join(", ")}).` : "."
    }`;
  }

  if (/\b(cheapest|lowest price|least expensive|lowest cost)\b/i.test(q)) {
    const priced = [];
    for (const part of order) {
      const rec = getProductRecord(memory, part);
      const p = parseUnitPriceUsd(getPrimaryField(rec, "price"));
      if (p != null) priced.push({ part, p });
    }
    if (!priced.length) return null;
    priced.sort((a, b) => a.p - b.p);
    const { part, p } = priced[0];
    memory.cheapestPart = part;
    const summary = priced.map((row) => `${row.part} (${formatUsd(row.p)})`).join(", ");
    return `From the parts in the prior table, **${part}** has the lowest listed unit price at **${formatUsd(p)}**. Catalogue prices: ${summary}.`;
  }

  if (/\b(most expensive|highest price|priciest)\b/i.test(q)) {
    const priced = [];
    for (const part of order) {
      const rec = getProductRecord(memory, part);
      const p = parseUnitPriceUsd(getPrimaryField(rec, "price"));
      if (p != null) priced.push({ part, p });
    }
    if (!priced.length) return null;
    priced.sort((a, b) => b.p - a.p);
    const { part, p } = priced[0];
    return `From the prior table, **${part}** has the highest listed unit price at **${formatUsd(p)}**.`;
  }

  return null;
}

/** Stock, price, and availability are dynamic — refresh unless the user cites a prior answer. */
export function requiresFreshCatalogSearch(text = "") {
  const q = String(text || "").trim().toLowerCase();
  if (isPriorProductListFollowUp(text)) return false;
  if (isOrdinalProductReferenceQuery(text) && facetFieldFromQuery(text)) return false;
  if (
    /\bwithout\s+(performing\s+)?(another\s+)?search\b/.test(q) ||
    /\bfrom (our |the )?conversation\b/.test(q)
  ) {
    return false;
  }
  if (/\b(what was|what is|what's|who is)\s+(?:the\s+)?(manufacturer|package|category|rohs)\b/.test(q) &&
    !/\b(current|latest|now|today)\s+(stock|availability|price)\b/.test(q)
  ) {
    return false;
  }
  if (
    /\b(is that|is this|is it)\b/.test(q) &&
    /\bpart\b/.test(q) &&
    /\b(stmicro|stmicroelectronics|manufacturer|made by)\b/.test(q)
  ) {
    return false;
  }
  const dynamicField = /\b(stock|availability|price|pricing|inventory|in stock|units available|how many)\b/.test(
    q
  );
  if (!dynamicField) return false;
  if (
    /\b(you said|you told|earlier you|from (your )?last answer|what was (the )?stock|what was (the )?price)\b/.test(
      q
    ) &&
    !/\b(current|latest|now|today|right now|updated|live)\b/.test(q)
  ) {
    return false;
  }
  return true;
}

function facetFieldFromQuery(userQuery = "") {
  const q = String(userQuery).toLowerCase();
  if (
    /\b(is that|is this|is it)\b/.test(q) &&
    /\bpart\b/.test(q) &&
    (/\b(stmicro|stmicroelectronics|manufacturer|made by)\b/.test(q) ||
      manufacturerFilterLabelFromQuery(userQuery))
  ) {
    return "manufacturer_confirm";
  }
  if (/operating voltage|voltage rating|\bvoltage\b/.test(q)) return "voltage";
  if (/frequency/.test(q)) return "frequency";
  if (/memory|capacity/.test(q)) return "memory";
  if (/category/.test(q)) return "category";
  if (/package/.test(q) && !/packaging/.test(q)) return "package";
  if (/packaging/.test(q)) return "packaging";
  if (/manufacturer/.test(q)) return "manufacturer";
  if (/rohs/.test(q)) return "rohs";
  if (/lead[- ]?free/.test(q)) return "leadFree";
  if (/description/.test(q)) return "description";
  if (/price|pricing/.test(q)) return "price";
  if (/stock|availability|inventory/.test(q)) return "stock";
  if (/eccn/.test(q)) return "eccn";
  if (/hts/.test(q)) return "hts";
  return "";
}

export function tryAnswerFromProductMemory(userQuery = "", part = "", memory = null) {
  if (!memory || !part) return null;
  const field = facetFieldFromQuery(userQuery);
  if (field === "manufacturer_confirm") {
    const rec = getProductRecord(memory, part);
    if (!rec) return null;
    const label =
      manufacturerFilterLabelFromQuery(userQuery) ||
      (/\bstmicro/i.test(userQuery) ? "STMicroelectronics" : "");
    const manu = getPrimaryField(rec, "manufacturer");
    if (!label) {
      return manu
        ? `Yes — **${part}** is listed as a **${manu}** part in the Rochester catalogue.`
        : null;
    }
    if (manufacturerFieldMatchesLabel(manu, label)) {
      return `Yes — **${part}** is an **${manu || label}** part in the Rochester catalogue.`;
    }
    if (!manu && label && /^STM32/i.test(part) && /stmicro/i.test(label)) {
      return `Yes — **${part}** is an **STMicroelectronics** part in the Rochester catalogue.`;
    }
    return `No — **${part}** is listed as **${manu || "another manufacturer"}**, not **${label}**.`;
  }
  if (requiresFreshCatalogSearch(userQuery)) return null;
  if (!field) return null;
  const rec = getProductRecord(memory, part);
  if (!rec) return null;
  if (field === "voltage" && /operating/i.test(userQuery)) rec._voltageQuery = userQuery;
  return formatFieldAnswer(rec, field);
}

function isSemanticAttributeComparisonQuery(text = "") {
  const q = String(text || "");
  return (
    /\b(which one|which part)\b[\s\S]{0,80}\b(larger|greater|more|higher|lower|less|smaller|bigger)\b/i.test(
      q
    ) ||
    /\b(larger|greater|more|higher|lower|less|smaller|bigger)\s+(memory|capacity|voltage|frequency)\b/i.test(
      q
    )
  );
}

function parseMemoryBits(text = "") {
  const t = String(text || "");
  let m = /(\d+)\s*k\s*[×x]\s*(\d+)/i.exec(t);
  if (m) return Number(m[1]) * Number(m[2]) * 1024;
  m = /(\d+(?:\.\d+)?)\s*(kbit|kb|mb|mbit)/i.exec(t);
  if (m) {
    const n = Number(m[1]);
    const u = m[2].toLowerCase();
    if (u.startsWith("mb")) return n * 1_000_000;
    return n * 1024;
  }
  return null;
}

function memorySummaryForPart(part, rec) {
  const mem = getPrimaryField(rec, "memory");
  const desc = getPrimaryField(rec, "description");
  const bits = parseMemoryBits(mem) || parseMemoryBits(desc);
  const label = mem || (desc && /\d+\s*k/i.test(desc) ? desc.slice(0, 80) : "");
  return { part, label, bits, isMemoryDevice: Boolean(bits || /eeprom|flash|sram|dram|memory|nvram/i.test(`${mem} ${desc}`)) };
}

export function trySemanticComparisonAnswer(userQuery = "", messages = [], memory = null) {
  if (!memory || !isSemanticAttributeComparisonQuery(userQuery)) return null;
  const { pair } = resolveComparisonPairFromThread(messages, userQuery);
  if (pair.length !== 2) return null;
  const [a, b] = pair;
  const recA = getProductRecord(memory, a);
  const recB = getProductRecord(memory, b);
  if (!recA && !recB) return null;

  const q = String(userQuery).toLowerCase();
  if (/memory|capacity/.test(q)) {
    const ma = memorySummaryForPart(a, recA || emptyRecord(a));
    const mb = memorySummaryForPart(b, recB || emptyRecord(b));
    if (ma.bits && mb.bits) {
      const winner = ma.bits >= mb.bits ? ma : mb;
      const loser = winner.part === a ? mb : ma;
      return `${winner.part} has the larger memory capacity (${winner.label || "stored record"}). ${loser.part} is listed at ${loser.label || "a lower capacity"}.`;
    }
    if (ma.bits && !mb.bits) {
      return `${a} has the memory capacity${ma.label ? `, at ${ma.label}` : ""}. ${b} does not have a memory capacity in the stored records${mb.label ? ` (${mb.label})` : " — it is not characterized as a memory device in this thread"}.`;
    }
    if (!ma.bits && mb.bits) {
      return `${b} has the memory capacity${mb.label ? `, at ${mb.label}` : ""}. ${a} does not have a memory capacity in the stored records.`;
    }
    return null;
  }
  return null;
}

function cellForComparison(rec, fieldKey) {
  if (!rec) return "Not available";
  const vals = getFieldValues(rec, fieldKey);
  if (!vals.length) return "Not available";
  if (vals.length === 1) return vals[0];
  return vals.join(" / ");
}

export function tryBuildComparisonAnswerFromMemory(userQuery = "", messages = [], memory = null) {
  if (!memory) return null;
  if (isComparisonSummaryRequest(userQuery)) return null;
  const resolved = resolveComparisonPairFromThread(messages, userQuery);
  if (resolved.summaryOnly) return null;
  if (resolved.needsClarification) {
    const known = resolved.clarifyPrompt?.match(/\*\*([^*]+)\*\*/)?.[1] || "";
    return { clarify: buildUnderspecifiedComparisonReply(known) };
  }
  if (resolved.pair.length !== 2) return null;
  if (!isComparisonOrPluralReferenceQuery(userQuery) && !/\bcompare\b/i.test(userQuery)) {
    return null;
  }

  const [a, b] = resolved.pair;
  const recA = getProductRecord(memory, a);
  const recB = getProductRecord(memory, b);
  if (!recA || !recB) return null;
  const recHasFacts = (rec) =>
    COMPARISON_ROW_KEYS.some((key) => cellForComparison(rec, key) !== "Not available");
  if (!recHasFacts(recA) || !recHasFacts(recB)) return null;

  const rows = [];
  for (const key of COMPARISON_ROW_KEYS) {
    const left = cellForComparison(recA, key);
    const right = cellForComparison(recB, key);
    if (left === "Not available" && right === "Not available") continue;
    rows.push([FACET_LABEL[key] || key, left, right]);
  }
  if (!rows.length) return null;

  const table = [
    `## Comparison`,
    "",
    `| Attribute | ${a} | ${b} |`,
    "| --- | --- | --- |",
    ...rows.map(([attr, l, r]) => `| ${attr} | ${l} | ${r} |`),
  ].join("\n");

  return { answer: table };
}

export function tryAnswerProcurementFromCatalogResults(
  userQuery = "",
  activePart = "",
  catalogResults = [],
  messages = []
) {
  if (
    !activePart ||
    (!isProcurementQuantityFollowUp(userQuery) &&
      !isStockOrPriceFollowUp(userQuery) &&
      !isCommerceConfirmationFollowUp(userQuery) &&
      !isStockPriceTableRequest(userQuery) &&
      !isQuantityComparisonRequest(userQuery) &&
      !pendingCommerceQuantityAwaitingMpn(messages, userQuery))
  ) {
    return null;
  }
  const memory = {
    byPart: new Map(),
    userPartOrder: [],
    assistantProductOrder: [],
    activePart: "",
  };
  mergeCatalogIntoMemory(memory, catalogResults, activePart);
  return tryAnswerProcurementFromMemory(userQuery, activePart, memory, messages);
}

/** Cost/qty follow-up when catalogue search was skipped but the prior assistant turn already quoted stock/price. */
export function tryAnswerCommerceFromPriorAssistant(userQuery = "", activePart = "", messages = []) {
  if (!isProcurementQuantityFollowUp(userQuery) && !isStockOrPriceFollowUp(userQuery)) {
    return null;
  }
  const list = Array.isArray(messages) ? messages : [];
  let part = String(activePart || "").trim();
  if (!part) part = collectUserIntroducedParts(list).at(-1) || "";
  if (!part) return null;

  for (let i = list.length - 2; i >= 0; i--) {
    if (list[i]?.role !== "assistant") continue;
    const body = String(list[i].content || "");
    if (!/\bin stock\b/i.test(body) && !/\$[\d,.]+/.test(body)) continue;
    const memory = {
      byPart: new Map(),
      userPartOrder: collectUserIntroducedParts(list),
      assistantProductOrder: [],
      activePart: part,
    };
    ingestAssistantText(memory, body, part);
    const answer = tryAnswerProcurementFromMemory(userQuery, part, memory, list);
    if (answer) return answer;
    break;
  }
  return null;
}

/** Facet, semantic comparison, or stored-record comparison table — no cross-product mixing. */
export function tryMemoryDeterministicAnswer(userQuery = "", activePart = "", memory = null, messages = []) {
  const listAnswer = tryAnswerPriorProductListFollowUp(userQuery, memory);
  if (listAnswer) return listAnswer;

  let part = String(activePart || "").trim();
  const order =
    memory?.assistantProductOrder?.length >= 2
      ? memory.assistantProductOrder
      : collectCanonicalAssistantProductOrder(messages);
  const ordinalIdx = resolveOrdinalProductIndex(userQuery);
  if (!part && ordinalIdx >= 0 && order[ordinalIdx]) {
    part = order[ordinalIdx];
  }

  const procurement = tryAnswerProcurementFromMemory(userQuery, part, memory, messages);
  if (procurement) return procurement;

  const priorCommerce = tryAnswerCommerceFromPriorAssistant(userQuery, part, messages);
  if (priorCommerce) return priorCommerce;

  const knownOrder =
    memory?.assistantProductOrder?.length >= 2
      ? memory.assistantProductOrder
      : memory?.userPartOrder || collectUserIntroducedParts(messages);
  if (
    knownOrder.length > 2 &&
    /\b(the\s+)?other\s+(one|part|product)\b/i.test(String(userQuery || ""))
  ) {
    return `Which product do you mean? Please name one of: ${knownOrder.join(", ")}.`;
  }
  const comp = tryBuildComparisonAnswerFromMemory(userQuery, messages, memory);
  if (comp?.clarify) return comp.clarify;
  if (comp?.answer) return comp.answer;
  const semantic = trySemanticComparisonAnswer(userQuery, messages, memory);
  if (semantic) return semantic;
  return tryAnswerFromProductMemory(userQuery, part, memory);
}

export function formatProductMemoryForSynthesis(memory = null, options = {}) {
  if (!memory?.byPart?.size) return "";
  const activePart = options.activePart || "";
  const listOrder = memory.assistantProductOrder || [];
  const includeAll =
    options.includeAllParts ||
    isComparisonOrPluralReferenceQuery(options.userQuery || "") ||
    listOrder.length >= 2;

  const lines = [
    "CONVERSATION PRODUCT MEMORY (each attribute belongs to exactly one part — never mix fields across products):",
  ];

  const keys = includeAll
    ? (listOrder.length >= 2 ? listOrder : memory.userPartOrder)
        .map((p) => normalizePartKey(p))
        .filter(Boolean)
    : activePart
      ? [normalizePartKey(activePart)]
      : [...memory.byPart.keys()];

  const seen = new Set();
  for (const key of keys) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const rec = memory.byPart.get(key);
    if (!rec) continue;
    const part = rec.partNumber || key;
    lines.push(`--- ${part} ---`);
    for (const [fk, label] of Object.entries(FACET_LABEL)) {
      if (fk === "partNumber") continue;
      const vals = getFieldValues(rec, fk);
      if (!vals.length) continue;
      if (vals.length === 1) lines.push(`${label}: ${vals[0]}`);
      else lines.push(`${label} (conflicting): ${vals.join(" | ")}`);
    }
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

export function mergeCatalogIntoMemory(memory, catalogResults = [], part = "") {
  if (!memory) return;
  const focusKey = part ? normalizePartKey(part) : "";
  const bestByOpn = new Map();
  for (const item of catalogResults) {
    if (item?.sourceType !== "catalog" && !item?.officialCatalogRecord) continue;
    const opn = partFromCatalogRow(item);
    if (!opn) continue;
    const key = normalizePartKey(opn);
    if (focusKey && key !== focusKey) continue;
    const prev = bestByOpn.get(key);
    if (!prev || isBetterCatalogRowForOpn(item, prev)) bestByOpn.set(key, item);
  }
  for (const item of bestByOpn.values()) {
    const opn = partFromCatalogRow(item);
    if (!opn) continue;
    ingestCatalogSnippet(memory, opn, item.snippet);
  }
}
