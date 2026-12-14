/**
 * Server-built Rochester answers for turns where two APIs + Groq routinely fail
 * (datasheet links, exact vs suffix match, empty markdown URLs).
 */
import {
  extractPartCandidates,
  extractRequestedCatalogPart,
  isPartLikeToken,
  normalizePartKey,
  partPrefixKey,
} from "../shared/partNumbers.js";
import { hasSpecificInformationNeed, isDocumentCitedAsEvidence } from "../intent/rochesterInformationNeed.js";
import { lookupTestpackDatasheetUrl } from "../shared/testpackDatasheetRegistry.js";
import { catalogDatasheetUrlFromSnippet, datasheetUrlMatchesPart } from "./rochesterDatasheetUrl.js";
import {
  datasheetUrlFromResult,
  formatDatasheetMarkdownSection,
  selectResultsForOfficialSources,
} from "../shared/groundedAnswerFinalize.js";
import { fetchRochesterCatalogEvidence } from "../catalog/rochesterCatalog.js";
import { rochesterNoMatchGuidance } from "./rochesterAnswerValidate.js";
import { consolidateDatasheetMarkdown } from "./rochesterDatasheetLinkInject.js";
import { productListCountFromQuery } from "../commerce/rochesterCommerceIntent.js";
import {
  isProcurementQuantityFollowUp,
  isStockOrPriceFollowUp,
  tryAnswerProcurementFromCatalogResults,
} from "../intent/rochesterProductMemory.js";
import { rochesterQueryRequestsCommerce } from "../prompts/rochesterPrompt.js";
import { maskEngineeringHowMuch } from "../intent/rochesterEngineeringSignals.js";
import { resolveCatalogListContinuation } from "../catalog/rochesterCatalogContinuation.js";
import {
  resolveLikelyCorrectedPartFromThread,
  resolveAuthoritativeListedMpnFromThread,
  resolvePartFromLastAssistant,
  pickMessageScopeForSearch,
  isTypoClarificationFollowUp,
} from "../shared/conversationContext.js";
import {
  formatCommerceNumberRuns,
  formatPriceTiersInline,
  formatPriceTiersMarkdownTable,
  formatUsdAmount,
  parsePublishedPriceTiers,
} from "../commerce/rochesterPricingPresentation.js";
import {
  buildProductListMarkdownTable,
  extractMinOutputCurrentMa,
  parseMaxUnitPriceUsd,
  productOutputCurrentMa,
  productOutputVoltageVolts,
  snippetField,
} from "../catalog/rochesterCatalogFilters.js";
import {
  catalogRowInStockScore,
  dedupeCatalogSearchResults,
} from "../catalog/rochesterCatalogExtract.js";
import {
  buildRochesterCompliancePolicyAnswer,
  isRochesterCompliancePolicyQuery,
} from "../commerce/rochesterCompliance.js";

/**
 * Turns that skip Groq and emit a server-built product table.
 * Parametric engineering searches (LDO, MOSFET, "find a …") must use Groq B2B research — not this path.
 */
export function isRochesterProductListTurn(userQuery = "", messages = null) {
  const q = String(userQuery || "").trim();
  if (!q) return false;
  if (messages && resolveCatalogListContinuation(messages, q)) return true;
  return false;
}

export function isRochesterFulfillmentGuaranteeQuery(userQuery = "") {
  const q = String(userQuery || "").trim();
  return (
    /\b(guarantee|guaranteed|promise|same[- ]?day|next[- ]?day)\b/i.test(q) &&
    /\b(deliver|ship|shipping|lead time|fulfill|allocation)\b/i.test(q) &&
    // "how much gate current can it deliver - is 1 A guaranteed?" is an electrical ask, not fulfilment
    !/\b(current|voltage|power|torque|output|drive|gate|load)\b|\d\s*(?:m|µ|u)?[AVW]\b/i.test(q)
  );
}

export function buildRochesterFulfillmentAnswer() {
  return (
    "Rochester’s published product pages show stock and packaging details, but they do not guarantee same-day shipping, delivery dates, or allocation for a specific quantity on this chat. " +
    "For fulfillment timing on large orders, contact [Rochester Electronics](https://www.rocelec.com/contact-us)."
  );
}

/** Warn when an alternate changes output voltage (e.g. 3.0 V vs 3.3 V). */
export function alternativeVoltageCompatibilityWarning(originalPart = "", alternatePart = "") {
  const reqV = productOutputVoltageVolts({ fields: { ProductCode: originalPart, Description: originalPart } });
  const altV = productOutputVoltageVolts({ fields: { ProductCode: alternatePart, Description: alternatePart } });
  if (reqV == null || altV == null) return "";
  if (Math.abs(reqV - altV) < 0.26) return "";
  return (
    `**Note:** ${alternatePart} is a **${altV} V** regulator; your request was **${reqV} V** (${originalPart}). Confirm electrical compatibility before substituting.`
  );
}

export function buildRochesterNoVerifiedProductsMessage(userQuery = "") {
  const maxPrice = parseMaxUnitPriceUsd(userQuery);
  if (maxPrice != null) {
    return (
      "I could not verify any Rochester products that are **in stock** with a **published unit price under $" +
      `${maxPrice}** from the guest catalogue API. ` +
      "Products without a shown price cannot satisfy a strict price filter. " +
      "Check individual [product pages](https://www.rocelec.com/) or [contact Rochester](https://www.rocelec.com/contact-us) for quote pricing."
    );
  }
  return "I could not verify any Rochester products matching these filters from the available Rochester catalogue pages.";
}

export function buildRochesterProductListAnswer(results = [], userQuery = "", options = {}) {
  const continuation = options.catalogContinuation || null;
  const requested =
    continuation?.count ?? productListCountFromQuery(userQuery)?.count;
  const catalogRows = dedupeCatalogSearchResults(
    (Array.isArray(results) ? results : []).filter(
      (r) => r?.sourceType === "catalog" && r?.officialCatalogRecord
    ),
    requested || 20
  );
  if (!catalogRows.length) return "";
  const rowsForTable = requested ? catalogRows.slice(0, requested) : catalogRows;
  const table = buildProductListMarkdownTable(rowsForTable, {
    requestedCount: requested,
    listingOnly: Boolean(options.listingOnly),
  });
  if (!table) return "";
  const shown = rowsForTable.length;
  const shortage = requested && catalogRows.length < requested;
  const intro = continuation
    ? shortage
      ? `Here are **${shown}** more Rochester product${shown === 1 ? "" : "s"} (only ${shown} additional matches met your prior filters):`
      : `Here are **${shown}** more verified Rochester product${shown === 1 ? "" : "s"} with the same criteria as before:`
    : shortage
      ? `Only **${shown}** verified Rochester product${shown === 1 ? "" : "s"} matched your filters:`
      : shown === 1
        ? "Here is one verified Rochester product from the live catalogue:"
        : `Here are **${shown}** verified Rochester product${shown === 1 ? "" : "s"} from the live catalogue:`;
  const minMa = extractMinOutputCurrentMa(userQuery);
  let currentNote = "";
  if (minMa != null && rowsForTable.length) {
    const meetsMin = rowsForTable.some((row) => {
      const code = snippetField(row.snippet, "Manufacturer OPN") || row.title || "";
      const desc = snippetField(row.snippet, "Description") || row.snippet || "";
      const ma = productOutputCurrentMa({ fields: { ProductCode: code, Description: desc } });
      return ma != null && ma >= minMa;
    });
    if (!meetsMin) {
      currentNote =
        `Rochester catalogue text for these rows does not list **≥ ${minMa} mA** output; confirm load current and dropout from each datasheet before use.`;
    }
  }
  return [intro, currentNote, table].filter(Boolean).join("\n\n");
}

export function isRochesterPartFamilyOptionsQuery(userQuery = "") {
  const q = String(userQuery || "").trim();
  if (!/\b(options?|variants?|what do you have|choices)\b/i.test(q)) return false;
  const part = extractPartCandidates(q, { max: 1 })[0] || "";
  const key = normalizePartKey(part);
  return key.length >= 4 && key.length <= 12 && !/\b(spec|datasheet)\b/i.test(q);
}

export function buildRochesterPartFamilyOptionsAnswer(results = [], familyToken = "") {
  const prefix = partPrefixKey(familyToken);
  const catalogRows = dedupeCatalogSearchResults(
    (Array.isArray(results) ? results : []).filter((r) => r?.sourceType === "catalog"),
    12
  ).filter((row) => {
    const blob = normalizePartKey(`${row.title || ""} ${row.snippet || ""} ${row.url || ""}`);
    return blob.includes(prefix);
  });
  if (!catalogRows.length) return "";
  const table = buildProductListMarkdownTable(catalogRows, { maxRows: Math.min(10, catalogRows.length) });
  return (
    `Rochester lists multiple **${familyToken}** variants (packaging and manufacturer OPN suffixes may differ):\n\n${table}\n\n` +
    "Confirm the exact suffix on the [product page](https://www.rocelec.com/) before ordering."
  );
}

export function isRochesterSpecAndDatasheetQuery(userQuery = "") {
  const q = String(userQuery || "").trim();
  const part = extractRequestedCatalogPart(q) || extractPartCandidates(q, { max: 1 })[0];
  if (!part) return false;
  return /\b(datasheet|data\s*sheet)\b/i.test(q) && /\b(spec|specs|specification|key spec)/i.test(q);
}

function pickCatalogRowForPart(results = [], mpn = "") {
  const catalogRows = dedupeCatalogSearchResults(
    (Array.isArray(results) ? results : []).filter((r) => r?.sourceType === "catalog"),
    8
  );
  const key = partPrefixKey(mpn);
  return (
    catalogRows.find((row) =>
      normalizePartKey(`${row.title || ""} ${row.snippet || ""}`).includes(normalizePartKey(mpn))
    ) ||
    catalogRows.find((row) =>
      normalizePartKey(`${row.title || ""} ${row.snippet || ""}`).includes(key)
    ) ||
    catalogRows[0]
  );
}

export function buildCatalogPartDetailsTable(results = [], mpn = "") {
  const match = pickCatalogRowForPart(results, mpn);
  const sn = match?.snippet || "";
  const read = (label) => snippetField(sn, label) || "";
  const lines = ["## Part details", "", "| Attribute | Value |", "|---|---|"];
  const attrs = [
    ["Manufacturer OPN", read("Manufacturer OPN")],
    ["Manufacturer", read("Manufacturer")],
    ["Technology Subcategory", read("Technology Subcategory")],
    ["Technology Group", read("Technology Group")],
    ["Category", read("Category")],
    ["Description", read("Description")],
    ["Package", read("Package")],
    ["Availability", read("Availability")],
    ["Total inventory on hand", read("Total inventory on hand")],
    ["Unit price", read("Unit price")],
    ["Manufacturer life cycle", read("Manufacturer life cycle")],
    ["RoHS", read("RoHS")],
    ["Packaging", read("Packaging")],
  ];
  for (const [label, value] of attrs) {
    if (!value) continue;
    let cell = formatCommerceNumberRuns(value);
    lines.push(`| ${label} | ${cell.replace(/\|/g, "\\|")} |`);
  }
  const tierRaw = read("Price tiers") || read("Published price tiers");
  const tiers = parsePublishedPriceTiers(tierRaw);
  if (tiers.length) {
    lines.push(`| Volume pricing | See table below |`);
    lines.push(formatPriceTiersMarkdownTable(tiers).trim());
  }
  return { table: lines.join("\n"), match, read };
}

const CLOSEST_MATCH_DETERMINISTIC_OPENERS = [
  (entered, listed) =>
    `We do not list **${entered}** exactly on Rochester's catalogue. You may have missed a letter, digit, or packaging suffix — the closest match to what you entered is **${listed}**.`,
  (entered, listed) =>
    `**${entered}** is not listed exactly on rocelec.com. The nearest Rochester catalogue line is **${listed}** — confirm the full OPN before ordering.`,
  (entered, listed) =>
    `Rochester does not show **${entered}** as an exact orderable part. The closest catalogue match is **${listed}** (suffix or packaging may differ from what you typed).`,
  (entered, listed) =>
    `I could not find **${entered}** verbatim on Rochester Electronics. A missing character at the end is common; the closest listed part is **${listed}**.`,
  (entered, listed) =>
    `There is no exact hit for **${entered}** in our catalogue. The closest suffix match we list is **${listed}**.`,
  (entered, listed) =>
    `Your entry **${entered}** does not match a Rochester line exactly — double-check spelling and suffix. The closest match is **${listed}**.`,
];

function pickClosestMatchOpener(entered = "", listed = "") {
  const list = CLOSEST_MATCH_DETERMINISTIC_OPENERS;
  // Deterministic per (entered, listed): varied wording across parts, but the
  // same input always yields the same answer (Math.random made tests flaky).
  const key = `${String(entered).trim()}|${String(listed).trim()}`;
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  const fn = list[h % list.length];
  return fn(String(entered).trim(), String(listed).trim());
}

/** 2–3 verified sentences about the listed MPN for typo / closest-match turns. */
function buildListedPartSummaryBlurb(results = [], listedPart = "") {
  const mpn = String(listedPart || "").trim();
  if (!mpn) return "";
  const { read } = buildCatalogPartDetailsTable(results, mpn);
  const sentences = [];
  const desc = read("Description");
  const mfg = read("Manufacturer");
  const cat = read("Category") || read("Technology Subcategory");
  const pkg = read("Package");
  if (desc) {
    sentences.push(desc.replace(/\s+/g, " ").trim());
  } else if (mfg && cat) {
    sentences.push(`${mfg} — ${cat}.`);
  } else if (cat) {
    sentences.push(cat);
  }
  if (pkg) sentences.push(`Listed package: ${pkg}.`);
  const stock = read("Availability");
  const inv = read("Total inventory on hand");
  if (/in stock/i.test(stock || "")) {
    sentences.push(
      inv
        ? `Rochester lists it in stock (${inv} units on hand in the catalogue).`
        : "Rochester lists it as in stock on the catalogue."
    );
  } else if (stock) {
    sentences.push(`Catalogue availability: ${stock}.`);
  }
  return sentences.filter(Boolean).slice(0, 3).join(" ");
}

/** User asked for a narrative on one MPN (not stock-only or PDF-only). */
export function isRochesterPartBriefQuery(userQuery = "") {
  const q = String(userQuery || "").trim();
  const part = extractRequestedCatalogPart(q) || extractPartCandidates(q, { max: 1 })[0];
  if (!part || q.length > 220) return false;
  if (isRochesterCatalogLookupQuery(q) || isRochesterSpecLookupQuery(q)) return false;
  return /\b(tell me about|what is|what are|describe|overview|information on|info on)\b/i.test(q);
}

const FALSE_ABSENCE_RE =
  /\b(not (?:currently )?(?:in )?continued manufacture|not available from Rochester|not listed by Rochester|cannot find this part|technical characteristics.*not available|not available from the sources)\b/i;

/** Groq sometimes denies a part that catalogue/RAG evidence still lists. */
export function answerDeniesCatalogListing(text = "", userQuery = "", results = []) {
  const q = String(userQuery || "").trim();
  if (!FALSE_ABSENCE_RE.test(String(text || ""))) return false;
  const part =
    extractRequestedCatalogPart(q) ||
    extractPartCandidates(q, { max: 1 })[0] ||
    "";
  if (!part) return false;
  const match = resolveCatalogMatchForRequest(results, part);
  if (match.listedPart) return true;
  const evidence = resolveEvidencePartMatch(results, part);
  if (evidence.listedPart) return true;
  const prefix = partPrefixKey(part);
  return (Array.isArray(results) ? results : []).some((row) => {
    const blob = normalizePartKey(`${row.title || ""} ${row.snippet || ""} ${row.listProductMpn || ""}`);
    return blob.includes(normalizePartKey(part)) || (prefix.length >= 6 && blob.includes(prefix));
  });
}

/** Prose part brief when synthesis contradicts retrieved evidence (no "Introduction" headings). */
export function buildRochesterPartResearchOverview(results = [], part = "") {
  const mpn = String(part || "").trim();
  const { match, read } = buildCatalogPartDetailsTable(results, mpn);
  const listed = read("Manufacturer OPN") || mpn;
  const mfr = read("Manufacturer");
  const desc = read("Description");
  const cat = read("Category") || read("Technology Subcategory");
  const pkg = read("Package");
  const life = read("Manufacturer life cycle");
  const rohs = read("RoHS");
  const pageUrl = String(match?.url || pickCatalogPageUrl(results, listed) || "").trim();
  const pdf = pickBestDatasheetUrl(results, listed);

  const ragRow = (Array.isArray(results) ? results : []).find(
    (row) =>
      row.sourceType === "datasheet" &&
      normalizePartKey(`${row.title || ""} ${row.listProductMpn || ""}`).includes(normalizePartKey(listed))
  );
  const ragExcerpt = String(ragRow?.snippet || "")
    .replace(/^Catalogue record:\s*/i, "")
    .replace(/Rochester product page \(not the datasheet PDF\):[^\n]+\n?/gi, "")
    .trim();

  const lead = [];
  lead.push(
    `**${listed}**${mfr ? ` is listed by Rochester as a **${mfr}** component` : " is listed in the Rochester catalogue"}${cat ? ` (${cat})` : ""}${desc ? `: ${desc.replace(/\.\s*$/, "")}.` : "."}`
  );
  if (life) lead.push(`Catalogue life-cycle field: **${life}**.`);
  if (pageUrl) lead.push(`See the [Rochester product page](${pageUrl}) for ordering context.`);

  const bullets = [];
  if (pkg) bullets.push(`- **Package:** ${pkg}`);
  if (rohs) bullets.push(`- **RoHS:** ${rohs}`);
  if (read("Technology Group")) bullets.push(`- **Technology group:** ${read("Technology Group")}`);

  let out = lead.join(" ");
  if (bullets.length) out += `\n\n${bullets.join("\n")}`;
  if (ragExcerpt && ragExcerpt.length > 80) {
    out += `\n\n${ragExcerpt.slice(0, 2400).trim()}`;
  }
  const ds = formatDatasheetMarkdownSection(listed, pdf?.url);
  if (ds) out += `\n\n${ds}`;
  return out.trim();
}

export function buildRochesterSpecAndDatasheetAnswer(results = [], part = "") {
  const mpn = String(part || "").trim();
  const { table, match, read } = buildCatalogPartDetailsTable(results, mpn);
  const pageUrl = String(match?.url || pickCatalogPageUrl(results, mpn) || "").trim();
  const pdf = pickBestDatasheetUrl(results, mpn);
  const lines = [`Verified Rochester catalogue data for **${read("Manufacturer OPN") || mpn}**:`, ""];
  if (pageUrl) lines.push(`[Product page](${pageUrl})`, "");
  const ds = formatDatasheetMarkdownSection(mpn, pdf?.url);
  if (ds) lines.push(ds, "");
  lines.push(table);
  return lines.join("\n").trim();
}

export { buildRochesterCompliancePolicyAnswer, isRochesterCompliancePolicyQuery };

/** User asked for PDF/datasheet links or named a specific orderable part. */
export function rochesterUserRequestedOfficialSources(userQuery = "", topicHint = "") {
  const q = String(userQuery || "").trim();
  if (isRochesterDatasheetTurn(q, topicHint)) return true;
  if (extractRequestedCatalogPart(q)) return true;
  if (/\b(datasheet|data\s*sheet|\bpdf\b)\b/i.test(q)) return true;
  if (topicHint && isPartLikeToken(String(topicHint))) {
    if (/\b(spec|package|pinout|stock|price|compare|alternative)\b/i.test(q)) return true;
  }
  return false;
}

/** User wants the PDF only — not a full part brief or source dump. */
export function isRochesterDatasheetTurn(userQuery = "", topicHint = "") {
  const q = String(userQuery || "").trim();
  if (isRochesterSpecAndDatasheetQuery(q)) return false;
  // Datasheet named only as the evidence source for a real question → not a PDF-link-only turn.
  if (isDocumentCitedAsEvidence(q, { partHints: [topicHint] })) return false;
  const part = String(topicHint || "").trim();
  if (!part) return false;
  if (/\b(datasheet|data\s*sheet|pdf)\b/i.test(q) && /\b(show|get|send|give|link|download|open|view)\b/i.test(q)) {
    return true;
  }
  if (/\b(datasheet|data\s*sheet|pdf)\b/i.test(q) && /\b(for|of)\b/i.test(q)) return true;
  if (/\b(datasheet|data\s*sheet|pdf)\b/i.test(q) && /\b(need|want|looking for)\b/i.test(q)) return true;
  if (/\b(show me\s+)?(its|the|their|this)\s+(datasheet|data\s*sheet|pdf)\b/i.test(q)) return true;
  if (/^(datasheet|data\s*sheet|pdf)\s*[\?.!]*$/i.test(q)) return true;
  return false;
}

export function isRochesterPriorAnswerRecallTurn(userQuery = "") {
  const q = String(userQuery || "").trim();
  if (!q) return false;
  return (
    /\b(complete|full|exact|correct)\s+part\s+number\b/i.test(q) ||
    /\bwhat\s+(is\s+the\s+)?part\s+number\s+(you\s+found|did\s+you\s+find)\b/i.test(q) ||
    /\bwhich\s+part\s+(number\s+)?(did\s+you\s+find|was\s+that|you\s+(found|meant))\b/i.test(q) ||
    /\bwhat\s+was\s+the\s+(correct|right|full)\s+(mpn|opn|sku)\b/i.test(q) ||
    /\bpart\s+number\s+you\s+found\b/i.test(q)
  );
}

function resolveCatalogMpnForRecall(messages = [], userQuery = "", topicHint = "") {
  const fromThread =
    resolveLikelyCorrectedPartFromThread(messages, userQuery) ||
    resolvePartFromLastAssistant(messages, userQuery);
  const hint = String(topicHint || "").trim();
  if (fromThread) return fromThread;
  if (hint && isPartLikeToken(hint)) return hint;
  return "";
}

function userEnteredPartBeforeRecall(messages = [], userQuery = "") {
  const scope = pickMessageScopeForSearch(messages, userQuery);
  const history = scope.filter((m) => m?.role === "user").slice(0, -1);
  for (let i = history.length - 1; i >= 0; i--) {
    const [part] = extractPartCandidates(String(history[i].content || ""), { max: 1 });
    if (part && isPartLikeToken(part)) return part;
  }
  return "";
}

/** "What part number did you find?" — one MPN from the active topic, conversational tone. */
export function buildRochesterPriorAnswerRecallAnswer(messages = [], userQuery = "", topicHint = "") {
  const q = String(userQuery || "").trim();
  const listed = resolveCatalogMpnForRecall(messages, userQuery, topicHint);
  if (!listed) return "";

  const entered = userEnteredPartBeforeRecall(messages, userQuery);
  const enteredKey = normalizePartKey(entered);
  const listedKey = normalizePartKey(listed);
  const suffixFix =
    entered &&
    enteredKey !== listedKey &&
    (listedKey.startsWith(enteredKey) || enteredKey.startsWith(listedKey));

  if (suffixFix || isTypoClarificationFollowUp(q)) {
    return (
      `Yes — the character you were missing at the end is what Rochester uses on the full orderable part. ` +
      `The exact listing is **${listed}**` +
      (entered && enteredKey !== listedKey ? ` (you entered **${entered}**)` : "") +
      `.`
    );
  }

  if (entered && enteredKey !== listedKey) {
    return (
      `The closest exact Rochester catalogue line for what you asked about is **${listed}**` +
      (entered ? ` — not **${entered}** as typed` : "") +
      `. Confirm the suffix on the product page before ordering.`
    );
  }

  return `The full manufacturer part number from our last answer is **${listed}**.`;
}

/** "I may have missed a character" — confirm suffix fix + 2–3 lines on the listed MPN + optional datasheet. */
export function buildRochesterTypoSuffixFollowUpAnswer(
  messages = [],
  userQuery = "",
  topicHint = "",
  results = []
) {
  const listed =
    String(topicHint || "").trim() ||
    resolveCatalogMpnForRecall(messages, userQuery, topicHint);
  if (!listed) return "";

  const entered = userEnteredPartBeforeRecall(messages, userQuery);
  const enteredKey = normalizePartKey(entered);
  const listedKey = normalizePartKey(listed);
  const blurb = buildListedPartSummaryBlurb(results, listed);

  let opener;
  if (entered && enteredKey !== listedKey) {
    opener =
      `Yes — you likely missed a character or suffix at the end of the part number. Rochester lists **${listed}**` +
      ` (you entered **${entered}**). The extra characters usually denote packaging or the full manufacturer OPN.`;
  } else {
    opener =
      `Yes — the full orderable part on Rochester's catalogue is **${listed}**. It may differ from what you typed by a trailing suffix or packaging code.`;
  }

  const lines = [opener];
  if (blurb) lines.push("", blurb);
  const match = resolveCatalogMatchForRequest(results, listed);
  const pageUrl = match.pageUrl || pickCatalogPageUrl(results, listed);
  if (pageUrl) {
    lines.push("", `[${listed} – Rochester Electronics](${pageUrl})`);
  }
  const ds = formatDatasheetMarkdownSection(listed, match.pdfUrl || pickBestDatasheetUrl(results, listed)?.url);
  if (ds) lines.push("", ds);
  lines.push(
    "",
    `Does **${listed}** match the component you need? If not, share the full marking from the part or a datasheet scan.`
  );
  return lines.join("\n").trim();
}

/** "Do you have X?" / stock check on a named OPN — answer from catalogue, not Groq prose. */
export function isRochesterSpecLookupQuery(userQuery = "") {
  const q = String(userQuery || "").trim();
  const part = extractRequestedCatalogPart(q) || extractPartCandidates(q, { max: 1 })[0];
  if (!part || q.length > 200) return false;
  return /\b(spec|specs|specification|details?|technical data)\b/i.test(q);
}

/**
 * A single message can ask for both an engineering explanation and a quote.
 * Keep this deliberately narrower than a normal commerce request: "stock and
 * price" alone must remain the concise procurement response.
 */
export function isRochesterTechnicalAndCommerceQuery(userQuery = "") {
  const q = String(userQuery || "").trim();
  if (!q || !rochesterQueryRequestsCommerce(q)) return false;
  return /\b(?:tell\s+me\s+about|what\s+is|explain|describe|how\s+does|what\s+does|technical\s+(?:overview|details?|information)|(?:part\s+)?specs?|specifications?|function|applications?)\b/i.test(q);
}

/** Natural-language part identification ("what is SN74…") — not commerce/table. */
export function isPartIdentificationQuery(userQuery = "") {
  const q = String(userQuery || "").trim();
  if (!q || rochesterQueryRequestsCommerce(q)) return false;
  const part = extractRequestedCatalogPart(q) || extractPartCandidates(q, { max: 1 })[0];
  if (!part) return false;
  // "What is the dropout of X?" asks a specific question, not for a part profile.
  if (hasSpecificInformationNeed(q, { partHints: [part] })) return false;
  return /\b(tell\s+me\s+about|what\s+is|what's|explain|describe)\b/i.test(q);
}

export function isBarePartNumberTurn(userQuery = "") {
  const q = String(userQuery || "").trim();
  const part = extractRequestedCatalogPart(q) || extractPartCandidates(q, { max: 1 })[0];
  if (!part || q.length > 120) return false;
  // A short message can still carry a real question ("pinout for X", "X dropout?").
  if (hasSpecificInformationNeed(q, { partHints: [part] })) return false;
  if (/\b(table|tabular|as a table|in a table|attribute\s*\|\s*value|spreadsheet)\b/i.test(q)) {
    return false;
  }
  if (isRochesterCatalogLookupQuery(q) || isRochesterSpecLookupQuery(q)) return false;
  if (/\b(do you have|in stock|price|pricing|quantity|units?|available)\b/i.test(q)) return false;
  if (
    /\b(lead[- ]?free|pb[- ]?free|rohs|reach|halogen|msl|eccn|compliant|package|manufacturer)\b/i.test(q) &&
    /^(?:is|are|does|do|can|has|have|what)\b/i.test(q)
  ) {
    return false;
  }
  const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const remainder = q
    .replace(new RegExp(escaped, "gi"), "")
    .replace(/[^\w\s?]/g, " ")
    .trim();
  const words = remainder.split(/\s+/).filter(Boolean);
  return words.length <= 4;
}

/** The user asked whether Rochester has the part, how many, or what it costs. */
export function isRochesterAvailabilityOrPriceAsk(userQuery = "") {
  const q = maskEngineeringHowMuch(String(userQuery || "").trim());
  if (!q) return false;
  return (
    /\b(do you (have|stock|carry|list)|have you got|in stock|stock|available|availability|inventory|on hand|units?|pieces?|pcs|qty|quantity)\b/i.test(q) ||
    /\b(price|pricing|cost|quote|how much)\b/i.test(q) ||
    // Bare "Have STM806SM6F?" / "Got LM317T?" lookups.
    /^\s*(have|got)\s+/i.test(q)
  );
}

export function isRochesterCatalogLookupQuery(userQuery = "") {
  const q = String(userQuery || "").trim();
  const part = extractRequestedCatalogPart(q) || extractPartCandidates(q, { max: 1 })[0];
  if (!part || q.length > 160) return false;
  if (isRochesterDatasheetTurn(q, part)) return false;
  if (/\b(compare|versus|vs\.?|difference between)\b/i.test(q)) return false;
  return (
    /\b(do you have|have you got|do you carry|do you list|do you stock|in stock|available)\b/i.test(q) ||
    (/\bstock\b/i.test(q) && part.length >= 6) ||
    (/\b(package|packaging)\b/i.test(q) && /\b(what|which|listed)\b/i.test(q)) ||
    (/^\s*(have|got)\s+/i.test(q) && part.length >= 6)
  );
}

export function pickBestDatasheetUrl(results = [], part = "") {
  const hint = String(part || "").trim();
  const pool = hint
    ? selectResultsForOfficialSources(results, { topicHint: hint, query: `${hint} datasheet` })
    : results;

  for (const item of pool) {
    if (!(item.officialCatalogRecord || item.sourceType === "catalog")) continue;
    const fromSnippet = catalogDatasheetUrlFromSnippet(item, hint);
    if (fromSnippet) {
      return { url: fromSnippet, title: `${hint || "Part"} datasheet (PDF)` };
    }
  }

  for (const item of pool) {
    const url = datasheetUrlFromResult(item);
    if (!url) continue;
    if (!hint) return { url, title: item.title || `${hint} datasheet (PDF)` };
    const mpn = item.listProductMpn || listedPartFromCatalogItem(item, hint);
    if (mpn && normalizePartKey(mpn) === normalizePartKey(hint)) {
      return { url, title: item.title || `${hint} datasheet (PDF)` };
    }
    if (datasheetUrlMatchesPart(url, hint)) {
      return { url, title: item.title || `${hint} datasheet (PDF)` };
    }
  }
  const mapped = lookupTestpackDatasheetUrl(hint);
  if (mapped) return { url: mapped, title: `${hint} datasheet (PDF)` };
  return null;
}

export function pickCatalogPageUrl(results = [], part = "") {
  const hint = String(part || "").trim();
  const pool = hint
    ? selectResultsForOfficialSources(results, { topicHint: hint, query: hint })
    : results;
  const prefix = hint ? partPrefixKey(hint) : "";

  for (const item of pool) {
    if (!(item.officialCatalogRecord || item.sourceType === "catalog")) continue;
    const url = String(item.url || item.link || "").trim();
    if (!url || !/^https?:\/\//i.test(url)) continue;
    if (!hint) return url;
    const blob = normalizePartKey(`${item.title || ""} ${url} ${item.snippet || ""}`);
    if (blob.includes(prefix)) return url;
  }
  return "";
}

function listedPartFromCatalogItem(item = {}, fallback = "") {
  const blob = `${item.title || ""}\n${item.snippet || ""}`;
  const fromSnippet = /Manufacturer OPN:\s*([^\n]+)/i.exec(blob)?.[1]?.trim();
  if (fromSnippet) return fromSnippet;
  const [fromTitle] = extractPartCandidates(item.title || "", { max: 1 });
  return fromTitle || fallback;
}

export function resolveCatalogMatchForRequest(results = [], requestedPart = "") {
  const req = String(requestedPart || "").trim();
  const reqKey = normalizePartKey(req);
  if (!reqKey) return { exact: false, listedPart: "", pageUrl: "", pdfUrl: "" };

  const catalogRows = (Array.isArray(results) ? results : []).filter(
    (item) => item?.officialCatalogRecord || item?.sourceType === "catalog"
  );

  let best = null;
  let bestListed = "";
  let exact = false;
  let bestScore = -1;

  for (const item of catalogRows) {
    const listed = listedPartFromCatalogItem(item, req);
    const listedKey = normalizePartKey(listed);
    if (listedKey === reqKey || isRochesterHouseSkuAlias(reqKey, listedKey)) {
      exact = true;
      const score = catalogRowInStockScore(item);
      if (!best || score > bestScore) {
        best = item;
        bestListed = listed;
        bestScore = score;
      }
      continue;
    }
    // A non-exact row is a "closest match" only when its MPN actually resembles the
    // request (missing suffix / typo). The commerce keyword search returns *some* row for
    // any text — "ROCHESTER-TEST-NOT-A-REAL-PART-001" came back with crystal 017149,
    // which was then offered as the closest match.
    if (!exact && !best && isPlausibleNearMissKey(reqKey, listedKey)) {
      best = item;
      bestListed = listed;
      bestScore = catalogRowInStockScore(item);
    }
  }

  if (!best) {
    return { exact: false, listedPart: "", pageUrl: "", pdfUrl: "" };
  }

  const pageUrl = String(best.url || best.link || "").trim();
  const pdf = pickBestDatasheetUrl(results, bestListed || req);
  return {
    exact,
    listedPart: bestListed,
    pageUrl: /^https?:\/\//i.test(pageUrl) ? pageUrl : "",
    pdfUrl: pdf?.url || "",
  };
}

function mpnFromEvidenceRow(row = {}) {
  return (
    String(row.listProductMpn || "").trim() ||
    String(row.metadata?.productName || row.metadata?.productGeneric || "").trim() ||
    extractPartCandidates(String(row.title || ""), { max: 1 })[0] ||
    ""
  );
}

function documentPartsOfRow(row = {}) {
  return String(row.documentParts || row.metadata?.documentParts || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The requested MPN is a VERIFIED member of a retrieved datasheet: its base /
 * generic part number (MC14528B for catalogue line MC14528BCPG) or an orderable
 * variant printed in that datasheet's ordering information. That is a documented
 * relationship, not a typo — the technical question must be answered from the
 * datasheet, and the catalogue line named without claiming substitution.
 *
 * @returns {null | { kind: "base"|"variant"|"documented", requestedPart, listedPart, documentParts: string[] }}
 */
/**
 * Manufacturer family designation with lowercase "x" placeholders
 * (STM32L152xC, LM317x, 74HCxx) — not an orderable MPN and never a typo.
 */
export function isFamilyDesignation(token = "") {
  const t = String(token || "").trim();
  if (isDigitPlaceholderDesignation(t)) return true;
  return t.length >= 5 && /[A-Z]/.test(t) && /\d/.test(t) && /x/.test(t) && /^[A-Za-z0-9-]+$/.test(t);
}

/**
 * Intel-style designation with an uppercase "X" digit placeholder right after
 * the leading digits: 8XC196KB = 80C196KB / 83C196KB / 87C196KB, 8XC51FX.
 * (XC9572XL etc. do not match — they don't start with digits.)
 */
export function isDigitPlaceholderDesignation(token = "") {
  return /^\d{1,2}X[A-Z]{1,2}\d{2,}[A-Z0-9]*$/.test(String(token || "").trim());
}

/** Pattern over normalized part keys: each placeholder "x" = one alphanumeric. */
export function familyDesignationPattern(token = "") {
  const raw = String(token || "").trim();
  if (isDigitPlaceholderDesignation(raw)) {
    // Orderable lines carry package/grade prefixes: AN80C196KB, EE80C196KB-16.
    const [, lead, rest] = raw.match(/^(\d{1,2})X(.+)$/);
    const esc = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    return new RegExp(`^[a-z]{0,3}${esc(lead)}[0-9]${esc(rest)}`);
  }
  const body = [...raw]
    .filter((c) => !/[-\s/]/.test(c))
    .map((c) => (c === "x" ? "[a-z0-9]" : c.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${body}`);
}

function resolveFamilyDesignationMatch(results = [], designation = "") {
  const pattern = familyDesignationPattern(designation);
  const literal = normalizePartKey(designation);
  const rows = Array.isArray(results) ? results : [];
  const catalogMatches = [];
  let documented = false;
  for (const row of rows) {
    const listed = String(
      (row.officialCatalogRecord || row.sourceType === "catalog" ? listedPartFromCatalogItem(row, "") : "") ||
        row.listProductMpn ||
        ""
    )
      .trim()
      .split(/\s+/)[0];
    if (listed && pattern.test(normalizePartKey(listed)) && !catalogMatches.includes(listed)) {
      if (row.officialCatalogRecord || row.sourceType === "catalog") catalogMatches.push(listed);
    }
    const blob = normalizePartKey(`${row.snippet || ""} ${row.text || ""} ${row.documentParts || ""}`);
    if (row.sourceType === "datasheet" && (blob.includes(literal) || documentPartsOfRow(row).some((p) => pattern.test(normalizePartKey(p))))) {
      documented = true;
    }
  }
  if (!catalogMatches.length && !documented) return null;
  return {
    kind: "family",
    requestedPart: designation,
    listedPart: catalogMatches[0] || "",
    catalogMatches,
    documentParts: catalogMatches,
    documentedInDatasheet: documented,
  };
}

export function resolveDocumentedFamilyMatch(results = [], requestedPart = "") {
  const req = String(requestedPart || "").trim();
  if (isFamilyDesignation(req)) return resolveFamilyDesignationMatch(results, req);
  const reqKey = normalizePartKey(req);
  if (!reqKey || reqKey.length < 4) return null;
  const rows = Array.isArray(results) ? results : [];
  // The requested OPN has its own Rochester listing (CY7C199-35PC, TN80C31BH-24): the
  // datasheet's product name (CY7C199-20ZXC, BE80C31BH1) is just another line sharing
  // that PDF, not "the catalogue line" the part is sold under — no relationship note.
  if (requestedPartHasOwnListing(rows, reqKey)) return null;
  for (const row of rows) {
    const listed = String(row.listProductMpn || row.metadata?.productName || "").trim();
    const listedKey = normalizePartKey(listed);
    if (!listedKey || listedKey === reqKey) continue;
    const generic = String(row.listProductGeneric || row.metadata?.productGeneric || "").trim();
    const parts = documentPartsOfRow(row);
    const isBase = normalizePartKey(generic) === reqKey && listedKey.startsWith(reqKey);
    const isListedVariant = parts.some((p) => normalizePartKey(p) === reqKey);
    // Datasheet reference / base MPN between the family generic and the
    // catalogue orderable: generic STM32L151 ⊂ requested STM32L151VC ⊂ listed
    // STM32L151VCT6TR, and the datasheet prints STM32L151VC (Table 1 "Reference").
    // That is the documented device the catalogue line belongs to — not a typo
    // of a catalogue suffix (STM32L151VCH6). Old ingests folded the reference
    // out of documentParts, so verify against the retrieved chunk text too.
    const genericKey = normalizePartKey(generic);
    const isDocumentedReference =
      isDatasheetEvidenceRow(row) &&
      genericKey.length >= 4 &&
      reqKey.length > genericKey.length &&
      reqKey.startsWith(genericKey) &&
      listedKey.startsWith(reqKey) &&
      rowsPrintPartForDocument(rows, row, reqKey);
    if (!isBase && !isListedVariant && !isDocumentedReference) continue;
    return {
      kind: isBase || listedKey.startsWith(reqKey) ? "base" : "variant",
      requestedPart: req,
      listedPart: listed,
      documentParts: parts,
    };
  }
  // The requested MPN is printed verbatim in a retrieved datasheet chunk
  // (PSMN4R3-40MLH in the PSMN4R3-40MLH datasheet sold as PSMN4R3-40MLHX;
  // SN74ABT827 in the SN54ABT827 datasheet). The datasheet documents the part,
  // so it is answered from that datasheet — never treated as a typo of the
  // catalogue line just because Rochester lists a different suffix.
  // A single passing mention ("see MC14538 for longer pulses") is a pointer to
  // another part, not documentation of it — require ≥2 retrieved chunks of the
  // same datasheet that print the MPN (page headers, tables, ordering info).
  if (/[a-z]/.test(reqKey) && /\d/.test(reqKey) && reqKey.length >= 5) {
    const byDoc = new Map();
    for (const row of rows) {
      if (!isDatasheetEvidenceRow(row)) continue;
      if (!datasheetRowPartKeys(row).has(reqKey)) continue;
      const listed = String(row.listProductMpn || row.metadata?.productName || "").trim();
      if (!listed || normalizePartKey(listed) === reqKey) continue;
      const docKey = String(row.documentId || row.metadata?.documentId || row.url || listed);
      const entry = byDoc.get(docKey) || { row, listed, n: 0 };
      entry.n += 1;
      byDoc.set(docKey, entry);
    }
    const best = [...byDoc.values()].sort((a, b) => b.n - a.n)[0];
    if (best && best.n >= DOCUMENTED_PART_MIN_CHUNKS) {
      return {
        kind: "documented",
        requestedPart: req,
        listedPart: best.listed,
        documentParts: documentPartsOfRow(best.row),
      };
    }
  }
  return null;
}

const DOCUMENTED_PART_MIN_CHUNKS = 2;

/** A catalogue row (rocelec.com listing) for exactly this part key is in the evidence. */
function requestedPartHasOwnListing(rows = [], reqKey = "") {
  return rows.some((r) => {
    if (!(r?.sourceType === "catalog" || r?.officialCatalogRecord)) return false;
    const keys = [
      r.listProductMpn,
      String(r.title || "").split(/\s+[|–-]\s+|\s+/)[0],
      (String(r.url || r.productPageUrl || "").match(/\/part\/[A-Za-z0-9]+-([A-Za-z0-9]+)/) || [])[1],
    ].map((k) => normalizePartKey(String(k || "")));
    return keys.includes(reqKey);
  });
}

/** Some retrieved chunk of the same datasheet as `row` prints `reqKey` as a token. */
function rowsPrintPartForDocument(rows = [], row = {}, reqKey = "") {
  const docKey = String(row.documentId || row.metadata?.documentId || row.url || "");
  return rows.some((r) => {
    if (!isDatasheetEvidenceRow(r)) return false;
    const k = String(r.documentId || r.metadata?.documentId || r.url || "");
    return (!docKey || k === docKey) && datasheetRowPartKeys(r).has(reqKey);
  });
}

function isDatasheetEvidenceRow(row = {}) {
  if (row.officialCatalogRecord || row.sourceType === "catalog") return false;
  return row.sourceType === "datasheet" || Boolean(row.documentId || row.metadata?.documentId);
}

/**
 * Exact part-number tokens printed in a datasheet evidence row. Uses the
 * full-chunk tokens from ragHitsToSearchResults when present (the snippet may
 * be trimmed), else the snippet/text. Unlike extractPartCandidates this keeps
 * every distinct token, so PSMN4R3-40MLH is not folded into PSMN4R3-40MLHX.
 */
function datasheetRowPartKeys(row = {}) {
  if (Array.isArray(row.partTokens) && row.partTokens.length) {
    return new Set(row.partTokens.map((t) => normalizePartKey(t)));
  }
  return new Set(
    partTokensFromText(`${row.snippet || ""}\n${row.text || ""}`).map((t) => normalizePartKey(t))
  );
}

/** Alphanumeric part-like tokens (letter + digit, ≥5 chars) from text, unique, capped. */
export function partTokensFromText(text = "", max = 200) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text || "").split(/[^A-Za-z0-9-]+/)) {
    const t = raw.replace(/^-+|-+$/g, "");
    if (t.length < 5 || !/[A-Za-z]/.test(t) || !/\d/.test(t)) continue;
    const key = normalizePartKey(t);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/** Near-miss suffix/typo match, or a shared prefix covering most of the shorter key. */
export function isPlausibleNearMissKey(enteredKey = "", listedKey = "") {
  if (!enteredKey || !listedKey) return false;
  if (isNearMissPartKey(enteredKey, listedKey)) return true;
  let i = 0;
  while (i < enteredKey.length && i < listedKey.length && enteredKey[i] === listedKey[i]) i++;
  return i >= 5 && i >= 0.6 * Math.min(enteredKey.length, listedKey.length);
}

function isNearMissPartKey(enteredKey = "", listedKey = "") {
  if (!enteredKey || !listedKey || enteredKey === listedKey) return false;
  if (isRochesterHouseSkuAlias(enteredKey, listedKey)) return false;
  if (listedKey.startsWith(enteredKey) || enteredKey.startsWith(listedKey)) return true;
  if (enteredKey.length >= 6 && listedKey.includes(enteredKey)) return true;
  if (listedKey.length >= 6 && enteredKey.includes(listedKey)) return true;
  const ep = partPrefixKey(enteredKey);
  const lp = partPrefixKey(listedKey);
  return ep.length >= 6 && ep === lp && Math.abs(enteredKey.length - listedKey.length) <= 4;
}

/** PEF24628EV1X vs PEF24628EV1X-ROC — same Rochester line, not a typo. */
export function isRochesterHouseSkuAlias(entered = "", listed = "") {
  const a = normalizePartKey(entered);
  const b = normalizePartKey(listed);
  if (!a || !b || a === b) return a === b && Boolean(a);
  // Maxim's "+" lead-free marker: part extraction reads "MAX6657YMSA+" as "MAX6657YMSA",
  // the catalogue lists "MAX6657YMSA+". Same orderable line, not a typo.
  if (b === `${a}+` || a === `${b}+`) return true;
  const house = /^(ROC|REI|ROCHESTER)$/i;
  if (b.startsWith(a) && house.test(b.slice(a.length))) return true;
  if (a.startsWith(b) && house.test(a.slice(b.length))) return true;
  return false;
}

/** Catalogue first, then consensus MPN from RAG/datasheet rows (suffix / typo near-miss). */
export function resolveEvidencePartMatch(results = [], requestedPart = "") {
  const req = String(requestedPart || "").trim();
  const reqKey = normalizePartKey(req);
  if (!reqKey) {
    return { exact: false, enteredPart: "", listedPart: "", pageUrl: "", pdfUrl: "" };
  }

  const catalog = resolveCatalogMatchForRequest(results, req);
  if (!catalog.exact) {
    // Documented base/orderable relationship (from datasheet metadata) is a
    // verified match for technical purposes — never a "did you mean" typo.
    const family = resolveDocumentedFamilyMatch(results, req);
    if (family) {
      const pdf = pickBestDatasheetUrl(results, family.listedPart || req);
      return {
        exact: true,
        familyMatch: family,
        enteredPart: req,
        listedPart: family.listedPart,
        pageUrl: catalog.pageUrl || "",
        pdfUrl: pdf?.url || catalog.pdfUrl || "",
      };
    }
  }
  if (catalog.listedPart) {
    return { ...catalog, enteredPart: req };
  }

  const counts = new Map();
  for (const row of Array.isArray(results) ? results : []) {
    const mpn = mpnFromEvidenceRow(row);
    const key = normalizePartKey(mpn);
    if (!key || key.length < 4) continue;
    const prev = counts.get(key);
    counts.set(key, { mpn, n: (prev?.n || 0) + 1 });
  }
  const ranked = [...counts.values()].sort((a, b) => b.n - a.n);
  if (!ranked.length) {
    return { exact: false, enteredPart: req, listedPart: "", pageUrl: "", pdfUrl: "" };
  }

  const top = ranked[0].mpn;
  const topKey = normalizePartKey(top);
  if (topKey === reqKey || isRochesterHouseSkuAlias(reqKey, topKey)) {
    const pdf = pickBestDatasheetUrl(results, top);
    return {
      exact: true,
      enteredPart: req,
      listedPart: top,
      pageUrl: "",
      pdfUrl: pdf?.url || "",
    };
  }

  const dominant =
    ranked.length === 1 ||
    ranked[0].n >= 2 && ranked[0].n > (ranked[1]?.n || 0);
  if (!dominant || !isNearMissPartKey(reqKey, topKey)) {
    return { exact: false, enteredPart: req, listedPart: "", pageUrl: "", pdfUrl: "" };
  }

  const pdf = pickBestDatasheetUrl(results, top);
  return {
    exact: false,
    enteredPart: req,
    listedPart: top,
    pageUrl: "",
    pdfUrl: pdf?.url || "",
  };
}

function ragRowsForListedPart(results = [], listedPart = "") {
  const key = normalizePartKey(listedPart);
  return (Array.isArray(results) ? results : []).filter(
    (row) => normalizePartKey(mpnFromEvidenceRow(row)) === key
  );
}

function ragFunctionSentence(results = [], listedPart = "") {
  const rows = ragRowsForListedPart(results, listedPart);
  for (const row of rows) {
    const sn = String(row.snippet || row.text || "").trim();
    if (!sn || sn.length < 30 || /^List of (tables|figures)/i.test(sn)) continue;
    const line = sn
      .split("\n")
      .map((l) => l.replace(/^\[[^\]]+\]\s*/, "").trim())
      .find((l) => l.length > 40 && /watchdog|reset|supervisor|power[- ]fail|backup|monitor|early warning/i.test(l));
    if (line) return line.replace(/\s+/g, " ").slice(0, 320);
  }
  return "";
}

function buildNearMissTechnicalOverviewBullets(results = [], listedPart = "") {
  const { read } = buildCatalogPartDetailsTable(results, listedPart);
  const bullets = [];
  const push = (label, value) => {
    const v = String(value || "").trim();
    if (!v || /not shown|n\/a/i.test(v)) return;
    bullets.push(`- **${label}:** ${v.replace(/\s+/g, " ").slice(0, 200)}`);
  };
  push("Manufacturer", read("Manufacturer"));
  push("Category", read("Category") || read("Technology Subcategory"));
  push("Description", read("Description"));
  push("Package", read("Package"));
  push("RoHS", read("RoHS"));
  const fn = ragFunctionSentence(results, listedPart);
  if (fn && bullets.length < 8) push("Function", fn);
  return bullets.slice(0, 8);
}

function buildNearMissCommerceBrief(results = [], listedPart = "", userQuery = "") {
  const q = String(userQuery || "").trim();
  if (
    !q ||
    (!rochesterQueryRequestsCommerce(q) &&
      !isProcurementQuantityFollowUp(q) &&
      !isStockOrPriceFollowUp(q) &&
      !/\b(?:need|want|require|order|qty|quantity|pieces?|pcs|units?)\b/i.test(q))
  ) {
    return "";
  }
  const strict = tryAnswerProcurementFromCatalogResults(q, listedPart, results);
  if (strict) {
    return strict
      .split(/\n\n+/)
      .filter((p) => !/^##\s/i.test(p.trim()) && !/^\|/.test(p.trim()))
      .slice(0, 2)
      .join("\n\n")
      .trim();
  }
  const { read } = buildCatalogPartDetailsTable(results, listedPart);
  const stock = read("Availability");
  const inv = read("Total inventory on hand");
  const price = read("Unit price");
  const bits = [];
  if (/in stock/i.test(stock || "")) {
    bits.push(
      `Rochester lists **${listedPart}** as in stock${inv ? ` (**${inv}** units on hand in the catalogue)` : ""}.`
    );
  } else if (stock) {
    bits.push(`Catalogue availability for **${listedPart}:** ${stock}.`);
  }
  if (price && !/not shown/i.test(price)) {
    bits.push(`Published catalogue unit price: **${formatUsdAmount(Number(String(price).replace(/[^0-9.]/g, ""))) || price}** (confirm tier for your quantity with Rochester).`);
  }
  return bits.join(" ");
}

/** Deterministic closest-match when entered OPN ≠ evidence MPN (RAG or catalogue). */
export function buildRochesterNearMissEvidenceAnswer(
  results = [],
  requestedPart = "",
  userQuery = ""
) {
  const match = resolveEvidencePartMatch(results, requestedPart);
  if (!match.listedPart || match.exact) return "";

  const entered = match.enteredPart || String(requestedPart || "").trim();
  const listed = match.listedPart;
  const { read } = buildCatalogPartDetailsTable(results, listed);
  const lines = [pickClosestMatchOpener(entered, listed), ""];

  const prose = [];
  const desc = read("Description");
  const mfg = read("Manufacturer");
  const cat = read("Category") || read("Technology Subcategory");
  if (desc) {
    prose.push(desc.replace(/\s+/g, " ").trim());
  } else if (mfg && cat) {
    prose.push(`**${listed}** is listed as a **${mfg}** ${cat}.`);
  }
  const ragFn = ragFunctionSentence(results, listed);
  if (ragFn && !prose.some((p) => p.includes(ragFn.slice(0, 40)))) {
    prose.push(ragFn);
  }
  if (prose.length) lines.push(prose.slice(0, 2).join(" "));

  const bullets = buildNearMissTechnicalOverviewBullets(results, listed);
  if (bullets.length) {
    lines.push("", `## Technical overview — ${listed}`, ...bullets);
  }

  const commerce = buildNearMissCommerceBrief(results, listed, userQuery || requestedPart);
  if (commerce) lines.push("", commerce);

  const catalogMatch = resolveCatalogMatchForRequest(results, listed);
  const pageUrl = catalogMatch.pageUrl || pickCatalogPageUrl(results, listed);
  if (pageUrl) {
    lines.push("", `[${listed} – Rochester Electronics](${pageUrl})`);
  }

  const pdfUrl = match.pdfUrl || pickBestDatasheetUrl(results, listed)?.url || "";
  const ds = formatDatasheetMarkdownSection(listed, pdfUrl);
  if (ds) lines.push("", ds);

  lines.push(
    "",
    `Does **${listed}** look like the part you meant? If not, share the full manufacturer OPN or a datasheet scan and I can check again.`
  );
  return lines.join("\n").trim();
}

/** Official datasheet rows (local datasheet RAG, or the datasheet web fallback). */
export function hasOfficialDatasheetEvidence(results = []) {
  return (Array.isArray(results) ? results : []).some(
    // A Milvus chunk (page / section of the indexed sheet) is datasheet text even when its link is the maker's
    // HTML product page (st.com/…/stps160.html) rather than a PDF: technical turns are answered from it.
    (r) => r?.ragPerplexityFallback || (r?.sourceType === "datasheet" && (r?.officialTechnicalPdf || r?.pdfPage != null || r?.pdfSection))
  );
}

/**
 * A filled technical answer grounded in the part's datasheet keeps its specs. The near-miss
 * template ("not listed exactly … the closest line is MAX9705AETB+T") is for stock / order
 * asks; it replaced gain, switching-frequency and accuracy answers with a catalogue blurb.
 */
export function isTechnicalDatasheetAnswer(text = "", results = [], userQuery = "") {
  const out = String(text || "").trim();
  if (out.length < 160 || !/\d/.test(out)) return false;
  if (isRochesterAvailabilityOrPriceAsk(userQuery)) return false;
  return hasOfficialDatasheetEvidence(results);
}

export function isNearMissPartEvidenceTurn(results = [], requestedPart = "") {
  const match = resolveEvidencePartMatch(results, requestedPart);
  return Boolean(match.listedPart && !match.exact);
}

export function shouldReplaceWithNearMissEvidenceAnswer(
  text = "",
  results = [],
  requestedPart = "",
  userQuery = ""
) {
  const match = resolveEvidencePartMatch(results, requestedPart);
  if (!match.listedPart || match.exact) return false;
  if (isRochesterHouseSkuAlias(requestedPart, match.listedPart)) return false;
  const out = String(text || "").trim();
  if (!out) return true;
  if (/^not verified in retrieved sources/i.test(out)) return true;
  if (isTechnicalDatasheetAnswer(out, results, userQuery)) return false;
  const entered = String(match.enteredPart || requestedPart || "").trim();
  if (
    /##\s*Technical overview/i.test(out) &&
    out.length >= 400 &&
    (out.includes(entered) || out.includes(match.listedPart))
  ) {
    return false;
  }
  if (!out.includes(match.listedPart) && !(entered && out.includes(entered))) return true;
  const q = String(userQuery || requestedPart || "");
  if (
    /stock|pricing|price|inventory|units|pieces|cost|need\s+[\d,]+/i.test(q) &&
    !/\bclosest\b|\bnot listed exactly\b|\bpossible match\b|\bconfirm\b/i.test(out)
  ) {
    return true;
  }
  return false;
}

/** Catalogue + widen search when the current result set has no usable PDF yet. */
export async function ensureDatasheetEvidence(results = [], part = "", clientConfig = {}) {
  const hint = String(part || "").trim();
  let merged = Array.isArray(results) ? [...results] : [];
  if (hint && !pickBestDatasheetUrl(merged, hint) && clientConfig?.catalog?.type === "salesforce-commerce") {
    const catalog = await fetchRochesterCatalogEvidence({ query: hint, clientConfig }).catch(() => []);
    if (catalog.length) merged = [...catalog, ...merged];
  }
  return merged;
}

/**
 * "Datasheet for 8XC196KB / STM32L152xC": a family designation has no single
 * catalogue line, so link the retrieved datasheet(s) that document the family
 * plus the PDFs of matching catalogue lines — never a "did you mean" typo reply.
 */
function buildFamilyDatasheetAnswer(results = [], designation = "") {
  const family = resolveDocumentedFamilyMatch(results, designation);
  if (!family) return "";
  const pattern = familyDesignationPattern(designation);
  const literal = normalizePartKey(designation);
  const links = [];
  const seen = new Set();
  const add = (label, url) => {
    const u = String(url || "").trim();
    if (!u || !/^https?:\/\//i.test(u)) return;
    const key = u.split("#")[0].toLowerCase();
    if (seen.has(key) || links.length >= 4) return;
    seen.add(key);
    links.push(`[${label} datasheet (PDF)](${u})`);
  };
  for (const row of Array.isArray(results) ? results : []) {
    if (row.sourceType !== "datasheet") continue;
    const blob = normalizePartKey(`${row.snippet || ""} ${row.text || ""}`);
    const documents =
      blob.includes(literal) || documentPartsOfRow(row).some((p) => pattern.test(normalizePartKey(p)));
    if (documents) add(String(row.listProductMpn || designation).trim(), datasheetUrlFromResult(row));
  }
  for (const listed of family.catalogMatches || []) {
    add(listed, pickBestDatasheetUrl(results, listed)?.url);
  }
  if (!links.length) return "";
  const listed = (family.catalogMatches || []).slice(0, 8);
  const intro =
    `**${designation}** is a manufacturer family designation (the "x"/"X" stands for a variant digit or letter), ` +
    `not a single orderable part, so the datasheet${links.length > 1 ? "s" : ""} below cover${links.length > 1 ? "" : "s"} the family.` +
    (listed.length
      ? ` Rochester catalogue lines in this family: ${listed.map((p) => `**${p}**`).join(", ")} — check the variant's speed grade, package, and temperature range against the datasheet before ordering.`
      : "");
  return [intro, "", "## Datasheet", "", links.join("\n\n")].join("\n");
}

/** Datasheet turn: PDF section only when verified; otherwise short prose — no empty ## Datasheet. */
export function buildRochesterDatasheetAnswer(results = [], part = "") {
  const mpn = String(part || "").trim();
  if (isFamilyDesignation(mpn)) {
    const familyAnswer = buildFamilyDatasheetAnswer(results, mpn);
    if (familyAnswer) return familyAnswer;
  }
  const pdf = pickBestDatasheetUrl(results, mpn);
  const ds = formatDatasheetMarkdownSection(mpn, pdf?.url);
  if (ds) return consolidateDatasheetMarkdown(ds);

  const page = pickCatalogPageUrl(results, mpn);
  if (page) {
    return (
      `We don't have a datasheet PDF linked for **${mpn}** in our catalogue. ` +
      `Check the [${mpn} product page](${page}) for published specs, or [contact Rochester](https://www.rocelec.com/contact-us) if you need documentation for an order.`
    );
  }
  return (
    `We couldn't match **${mpn}** to a catalogue line with a datasheet PDF. ` +
    `Verify the OPN or [contact Rochester](https://www.rocelec.com/contact-us).`
  );
}

/** Confirm the MPN the thread is already using — no catalogue table. */
export function buildPartIdentityConfirmationAnswer(
  userQuery = "",
  part = "",
  results = [],
  messages = []
) {
  const mpn = String(part || "").trim() || extractPartCandidates(userQuery, { max: 1 })[0] || "";
  if (!mpn) return "";
  const evidence = resolveEvidencePartMatch(results, mpn);
  const listed = evidence.listedPart || mpn;
  const { read } = buildCatalogPartDetailsTable(results, listed);
  const opn = read("Manufacturer OPN") || listed;
  const mfr = read("Manufacturer");
  const fromThread =
    resolveAuthoritativeListedMpnFromThread(messages, userQuery) ||
    resolvePartFromLastAssistant(messages, userQuery) ||
    "";

  if (evidence.exact || normalizePartKey(opn) === normalizePartKey(mpn)) {
    return [
      `Yes — **${opn}** is the correct Rochester catalogue line for this conversation.`,
      mfr ? `Rochester lists it under **${mfr}** with manufacturer OPN **${opn}**.` : "",
      fromThread && normalizePartKey(fromThread) === normalizePartKey(opn)
        ? "That matches the part number we have been using in this thread."
        : "This matches the part number in your question — I am not substituting a different suffix.",
    ]
      .filter(Boolean)
      .join(" ")
      .trim();
  }

  if (listed && !evidence.exact) {
    return `Rochester does not show **${mpn}** as an exact OPN; the verified line in catalogue evidence is **${listed}**. If **${listed}** is what you meant, yes — that is the line I would order.`;
  }

  return `Yes — we've been discussing **${mpn}** in this thread. I do not have a fresh catalogue match to double-check on this turn, so confirm the full suffix on the [Rochester product page](https://www.rocelec.com/part/) before ordering.`;
}

/** "Do you have X?" — exact match vs closest suffix match, no contradictory Yes/No. */
export function buildRochesterPartAvailabilityAnswer(
  results = [],
  requestedPart = "",
  userQuery = "",
  messages = []
) {
  const req = String(requestedPart || "").trim();
  const match = resolveCatalogMatchForRequest(results, req);

  if (!match.listedPart) {
    return rochesterNoMatchGuidance(req);
  }

  if (match.exact) {
    const q = String(userQuery || "").trim();
    const commerceQ = q || `stock and price for ${match.listedPart}`;
    const strict = tryAnswerProcurementFromCatalogResults(commerceQ, match.listedPart, results, messages);
    if (strict) return strict;

    const { read } = buildCatalogPartDetailsTable(results, req);
    const stock = read("Availability");
    const inv = read("Total inventory on hand");
    const invNum = Number(String(inv || "").replace(/,/g, ""));
    const price = read("Unit price");
    const lead = [];
    lead.push(`Yes — Rochester lists **${match.listedPart}**.`);
    if (Number.isFinite(invNum) && invNum > 0) {
      lead.push(`**Units on hand (commerce API):** ${invNum.toLocaleString("en-US")}.`);
      if (/out of stock/i.test(stock || "") && !/in stock/i.test(stock || "")) {
        lead.push(
          `StockingOptions shows Out of Stock while inventory is non-zero — confirm orderability with Rochester before placing an order.`
        );
      } else {
        lead.push(`**Availability:** ${stock || "In Stock"}.`);
      }
    } else if (/in stock/i.test(stock || "")) {
      lead.push(`**In stock:** Yes${inv ? ` (catalogue shows **${inv}** units on hand)` : ""}.`);
    } else if (stock) {
      lead.push(`**Availability:** ${stock}.`);
    }
    const tiersRaw = read("Price tiers") || read("Published price tiers");
    const tiers = parsePublishedPriceTiers(tiersRaw);
    if (tiers.length) {
      lead.push(`**Published tiers:** ${formatPriceTiersInline(tiers)}.`);
    } else if (price && !/not shown/i.test(price)) {
      lead.push(
        `**Unit price (catalogue):** ${formatUsdAmount(Number(String(price).replace(/[^0-9.]/g, ""))) || price}.`
      );
    }
    return lead.join(" ").trim();
  }

  const lines = [
    pickClosestMatchOpener(req, match.listedPart),
    "",
    buildListedPartSummaryBlurb(results, match.listedPart),
  ].filter(Boolean);
  if (match.pageUrl) {
    lines.push("", `[${match.listedPart} – Rochester Electronics](${match.pageUrl})`);
  }
  const ds = formatDatasheetMarkdownSection(match.listedPart, match.pdfUrl);
  if (ds) lines.push("", ds);
  lines.push(
    "",
    "Does **" + match.listedPart + "** look like the part you meant? If not, share the full manufacturer OPN or a datasheet scan and I can check again."
  );
  return lines.join("\n").trim();
}

function formatCatalogPriceTiers(value = "") {
  const tiers = parsePublishedPriceTiers(value);
  if (tiers.length) return formatPriceTiersMarkdownTable(tiers).trim();
  return formatCommerceNumberRuns(String(value || "").trim());
}
