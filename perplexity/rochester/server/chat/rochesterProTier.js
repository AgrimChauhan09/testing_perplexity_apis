import { filterOfficialCitations, getClientConfig, resolveSystemPrompt } from "../../../server/clientConfig.js";

const ROCHESTER_DOMAINS = ["rocelec.com"];
import { buildRochesterMaxPrompt } from "../prompts/rochesterMaxPrompt.js";
import {
  buildFollowUpInstruction,
  buildGroundedSynthesisRules,
} from "../prompts/rochesterPromptRules.js";
import {
  buildRochesterTurnInstructions,
  isRochesterParametricEngineeringQuery,
  rochesterQueryRequestsCommerce,
} from "../prompts/rochesterPrompt.js";
import { enrichWithDatasheets, findDocumentDatasheets, withDeadline } from "../shared/datasheetDiscovery.js";
import { guardUngroundedSpecValues } from "../answer/rochesterSpecGrounding.js";
import { findMinTypMaxContradictions, repairMinTypMaxLabels } from "../answer/rochesterMinTypMaxRepair.js";
import { mapCitationUrlsForBrowser } from "../../../server/datasheetViewRoute.js";
import {
  fetchRochesterCatalogEvidence,
  fetchRochesterCommerceSearchResults,
  lookupRochesterCatalog,
  usesRochesterCatalog,
} from "../catalog/rochesterCatalog.js";
import {
  isRochesterCatalogDiscoveryTurn,
  productListCountFromQuery,
} from "../commerce/rochesterCommerceIntent.js";
import {
  buildRochesterInformationalSearchQuery,
  buildRochesterRagPerplexityFallbackQuery,
  dedupeSearchResultsByUrl,
  interpretRochesterQueryRoute,
  interpretRochesterRetrievalStrategy,
  isRochesterDatasheetRagMode,
  isWeakRochesterDatasheetRagEvidence,
  perplexityDomainFilterForQueryRoute,
  ROCHESTER_QUERY_ROUTE,
} from "../intent/rochesterQueryInterpretation.js";
import {
  classifyRochesterEvidenceNeed,
  resolvePreferredRetrievalSource,
} from "../rag/rochesterRetrievalSourceSelection.js";
import {
  policyEvidenceForRochesterQuery,
} from "../rag/rochesterPolicyEvidence.js";
import { isRochesterSiteIndexEnabled, searchRochesterSite } from "../rag/rochesterSiteIndex.js";

/**
 * Rochester informational turns read our crawled rocelec.com index; the web search
 * API (Perplexity / Serper) runs only when ROCHESTER_SITE_WEB_SEARCH=1, or when the
 * site index is switched off (ROCHESTER_SITE_INDEX=0) / missing.
 */
function rochesterSiteWebSearchAllowed() {
  return /^(1|true|on|yes)$/i.test(String(process.env.ROCHESTER_SITE_WEB_SEARCH ?? "").trim());
}

/**
 * True when the evidence has no row for the requested part: no catalogue row with that
 * MPN (or a Rochester house SKU of it), and no datasheet row naming it.
 */
function isRochesterUnmatchedPartLookup(results = [], part = "") {
  const key = String(part || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (key.length < 4) return false;
  for (const r of Array.isArray(results) ? results : []) {
    const blob = `${r?.title || ""} ${String(r?.snippet || "").slice(0, 600)} ${r?.listProductMpn || ""} ${r?.metadata?.productName || ""}`
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
    if (blob.includes(key)) return false;
  }
  return true;
}

// "I'm talking about this part X" / "I mean X": the user names the part for the
// question they just asked. Without this the turn became a bare part lookup and
// got the stock / price answer. Re-ask the previous question for that part.
const PART_POINTER_RE =
  /^\s*(?:no[,.]?\s*)?(?:i(?:'|’)?m\s+talking\s+about|i\s+am\s+talking\s+about|i\s+(?:mean|meant)|i\s+was\s+asking\s+about|i\s+asked\s+about|talking\s+about|asking\s+about)\s+(?:the\s+|this\s+|that\s+)?(?:part|device|component|chip|ic)?\s*(?:number\s*)?[:\-]?\s*([A-Za-z0-9][A-Za-z0-9\-\/.#+]{3,})\s*[.!?]*\s*$/i;

function restatePartPointerTurn(requestPayload = {}) {
  const messages = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  let last = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === "user") { last = i; break; }
  if (last < 0) return requestPayload;
  const m = String(messages[last].content || "").match(PART_POINTER_RE);
  if (!m || !/\d/.test(m[1])) return requestPayload;
  let prev = "";
  for (let i = last - 1; i >= 0; i--) if (messages[i]?.role === "user") { prev = String(messages[i].content || "").trim(); break; }
  if (!prev || PART_POINTER_RE.test(prev)) return requestPayload;
  const part = m[1].toUpperCase();
  const question = prev.toUpperCase().includes(part) ? prev : prev + " (part " + part + ")";
  const next = messages.slice();
  next[last] = { ...messages[last], content: question };
  console.info("[Rochester pipeline] PART_POINTER_RESTATED " + JSON.stringify({ from: messages[last].content, to: question }));
  return { ...requestPayload, messages: next };
}

// Catalogue listing fields the inventory / price tools do not return.
const ROCHESTER_LISTING_FIELD_RE =
  /\b(?:package|packaging|tray|reel|tube|pack\s+(?:size|quantity)|life\s?cycle|eccn|rohs|lead[-\s]?free|moisture|msl|hts|tls360)\b/i;
// Pin / rating questions only make sense for one device. With no part in the
// question or anywhere in the thread, ask for it (the writer invented VCC2
// limits for "some" device).
const PIN_OR_RATING_RE =
  /\b(?:v(?:cc|dd|ee|ss|in|out|ref|bat|bus|io)\d*|pin\s*\d+|pins?|pinout|pin[- ]?count|package|absolute\s+maximum|operating\s+(?:voltage|current|temperature)|supply\s+voltage)\b/i;
const PART_DISCOVERY_RE =
  /\b(?:need|looking\s+for|recommend|suggest|find|search|options?|alternatives?|equivalents?|replacements?|list|show\s+me|which\s+(?:parts?|devices?|ics?|regulators?|components?))\b/i;

function needsRochesterPartNumber(userQuery = "", messages = [], topicHint = "") {
  if (topicHint) return "";
  const q = String(userQuery || "");
  if (!PIN_OR_RATING_RE.test(q) || PART_DISCOVERY_RE.test(q)) return "";
  if (extractRequestedCatalogPart(q)) return "";
  for (const m of messages) if (extractRequestedCatalogPart(String(m?.content || ""))) return "";
  // No sample MPN here: a real-looking example ("for example 1EBN1001AEXUMA1") was read back
  // from the thread as the active part, so every later follow-up used that datasheet.
  return "Which part is this about? Please share the full part number (MPN) as printed on your BOM or the datasheet, and I'll look up that device's datasheet values.";
}

function buildRochesterPartNotFoundAnswer(part = "", userQuery = "", messages = []) {
  const again = /\b(?:sure|again|really|double[-\s]?check|recheck)\b/i.test(String(userQuery || ""));
  const replacementAsk = /\b(?:closest|replacement|alternative|substitute|equivalent|similar)\b/i.test(String(userQuery || ""));
  const lead = again
    ? `Yes — I checked again: **${part}** is not in Rochester's catalogue, and there is no listing with a close spelling (for example a missing suffix) either.`
    : `I could not find **${part}** in Rochester's catalogue — there is no exact listing and no listing with a close spelling (for example a missing or extra suffix).`;
  const replacement = replacementAsk
    ? `\n\nI can't name a closest replacement without knowing what the part is: an unrelated catalogue line would only be a guess. If you tell me the device type and key specs (or the manufacturer and datasheet), I can search for parts that match those requirements.`
    : `\n\nI won't guess a substitute for a part number I can't identify.`;
  const followUp = again || replacementAsk;
  const ask = followUp
    ? `If you can share the number exactly as it is printed on the device or BOM, who makes it, or its datasheet / marking, I'll run the search again with that.`
    : `To search again, please send:\n` +
      `- the part number exactly as printed on the label or BOM (all characters and suffixes)\n` +
      `- the **manufacturer**\n` +
      `- a datasheet, the device marking, or the device type and key specs`;
  return (
    `${lead}${replacement}\n\n${ask}\n\n` +
    `For a discontinued part, Rochester's sales team can also check authorized sources through the [Contact Us](https://www.rocelec.com/contact-us) page.`
  );
}

const ROCHESTER_ITEM_ORIGIN_QUESTION_RE =
  /\b(?:manufactur\w*|made\s+by|who\s+makes|original\s+(?:manufacturer|stock|parts?)|remaining\s+stock|broker\w*|sourc\w*|origin|genuine|authentic\w*|counterfeit|documentation|documents?|certificates?|coc|traceab\w*|licensed|replicat\w*)\b/i;

/**
 * Catalogue facts about where one part comes from. A catalogue manufacturer of
 * "Rochester Electronics" (code REI) or a "-ROC" Rochester SKU marks a Rochester-built
 * (licensed manufacturing) device; any other manufacturer = original OCM product that
 * Rochester distributes as an authorized source.
 */
export function buildRochesterProductOriginRow(catalogRow, part = "") {
  const s = String(catalogRow?.snippet || "");
  if (!s) return null;
  const field = (name) => (s.match(new RegExp(`^${name}:\\s*(.+)$`, "im")) || [])[1]?.trim() || "";
  const mpn = field("Manufacturer OPN") || part;
  const sku = field("Rochester SKU");
  const mfr = field("Manufacturer");
  const datasheet = field("Datasheet");
  const rochesterBuilt = /rochester/i.test(mfr) || /^REI$/i.test(mfr) || /-ROC[A-Z0-9]*$/i.test(sku) || /RE_DSHEET/i.test(datasheet);
  const origin = rochesterBuilt ? "rochester_manufactured" : "ocm_original";
  const lines = [
    `PRODUCT ORIGIN (Rochester catalogue record for ${mpn}) — use this for any question about who makes THIS item:`,
    `Manufacturer OPN: ${mpn}`,
    sku ? `Rochester SKU: ${sku}` : "",
    `Catalogue manufacturer: ${mfr || "Not specified in available data."}`,
    field("Description") ? `Description: ${field("Description")}` : "",
    field("Availability") ? `Availability: ${field("Availability")}` : "",
    rochesterBuilt
      ? `Origin: the catalogue lists ROCHESTER ELECTRONICS as the manufacturer${sku ? ` (Rochester SKU ${sku})` : ""} — this line is a Rochester-manufactured device (licensed / authorized manufacturing to the original datasheet), not leftover stock from the original component manufacturer. Say so plainly. Lot-specific documents (CoC, test data) still come with the order.`
      : `Origin: the catalogue lists ${mfr || "the original component manufacturer"} as the manufacturer — Rochester supplies this line as an authorized distributor of original manufacturer (OCM) product; nothing in the record says Rochester manufactures it. Do not claim Rochester builds it.`,
    "General capability pages (licensed manufacturing, replication) describe services; they do not change this item's origin. Shipment- or lot-specific proof must be confirmed for the actual order.",
  ].filter(Boolean);
  return {
    title: `${mpn} – product origin (Rochester catalogue)`,
    url: catalogRow.url || "",
    snippet: lines.join("\n"),
    sourceType: "catalog",
    officialCatalogRecord: true,
    productOrigin: origin,
  };
}

/**
 * The PRODUCT ORIGIN row says an OCM makes this item (STM32L151VCT6TR → STMicroelectronics),
 * yet the writer still wrote "Rochester operates as a licensed manufacturer … producing
 * and supplying parts using original design data". Replace sentences that say Rochester
 * builds the item; for a Rochester-built item, drop "remaining original stock" claims.
 */
export function enforceRochesterProductOrigin(text = "", results = []) {
  const row = (Array.isArray(results) ? results : []).find((r) => r?.productOrigin);
  if (!row || !text) return text;
  const mpn = (String(row.snippet || "").match(/^Manufacturer OPN:\s*(.+)$/im) || [])[1]?.trim() || "this part";
  const MFR_NAMES = { STM: "STMicroelectronics", TIS: "Texas Instruments", ONS: "onsemi", NXP: "NXP", ANA: "Analog Devices", ADI: "Analog Devices", MAX: "Analog Devices (Maxim)", INF: "Infineon", CYP: "Infineon (Cypress)", RNS: "Renesas", MCH: "Microchip", ATM: "Microchip (Atmel)", NEX: "Nexperia", ROH: "ROHM" };
  const mfrRaw = (String(row.snippet || "").match(/^Catalogue manufacturer:\s*(.+)$/im) || [])[1]?.trim() || "";
  const mfr = MFR_NAMES[mfrRaw.toUpperCase()] || mfrRaw || "the original manufacturer";
  const wrong =
    row.productOrigin === "ocm_original"
      ? /\b(?:Rochester\b[^.\n]{0,80}\b(?:licensed\s+(?:semiconductor\s+)?manufacturer|manufactur(?:es|ing|ed)|produc(?:es|ing|ed)|builds?|replicat\w*)[^.\n]*(?:part|device|product|design|wafer|die|process)|(?:produced|manufactured|built)\s+(?:by|under\s+license\s+by)\s+Rochester)/i
      : /\b(?:remaining|leftover)\s+original\s+(?:manufacturer\s+)?stock\b|\bdoes\s+not\s+manufacture\b|\bnot\s+(?:a\s+)?Rochester[-\s]manufactured\b/i;
  const fix =
    row.productOrigin === "ocm_original"
      ? `${mpn} is original ${mfr} product that Rochester supplies as an authorized distributor; Rochester does not manufacture this part.`
      : `${mpn} is listed with Rochester Electronics as the manufacturer, i.e. it is a Rochester-manufactured device built under license to the original datasheet.`;
  let replaced = false;
  const out = String(text)
    .split("\n")
    .map((line) => {
      if (/^\s*\|/.test(line)) return line;
      return line
        .split(/(?<=[.!?])\s+(?=[A-Z*"(])/)
        .map((s) => {
          if (!wrong.test(s) || /\b(?:not|never)\b[^.]{0,30}\b(?:manufactur|produc|build)/i.test(s) === (row.productOrigin === "ocm_original")) return s;
          if (replaced) return "";
          replaced = true;
          return fix;
        })
        .filter(Boolean)
        .join(" ");
    })
    .join("\n");
  return out;
}

async function rochesterSiteIndexRows(query, { topK = 6 } = {}) {
  if (!isRochesterSiteIndexEnabled()) return [];
  try {
    return (await searchRochesterSite(query, { topK })).map((r) => ({ ...r, rochesterSiteEvidence: true }));
  } catch (err) {
    console.warn("[Rochester site index] search failed:", err?.message || err);
    return [];
  }
}
import {
  appendRagNumericHint,
  ragGroqBudget,
  ragSnippetChars,
  ragTopK,
} from "../rag/rochesterRagSynthesis.js";
import { dedupeCatalogSearchResults } from "../catalog/rochesterCatalogExtract.js";

import { fetchSerperSearchResults } from "../shared/serperSearch.js";
import { queryWantsParametricCatalogFallback } from "../catalog/rochesterCatalogFilters.js";
import { createTtlCache, isApiCacheDisabled } from "../shared/ttlCache.js";
import { sanitizeGroundedAnswerText } from "../shared/answerSanitizer.js";
import { parametricRagCitationUrls } from "../shared/parametricPresentation.js";
import { buildRochesterConversationState } from "../intent/rochesterConversationState.js";
import { resolveCatalogListContinuation } from "../catalog/rochesterCatalogContinuation.js";
import {
  buildRochesterSafeSynthesisFallback,
  validateRochesterAnswer,
} from "../answer/rochesterAnswerValidate.js";
import { toSonarDeltaFrame } from "../shared/agentStream.js";
import {
  sanitizeRelatedQuestions,
  splitEmbeddedRelatedQuestions,
} from "../shared/answerRelatedQuestions.js";
import {
  filterResultsToPart,
  finalizeGroundedSearchAnswer,
  isGenericApplicationUrl,
  isUnusableSourceUrl,
  rankSearchResultsForQuery,
  selectResultsForOfficialSources,
  datasheetUrlFromResult,
  formatDatasheetMarkdownSection,
} from "../shared/groundedAnswerFinalize.js";
import {
  buildRochesterDatasheetAnswer,
  buildRochesterPartAvailabilityAnswer,
  buildPartIdentityConfirmationAnswer,
  buildRochesterFulfillmentAnswer,
  buildRochesterSpecAndDatasheetAnswer,
  buildRochesterCompliancePolicyAnswer,
  buildRochesterPriorAnswerRecallAnswer,
  buildRochesterTypoSuffixFollowUpAnswer,
  isRochesterPriorAnswerRecallTurn,
  isRochesterCompliancePolicyQuery,
  isRochesterFulfillmentGuaranteeQuery,
  isRochesterSpecAndDatasheetQuery,
  ensureDatasheetEvidence,
  isRochesterCatalogLookupQuery,
  isRochesterAvailabilityOrPriceAsk,
  isRochesterDatasheetTurn,
  isRochesterSpecLookupQuery,
  isRochesterProductListTurn,
  buildRochesterProductListAnswer,
  buildRochesterNoVerifiedProductsMessage,
  pickBestDatasheetUrl,
  answerDeniesCatalogListing,
  buildRochesterPartResearchOverview,
  isRochesterPartBriefQuery,
  isBarePartNumberTurn,
  isPartIdentificationQuery,
  rochesterUserRequestedOfficialSources,
  resolveEvidencePartMatch,
  resolveDocumentedFamilyMatch,
  buildRochesterNearMissEvidenceAnswer,
  isRochesterTechnicalAndCommerceQuery,
  isNearMissPartEvidenceTurn,
  hasOfficialDatasheetEvidence,
} from "../answer/rochesterDeterministicAnswers.js";
import { tryBuildDeterministicParametricAnswer } from "../shared/parametricPresentation.js";
import { tryAnswerEngineeringConstraintFollowUp } from "../answer/rochesterEngineeringConstraintAnswer.js";
import { resolveActivePartForFollowUp } from "../shared/conversationEntityResolve.js";
import { presentRochesterAnswer } from "../answer/rochesterAnswerPresentation.js";
import {
  collectUserIntroducedParts,
  isCompareClosestMatchesQuery,
  isComparisonSummaryRequest,
  isMemoryClarifyOnlyAnswer,
  pendingCommerceQuantityAwaitingMpn,
  resolveComparisonPairFromThread,
} from "../shared/conversationEntities.js";
import {
  extractPartCandidates,
  isPartLikeToken,
  isSecondaryPartMention,
  extractRequestedCatalogPart,
  normalizePartKey,
  sanitizeDisplayMpn,
} from "../shared/partNumbers.js";
import { buildPartScopedRagQuery } from "../intent/rochesterInformationNeed.js";
import { ensureReachableDatasheetUrls } from "../answer/rochesterDatasheetLinks.js";
import { composeEvidenceNotes } from "../answer/rochesterEvidenceNotes.js";
import {
  buildRochesterProductMemory,
  formatProductMemoryForSynthesis,
  mergeCatalogIntoMemory,
  requiresFreshCatalogSearch,
  isDatasheetForPriorListCheapestFollowUp,
  isPriorProductListFollowUp,
  isProcurementQuantityFollowUp,
  resolveCheapestPartFromMemory,
  tryAnswerProcurementFromCatalogResults,
  tryAnswerProcurementFromMemory,
  tryAnswerCommerceFromPriorAssistant,
  tryMemoryDeterministicAnswer,
  isStockOrPriceFollowUp,
  isCommerceConfirmationFollowUp,
  isStockPriceTableRequest,
  isCompletePricingBreakRequest,
  isCommercePricingTableFollowUp,
  isQuantityComparisonRequest,
  isEngineeringSpecNumericTurn,
} from "../intent/rochesterProductMemory.js";
import {
  isRochesterPipelineDebug,
  logRochesterPipeline,
  summarizeEvidenceRows,
  summarizeOpenRouterPayload,
  summarizeUiMessages,
} from "../core/rochesterPipelineDebug.js";
import {
  fitGroqSynthesisPayload,
  parseBudgetFromEnv,
  parseGroqCapacityError,
  shrinkGroqPayloadForCapacity,
  snippetLimitFromBudget,
  trimHistoryForGroq,
  truncateText,
} from "../shared/groqContextBudget.js";
import {
  buildSynthesisRequestHeaders,
  formatSynthesisHttpError,
  isOpenRouterBillingError,
  normalizeOpenAiChatCompletionsUrl,
  resolveSynthesisFallback,
  normalizeOpenAiChatCompletionsPayload,
} from "../shared/llmProviderConfig.js";
import {
  buildPartSearchQuery,
  extractLastUserQuery,
  formatTopicLabel,
  pickMessageScopeForSearch,
  resolveCompanyTopicFromMessages,
  resolveGroundedSearchQuery,
  isStandaloneTopicAnchor,
  shouldContextualizeSearchQuery,
  sliceMessagesForActiveTopic,
  sliceMessagesForActiveTopicWindow,
  resolveActiveTopicPart,
  isRefiningPriorProductSearch,
  resolveLikelyCorrectedPartFromThread,
  resolveAuthoritativeListedMpnFromThread,
  resolvePartFromLastAssistant,
  isManufacturerBrandConfirmFollowUp,
  isTypoClarificationFollowUp,
  isPartIdentityConfirmationFollowUp,
} from "../shared/conversationContext.js";
import { isOrdinalProductReferenceQuery, resolveOrdinalProductIndex } from "../shared/conversationEntities.js";
import {
  augmentSearchQueryWithConstraints,
  buildMergedParametricUserQuery,
  classifyRochesterQueryIntent,
  formatConstraintsForSynthesis,
  mergeConversationConstraints,
} from "../intent/rochesterQueryConstraints.js";
import {
  validateRetrievalPayload,
} from "../answer/rochesterEvidenceValidation.js";
import { classifyRochesterUserTurn } from "../intent/rochesterConversationalIntent.js";
import {
  runRochesterOrchestrator,
  shouldDelegateToRochesterOrchestrator,
} from "../core/rochesterOrchestrator.js";

export { extractLastUserQuery };

/** Follow-up that points back at an earlier subject without naming a part. */
export function isUnresolvedReferenceFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 160 || extractPartCandidates(q, { max: 1 }).length) return false;
  return /\b(it|its|it's|this|that|these|those|them|they|the same|the above|that one|this one)\b/i.test(q);
}

/** Tag Rochester-site (policy / process) rows so part-scoping filters keep them. */
function markRochesterSiteEvidence(row = {}) {
  return { ...row, rochesterSiteEvidence: true, sourceType: row.sourceType || "site_search" };
}

const SOURCE_STOP_WORDS = new Set(
  "the and for with that this from your you are can will have has not but all any its our their they them what when which who how into about rochester electronics".split(" ")
);
function contentWords(text = "") {
  return new Set(
    String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 3 && !SOURCE_STOP_WORDS.has(w))
  );
}

/**
 * Append "## Sources" with the Rochester-site pages the answer actually draws
 * on (word overlap between answer and page snippet), at most two. No-op when
 * the answer already links a rocelec.com page or no site rows were retrieved.
 */
export function appendRochesterSiteSources(answer = "", results = [], question = "") {
  const text = String(answer || "");
  const siteRows = (results || []).filter((r) => r?.rochesterSiteEvidence && /^https?:\/\//i.test(String(r.url || "")));
  if (!text.trim() || !siteRows.length) return text;
  if (/\]\(https?:\/\/[^)]*rocelec\.com/i.test(text)) return text;
  const answerWords = contentWords(text);
  // Privacy / cookie notices mention addresses, contacts and orders, so they
  // match almost any answer; they only source privacy / personal-data questions.
  const privacyQuestion = /\b(privacy|personal data|gdpr|cookies?|data protection)\b/i.test(String(question || ""));
  const scored = siteRows
    .filter((r) => privacyQuestion || !/\b(privacy|cookie)/i.test(`${r.title || ""} ${r.url || ""}`))
    .map((r) => {
      const words = contentWords(`${r.title || ""} ${r.snippet || ""}`);
      let hits = 0;
      for (const w of words) if (answerWords.has(w)) hits += 1;
      return { r, hits, score: hits / Math.sqrt(Math.max(words.size, 1)) };
    })
    .filter((s) => s.hits >= 3)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2);
  if (!scored.length) return text;
  const seen = new Set();
  const lines = [];
  for (const { r } of scored) {
    const url = String(r.url).trim();
    if (seen.has(url)) continue;
    seen.add(url);
    const title = String(r.title || url).replace(/[[\]]/g, "").replace(/\s+/g, " ").trim().slice(0, 90);
    lines.push(`- [${title}](${url})`);
  }
  return `${text.trim()}\n\n## Sources\n\n${lines.join("\n")}`;
}

/** One short non-streaming call to the synthesis model; resolves to the reply text. */
// Memory recall ("remind me my project name", "which parts did we discuss"): the
// answer is in the conversation, not in the documents. Retrieval answered
// "the documentation does not state your project name".
const CONVERSATION_RECALL_RE =
  /\b(?:remind\s+me|what(?:'s|\s+is|\s+was)\s+my\s+(?:project|name|application|use\s*case|requirements?|design|target|budget)\b|what\s+did\s+i\s+(?:say|ask|mention|tell|call)|which\s+(?:two\s+|three\s+)?(?:parts?|products?|series|models?|devices?)\s+(?:did|have)\s+(?:we|i)\s+(?:discuss|talk|ask|look|cover|mention)|what\s+(?:have|did)\s+we\s+(?:discuss|talk|cover)|summari[sz]e\s+(?:our|this|the)\s+(?:conversation|chat|discussion))/i;

async function answerFromConversation({ messages = [], userQuery = "", call }) {
  const transcript = messages
    .slice(0, -1)
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .slice(-16)
    .map((m) => (m.role === "user" ? "User: " : "Assistant: ") + String(m.content || "").replace(/\s+/g, " ").slice(0, 700))
    .join("\n");
  if (!transcript) return "";
  const text = await call({
    messages: [
      {
        role: "system",
        content:
          "You answer questions about THIS conversation only, using only the transcript. Recall exactly what the user told you (names, project, requirements) and every part / product / series number that was discussed, in the order they came up. If something was never said, say so plainly. Add no specifications or new information. Answer in 1-4 sentences or a short list.",
      },
      { role: "user", content: "Transcript:\n" + transcript + "\n\nQuestion: " + userQuery },
    ],
    temperature: 0,
    max_tokens: 300,
  });
  return String(text || "").trim();
}

const ANSWER_REVIEW_PROMPT =
  "Review your answer above against the numbered results and the question, then fix it. Check each point:\n" +
  "1. Coverage: split the question into every item it asks (each parameter, each condition, each sub-question, yes/no parts, calculations). Every item must be answered; add any that is missing, from the results.\n" +
  "2. Full rows: for every value you quote from a table, give every limit that row states (min, typ, max) with its condition (supply, temperature, load). Call a Typ-only value typical. If the row has a separate over-temperature limit, give it too.\n" +
  "3. Right row: the value must come from the asked part's own grade, suffix, rank and package row (see any ASKED PART GRADE / PACKAGE line), and from the row whose conditions match the question. Replace any value taken from another grade, package or condition. The row's parameter must be the asked quantity and its unit must match: a row of another parameter with the same condition text (a conversion-rate row \"CR1 = 0, CR0 = 1 → 1 Hz\" next to \"Average quiescent current, CR1 = 0, CR0 = 1 → 3.2 µA\") is not a value for it.\n" +
  "4. Calculations: recompute every formula from the datasheet values (check each substitution, arithmetic, units and µ/m/k prefixes). A result from a typ input is typical; a worst case uses the guaranteed limit. A part's temperature rise from its own dissipation uses RθJA (junction-to-ambient) unless the question gives the board or case temperature. For a register value, rebuild it bit by bit from each field's bit positions and the chosen setting, then convert to hex.\n" +
  "5. Limits and premises: for \"is it OK / within range / can I\" questions, compare the user's value with every limit in the results that applies to that pin or quantity (absolute maximum, recommended operating range, common-mode or input range, full-scale range); the strictest one decides. When a table gives a wider \"voltage range\" row and a narrower \"operating voltage range\" row for the same pin, the device only works (charges, regulates, converts) inside the operating row; the wider row only means the pin tolerates that voltage, and protection (OVP / UVLO) acts outside it. A register range, ADC full scale or nominal rating does not allow a voltage above the absolute maximum. If the question's premise is wrong, say so first.\n" +
  "6. Abs max is not an operating allowance: a value above the recommended operating maximum but below the absolute maximum is outside the operating range - the answer is No / not recommended, never \"acceptable\".\n" +
  "7. Choosing a component value against a limit: \"must never exceed X\" is met only when the MAX column of the chosen row or result is at or below X; \"must deliver X without limiting / tripping\" only when the MIN column is at or above X. Check the chosen value against that column before answering. Use the datasheet's own equation, selection table or worked example; never invent an equation or scale one worked example linearly.\n" +
  "8. A family / device comparison table describes only the devices it lists: never give the asked part a feature (output type, threshold, option) taken from another device's row. A pin exists only if the asked part's pin-function table or description names it; a label in a block diagram or application figure is not a pin. If the question assumes a pin or feature the results do not show, say the datasheet does not list it for this part.\n" +
  "9. Do not add values that are not in the results, and do not remove correct content.\n" +
  "If nothing needs to change, reply with exactly: OK\n" +
  "Otherwise reply with the full corrected answer only (same format and source numbers), no notes about the review.";

async function callSynthesisJsonOnce({ synthesisUrl, synthesisApiKey, synthesisModel, payload, timeoutMs = 4_000 }) {
  if (!synthesisUrl || !synthesisApiKey) throw new Error("synthesis model not configured");
  const body = normalizeOpenAiChatCompletionsPayload(
    { model: synthesisModel, ...payload },
    { chatUrl: synthesisUrl, model: synthesisModel }
  );
  const response = await fetch(synthesisUrl, {
    method: "POST",
    headers: buildSynthesisRequestHeaders(synthesisApiKey, synthesisUrl),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`intent call HTTP ${response.status}`);
  const data = await response.json();
  return String(data?.choices?.[0]?.message?.content || "");
}

/** Resolve an ambiguous follow-up against the full recent conversation before searching. */
async function contextualizeFollowUpSearchQuery({
  messages,
  userQuery,
  searchQuery,
  synthesisUrl,
  synthesisApiKey,
  synthesisModel,
}) {
  if (!synthesisUrl || !synthesisApiKey || !userQuery || !searchQuery) return searchQuery;
  const context = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .slice(-48)
    .map((m) => ({
      role: m.role,
      content: String(m.content || "").slice(0, m.role === "assistant" ? 900 : 500),
    }));
  try {
    const contextualizePayload = normalizeOpenAiChatCompletionsPayload(
      {
        model: synthesisModel,
        temperature: 0,
        max_tokens: 100,
        messages: [
          {
            role: "system",
            content:
              "Rewrite the latest user question as one concise, standalone web search query. Use the conversation to resolve pronouns and references, including references to an earlier topic before a newer topic. Preserve the user's requested detail and named entities. Do not answer the question, add facts, or choose a topic unsupported by the conversation. Return only the query text.",
          },
          {
            role: "user",
            content: JSON.stringify({ conversation: context, latestQuestion: userQuery }),
          },
        ],
      },
      { chatUrl: synthesisUrl, model: synthesisModel }
    );
    const response = await fetch(synthesisUrl, {
      method: "POST",
      headers: buildSynthesisRequestHeaders(synthesisApiKey, synthesisUrl),
      body: JSON.stringify(contextualizePayload),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return searchQuery;
    const data = await response.json();
    const rewritten = String(data?.choices?.[0]?.message?.content || "")
      .replace(/^\s*["'`]|["'`]\s*$/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return rewritten && rewritten.length <= 400 ? rewritten : searchQuery;
  } catch {
    // Search remains available when the optional contextualizer is unavailable.
    return searchQuery;
  }
}

/** Repeat and follow-up turns hit the same site search; don't pay for it twice. */
const searchResultsCache = createTtlCache({ ttlMs: 300_000, maxEntries: 200 });

export async function fetchPerplexitySearchResults({
  query,
  apiKey,
  searchUrl = "https://api.perplexity.ai/search",
  domains = ROCHESTER_DOMAINS,
  maxResults = 10,
  useDomainFilter = true,
}) {
  const body = {
    query,
    max_results: Math.min(20, Math.max(1, maxResults)),
  };
  if (useDomainFilter && Array.isArray(domains) && domains.length) {
    body.search_domain_filter = [...domains];
  }
  const res = await fetch(searchUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Perplexity Search API error (${res.status}): ${text || res.statusText}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Perplexity Search API returned invalid JSON");
  }
  const results = Array.isArray(data.results) ? data.results : [];
  return results;
}

/** Perplexity Search + optional static policy pages for Rochester informational turns. */
/** "I need a flash memory device … What can you find?" — a new request, not a refinement. */
export function isSelfContainedPartRequest(q = "") {
  const s = String(q || "").trim();
  return s.length >= 60 && /^(?:i\s+(?:need|want|am|have|require)|we\s+need|find|looking\s+for|recommend|suggest|my\s+(?:bom|board|design|customer))\b/i.test(s);
}

/**
 * Site-index query for policy / service turns. "If only EOL stock remains, can Rochester
 * support continued production?" after an ADSP-21xx search found medical / Microchip news
 * and the answer invented a "Last Time Buy service"; the Agent API found the ADSP-21xx
 * licensed-manufacturing page. Add the device families the user named earlier and the
 * service words Rochester's pages use for that need.
 */
const LIFECYCLE_NEED_RE =
  /\b(?:continu\w*\s+(?:production|supply|manufactur\w*)|keep\s+(?:producing|building|manufacturing)|eol|end[-\s]of[-\s]life|discontinu\w*|obsolete|no\s+longer\s+(?:made|manufactured|produced)|last[-\s]time[-\s]buy|five\s+more\s+years|\d+\s+more\s+years)\b/i;
const FAMILY_TOKEN_RE = /\b[A-Za-z]{0,6}-?\d{2,6}[A-Za-z0-9]*(?:-?x{1,3})?\b/g;
export function expandRochesterSiteQuery(searchQ = "", userQuery = "", messages = []) {
  const extra = [];
  if (LIFECYCLE_NEED_RE.test(String(userQuery || ""))) extra.push("licensed manufacturing design and authorized replication end-of-life continued production");
  const prior = (Array.isArray(messages) ? messages : [])
    .filter((m) => m?.role === "user")
    .slice(-3, -1)
    .map((m) => String(m.content || ""))
    .join(" ");
  const fams = [...new Set((prior.match(FAMILY_TOKEN_RE) || []).filter((t) => /[a-z]/i.test(t) && /\d/.test(t) && !/^\d+(?:v|a|ma|mhz|bit|kbit|mbit|mbps)$/i.test(t)))].slice(0, 3);
  const q = String(searchQ || "");
  for (const f of fams) if (!q.toLowerCase().includes(f.toLowerCase())) extra.push(f);
  return extra.length ? `${q} ${extra.join(" ")}`.trim() : q;
}

async function fetchRochesterInformationalEvidence({
  userQuery,
  topicHint,
  queryRoute,
  perplexityApiKey,
  searchUrl,
  clientConfig,
  maxSearchResults,
  searchFn = fetchPerplexitySearchResults,
  messages = [],
}) {
  const staticPolicy =
    queryRoute?.kind === "service_policy" ? policyEvidenceForRochesterQuery(userQuery) : [];
  const searchQ = buildRochesterInformationalSearchQuery(userQuery, queryRoute, topicHint);
  // Our own rocelec.com index first (no search API cost).
  const siteRows = await rochesterSiteIndexRows(expandRochesterSiteQuery(searchQ, userQuery, messages), {
    topK: Math.min(8, Math.max(4, maxSearchResults || 6)),
  });
  if (siteRows.length && !rochesterSiteWebSearchAllowed()) {
    console.info("[Rochester retrieval] " + JSON.stringify({ strategy: "site_index", kind: queryRoute?.kind, hits: siteRows.length }));
    return dedupeSearchResultsByUrl([...siteRows, ...staticPolicy]);
  }
  if (!perplexityApiKey || (isRochesterSiteIndexEnabled() && !rochesterSiteWebSearchAllowed())) {
    return siteRows.length || staticPolicy.length ? dedupeSearchResultsByUrl([...siteRows, ...staticPolicy]) : [];
  }
  const domainFilter = perplexityDomainFilterForQueryRoute(queryRoute, clientConfig);
  let hits = [];
  try {
    hits = await searchFn({
      query: searchQ,
      apiKey: perplexityApiKey,
      searchUrl,
      domains: domainFilter || ROCHESTER_DOMAINS,
      maxResults: maxSearchResults,
      useDomainFilter: Boolean(domainFilter?.length),
    });
  } catch (err) {
    console.warn("[Rochester informational search] Perplexity failed:", err.message);
  }
  if (!hits.length && (siteRows.length || staticPolicy.length)) return dedupeSearchResultsByUrl([...siteRows, ...staticPolicy]);
  return dedupeSearchResultsByUrl([...siteRows, ...staticPolicy, ...hits]);
}

/** Placeholder when Rochester runs commerce-only without a real Search API key. */
export function isUsablePerplexitySearchApiKey(apiKey = "") {
  const k = String(apiKey || "").trim();
  return Boolean(k && k !== "rochester-commerce");
}

/**
 * Standard tier = Serper + LLM only. Same call shape as fetchPerplexitySearchResults
 * so the Rochester site-search / RAG-fallback helpers can run on Serper instead.
 */
export function serperSearchAsSiteSearch({ query, apiKey, searchUrl, domains, maxResults = 10, useDomainFilter = true }) {
  return fetchSerperSearchResults({
    query,
    apiKey,
    searchUrl,
    domains: useDomainFilter && Array.isArray(domains) ? domains : [],
    maxResults,
  });
}

/** When datasheet RAG is empty or parametric validation finds no match — Perplexity web context for Groq. */
export async function fetchRochesterRagPerplexityFallback({
  userQuery,
  messages = [],
  topicHint = "",
  perplexityApiKey,
  searchUrl,
  clientConfig,
  maxSearchResults,
  queryRoute = null,
  searchFn = fetchPerplexitySearchResults,
}) {
  const effectiveRoute =
    queryRoute && typeof queryRoute === "object"
      ? queryRoute
      : { kind: "general_theory", reason: "rag_retrieval_gap" };
  const useInformationalQuery =
    effectiveRoute.kind === "product_documentation" ||
    effectiveRoute.kind === "sourcing_documentation" ||
    effectiveRoute.kind === "service_policy";
  // Datasheet gap: the asked part is not in our datasheet index. rocelec.com pages carry no
  // specs, so search the open web (manufacturer datasheets, distributors) for that part.
  // Pro (Perplexity Search API): the RAG fallback never calls the web search API —
  // only our own rocelec.com site index. Standard (Serper) keeps its web fallback.
  const perplexityWebFallback =
    searchFn === fetchPerplexitySearchResults || /perplexity/i.test(String(searchUrl || ""));
  const gapPart = useInformationalQuery
    ? ""
    : String(topicHint || extractPartCandidates(userQuery, { max: 1 })[0] || "").trim();
  const datasheetGap =
    !perplexityWebFallback && Boolean(gapPart) && isUsablePerplexitySearchApiKey(perplexityApiKey);
  const searchQ = useInformationalQuery
    ? buildRochesterInformationalSearchQuery(userQuery, effectiveRoute, topicHint)
    : datasheetGap
      ? `${userQuery.toLowerCase().includes(gapPart.toLowerCase()) ? "" : gapPart + " "}${userQuery} datasheet specifications`.replace(/\s+/g, " ").trim().slice(0, 600)
      : buildRochesterRagPerplexityFallbackQuery(userQuery, messages, topicHint);
  // Our rocelec.com index replaces the web search API (ROCHESTER_SITE_WEB_SEARCH=1 re-enables it).
  if (perplexityWebFallback || (!datasheetGap && isRochesterSiteIndexEnabled() && !rochesterSiteWebSearchAllowed())) {
    const siteQ = useInformationalQuery ? searchQ : [topicHint, userQuery].filter(Boolean).join(" ");
    const rows = (await rochesterSiteIndexRows(siteQ, { topK: 5 }))
      // Datasheet-gap turns: only clearly related pages (news items share generic words).
      .filter((r) => useInformationalQuery || r.siteIndexCosine == null || r.siteIndexCosine >= 0.35)
      .map((r) => ({ ...r, ragPerplexityFallback: true }));
    console.info("[Rochester retrieval] " + JSON.stringify({ strategy: "site_index_fallback", kind: effectiveRoute.kind, hits: rows.length, webSearch: false }));
    return rows;
  }
  if (!isUsablePerplexitySearchApiKey(perplexityApiKey)) return [];
  const domainFilter = datasheetGap ? null : perplexityDomainFilterForQueryRoute(effectiveRoute, clientConfig);
  try {
    if (datasheetGap) console.info("[Rochester retrieval] " + JSON.stringify({ strategy: "datasheet_gap_web_search", part: gapPart }));
    const hits = await searchFn({
      query: searchQ,
      apiKey: perplexityApiKey,
      searchUrl,
      domains: domainFilter?.length ? domainFilter : clientConfig?.domains,
      maxResults: maxSearchResults,
      useDomainFilter: Boolean(domainFilter?.length),
    });
    return hits
      .map((h, idx) => ({
        title: h.title || `Web result ${idx + 1}`,
        url: String(h.url || h.link || "").trim(),
        snippet: String(h.snippet || h.text || "").trim(),
        sourceType: "site_search",
        ragPerplexityFallback: true,
      }))
      .filter((row) => row.url && /^https?:\/\//i.test(row.url));
  } catch (err) {
    console.warn("[Rochester RAG fallback] Perplexity search failed:", err.message);
    return [];
  }
}

function clientName(clientConfig) {
  return clientConfig?.defaultSource?.title || clientConfig?.clientId || "the company";
}

/**
 * Rochester keeps its tuned prompt. Every other company keeps its own
 * curated prompt and receives the same grounding discipline through
 * company-neutral rules, rather than ROCHESTER's power-supply text rewritten by regex.
 */
export function groundedPromptForClient(clientConfig, { agent = false } = {}) {
  if (!clientConfig) clientConfig = getClientConfig("rochester-electronics");
  const companyName = clientName(clientConfig);
  const domain = clientConfig.domains?.[0] || "the official website";
  // Max (Agent API) browses for itself: its own prompt, not the RAG prompt built around
  // EXTRACTED_PRODUCT_DATA (rochesterMaxPrompt.js explains why).
  if (agent) return buildRochesterMaxPrompt({ companyName, domain });
  const catalog = usesRochesterCatalog(clientConfig);
  const rules = buildGroundedSynthesisRules({
    companyName,
    domain,
    catalog,
    clientId: clientConfig.clientId,
  });
  return resolveSystemPrompt(clientConfig) + rules;
}

/**
 * Best-effort part token from a Tavily-discovered rocelec.com/part/<slug> URL,
 * so the crawler can look that exact candidate up instead of re-guessing
 * keywords from the user's free-text query.
 */
function partTokenFromRochesterUrl(url = "") {
  try {
    const { pathname } = new URL(url);
    const slug = pathname.split("/").filter(Boolean).pop() || "";
    return decodeURIComponent(slug).replace(/^\d+-/, "").replace(/-/g, " ").trim();
  } catch {
    return "";
  }
}

/**
 * Live commerce rows for Groq — dedupe URLs/parts and cap to requested list count.
 *
 * `catalogResults` are crawler rows (sourceType "catalog"/officialCatalogRecord)
 * carrying real stock/price/MOQ/spec fields from Rochester's commerce API —
 * these are the only rows allowed to answer stock/price/spec questions.
 * `searchResults` are Tavily discovery rows (sourceType "discovery", snippet
 * always blank by design) used only to find candidate parts; they are
 * filtered out here on purpose so Tavily's incomplete snippet text never
 * reaches Groq disguised as commerce evidence. With the crawler now running
 * by default (see needsLiveCommerceEvidence in rochesterQueryInterpretation.js),
 * `catalogResults` should be populated for essentially every turn, so no
 * stock/price/spec column should come back empty anymore.
 */
function rochesterCatalogRowsFromResults(results = []) {
  return (Array.isArray(results) ? results : []).filter(
    (r) => r?.sourceType === "catalog" || r?.officialCatalogRecord
  );
}

function rochesterCatalogEvidenceForProcurement(catalogResults = [], searchResults = []) {
  if (Array.isArray(catalogResults) && catalogResults.length) return catalogResults;
  return rochesterCatalogRowsFromResults(searchResults);
}

function rochesterEvidenceForGroq(catalogResults = [], searchResults = [], userQuery = "") {
  const catalogPool = [...catalogResults, ...searchResults].filter(
    (r) =>
      r?.sourceType === "catalog" ||
      r?.officialCatalogRecord ||
      r?.sourceType === "datasheet"
  );
  const requested = productListCountFromQuery(userQuery)?.count;
  const cap = requested || 12;
  return dedupeCatalogSearchResults(catalogPool, cap);
}

export function formatSearchResultsBlock(results = [], options = {}) {
  const clientConfig = options.clientConfig || getClientConfig("rochester-electronics");
  if (!results.length) {
    return `No official ${clientName(clientConfig)} pages were returned for this query.`;
  }
  const maxSnippet = options.maxSnippetChars ?? 320;
  const listN = Number(options.productListCount);
  const listHeader =
    Number.isFinite(listN) && listN > 0
      ? `PRODUCT LIST: ${listN} distinct parts below — your answer must include all ${listN} MPNs (one ## section each).\n\n`
      : "";
  return (
    listHeader +
    results
    .filter((item) => item.sourceType !== "catalog-meta")
    .map((item, idx) => {
      const title = item.title || item.name || `${clientName(clientConfig)} page`;
      const url = item.url || item.link || "";
      const cap =
        item.sourceType === "catalog" || item.officialTechnicalPdf
          ? Math.max(maxSnippet, Number(process.env.RAG_SNIPPET_CHARS || 2800), 900)
          : maxSnippet;
      const snippet = truncateText(
        item.snippet || item.content || item.text || item.description || "",
        cap
      );
      // Flag the authoritative document so synthesis prefers it over a
      // marketing page when the two disagree.
      const label =
        item.parametricValidation?.tier === "verified" || item.parametricValidation?.match
          ? `[${idx + 1}] (OFFICIAL DATASHEET PDF — PARAMETRIC VERIFIED) ${title}`
          : item.officialTechnicalPdf || item.sourceType === "datasheet"
            ? `[${idx + 1}] (OFFICIAL DATASHEET PDF) ${title}`
            : item.sourceType === "catalog"
              ? `[${idx + 1}] (ROCHESTER CATALOGUE) ${title}`
              : `[${idx + 1}] ${title}`;
      return `${label}\nURL: ${url}\n${String(snippet).trim()}`;
    })
    .join("\n\n")
  );
}

function extractGroqStreamText(payload) {
  if (!payload || typeof payload !== "object") return "";
  if (typeof payload.output_text === "string" && payload.output_text.trim()) {
    return payload.output_text.trim();
  }
  if (Array.isArray(payload.output)) {
    let acc = "";
    for (const item of payload.output) {
      if (item?.type !== "message" || !Array.isArray(item.content)) continue;
      for (const block of item.content) {
        if (block?.type === "output_text" && block.text) acc += block.text;
      }
    }
    if (acc.trim()) return acc.trim();
  }
  const choice = payload.choices?.[0];
  if (!choice) return "";
  return (
    choice.message?.content ||
    choice.text ||
    choice.delta?.content ||
    choice.delta?.text ||
    ""
  );
}

/** A deterministic response when the synthesis provider returns an empty stream. */
export function buildSearchEvidenceFallback(
  query,
  results = [],
  clientConfig = getClientConfig("rochester-electronics"),
  topicHint = ""
) {
  if (clientConfig.clientId === "rochester-electronics") {
    const hint = String(topicHint || "").trim();
    const ranked = hint
      ? selectResultsForOfficialSources(results, { topicHint: hint, query: `${hint} datasheet` })
      : rankSearchResultsForQuery(results, query);
    const catalog = ranked.find(
      (item) => item?.sourceType === "catalog" || item?.officialCatalogRecord
    );
    const datasheet = ranked.find(
      (item) => item?.officialTechnicalPdf || item?.sourceType === "datasheet"
    );
    if (catalog || datasheet) {
      const partLabel = String(catalog?.title || query || "this part").trim();
      const pageUrl = String(catalog?.url || catalog?.link || "").trim();
      const pdfUrl = datasheetUrlFromResult(datasheet);
      const snippet = String(catalog?.snippet || datasheet?.snippet || "")
        .replace(/\s+/g, " ")
        .trim();
      const lines = [
        snippet
          ? `Rochester Electronics lists **${partLabel}** on the official catalogue.`
          : `Rochester Electronics lists **${partLabel}** on rocelec.com.`,
      ];
      if (pageUrl) {
        lines.push("", `[${partLabel} – Rochester Electronics](${pageUrl})`);
      }
      const dsBlock = formatDatasheetMarkdownSection(
        extractPartCandidates(partLabel, { max: 1 })[0] || partLabel,
        pdfUrl
      );
      if (dsBlock) lines.push("", dsBlock);
      return lines.join("\n").trim();
    }
    const urls = ranked
      .map((item) => String(item.url || item.link || "").trim())
      .filter((u) => /^https?:\/\//i.test(u))
      .slice(0, 3);
    return buildRochesterSafeSynthesisFallback(urls);
  }

  const evidence = rankSearchResultsForQuery(results, query)
    .filter((item) => !isGenericApplicationUrl(item?.url || item?.link || ""))
    .map((item) => ({
      title: String(item.title || "Technical document").trim(),
      snippet: String(item.snippet || item.content || "").replace(/\s+/g, " ").trim(),
    }))
    .filter((item) => item.snippet)
    .slice(0, 3);

  if (!evidence.length) {
    return `No usable technical-document text was returned for **${query}**. Please retry the search; no product claim has been generated without evidence.`;
  }

  return [
    `## Verified documentation for ${query}`,
    "The answer model did not return usable text, so the verified search evidence is shown directly rather than leaving a blank response.",
    "",
    ...evidence.map((item) => `- **${item.title}:** ${truncateText(item.snippet, 700)}`),
    "",
    `The sources below include official ${clientName(clientConfig)} documentation and any explicitly labelled manufacturer datasheet PDF.`,
  ].join("\n");
}

/**
 * Short rules keyed to the SHAPE of a datasheet question, placed after the question.
 * The same rules inside the long checklist were skipped by the writer: grade comparisons
 * answered with typicals only (AD534 J/K/L), "thresholds" answered with one row
 * (2EDF7275 VINH only), a cascade's system input power not computed (HMC589), a
 * load-range formula evaluated at the maximum load (LT3080 IMID), a 25 °C value quoted
 * "at 125 °C" (IRFB3306 VSD).
 */
export function datasheetQuestionShapeRules(question = "") {
  const q = String(question || "");
  const rules = [];
  if (/\b(?:grades?|suffix(?:es)?|versions?|variants?)\b/i.test(q) && /\b(?:compare|comparison|vs\.?|versus|differ|between|each)\b|\b[A-Z]\s*,\s*[A-Z]\s*(?:,|and)\s*[A-Z]\b/i.test(q)) {
    rules.push("For each grade / variant give its guaranteed limit (Max for errors, offsets, currents; Min for gains) side by side, then the typical; a comparison of typicals alone does not answer it.");
  }
  if (/\b(?:thresholds|currents|limits|ratings|voltages|resistances|times)\b/i.test(q)) {
    rules.push("A plural ask covers every row of that group in the table: both rising and falling thresholds, hysteresis and input pull-up / pull-down resistance; the quiescent current of every supply pin or side; each listed limit with min / typ / max.");
  }
  if (/\bcascad\w*|\btwo of them\b|\bsecond stage\b|\blast stage\b|\bstages\b/i.test(q) && /\bP1\s?dB|compression|input power\b/i.test(q)) {
    rules.push("Cascade: total gain = sum of stage gains in dB. The SYSTEM input power that drives the last stage to its output P1dB = P1dB(out) - total gain + 1 dB (the stage is 1 dB compressed there); give that system-input value, not only the interstage level.");
  }
  if (/\b\d+(?:\.\d+)?\s*m?A\s*(?:to|-|–)\s*\d+(?:\.\d+)?\s*m?A\b|\bload range\b|\bover (?:a|the) load\b/i.test(q)) {
    rules.push("A load range with a datasheet formula: when the formula has a mid / average load-current term, evaluate it at (Imin + Imax) / 2 of the user's range and keep every printed term; report the drop at the asked current separately.");
  }
  if (/\bwhich (?:value|one|number)\b.*\b(?:design|use)\b|\bfront page\b|\btable says\b|\bdesign with\b/i.test(q)) {
    rules.push("Design with the electrical-specification table: give its value for every frequency band / condition it lists, with min and typ for each, and explain that the front-page figure is a headline (typical / best-band) number.");
  }
  if (/\bat\s*[-−]?\d+\s*°\s*C\b/i.test(q)) {
    rules.push("For each value asked at that temperature, quote only a row printed at that temperature; when the table prints it only at another temperature (e.g. TJ = 25 °C), give it with its own temperature and say the asked temperature is not specified.");
  }
  if (/\befficien\w*|\bη\b/i.test(q) && /\b(?:hot|die|junction|dissipat\w*|loss(?:es)?|heat|temperature)\b/i.test(q)) {
    rules.push("Converter loss from an efficiency: Ploss = Pout × (1/η − 1) with Pout = VOUT × IOUT (it is not VIN × IOUT × (1 − η)); then TJ = TA + Ploss × RθJA of the asked package. Sanity-check the result: a TJ far above the abs-max means a wrong formula, not a real result.");
  }
  if (/\btoleran\w*|\baccuracy\b|\bbudget\b|\bwindow\b|±\s?\d/i.test(q)) {
    rules.push("A min / max pair around a nominal is a ± band of HALF the spread: 0.588 / 0.6 / 0.612 V is ±2 %, not 4 %. Worst-case output tolerance = reference ± band combined with the divider-ratio error (two ±1 % resistors move the ratio about ±1 % to ±2 %); give the resulting min and max output values.");
  }
  if (/\bguarantee\w*\b[^.?]{0,60}\b(?:start|turn[\s-]?on|trip|switch|reach|latch|wake)\w*|\b(?:start|turn[\s-]?on)\w*\b[^.?]{0,40}\bguarantee\w*/i.test(q)) {
    rules.push("To GUARANTEE a threshold is reached (start-up, turn-on, trip), design for the threshold's MAX value and the current's MAX (e.g. R ≤ (VIN(min) − VSTART(max)) / ISTART(max)); the MIN threshold only gives the best case. To guarantee it is NOT reached, use the MIN threshold.");
  }
  if (/\b(?:h[\s-]?bridge|bridge|motor|half[\s-]?bridge)\b/i.test(q) && /\b(?:power|dissipat\w*|burn|hot|die|junction|temperature|loss)\b/i.test(q)) {
    rules.push("An H-bridge conducts through one high-side AND one low-side FET in series: conduction loss = I² × (RDS(on),HS + RDS(on),LS), taking each value from its own row (high-side row and low-side row); do not label one FET's row as the combined value.");
  }
  if (/\b(?:ok(?:ay)?|fine|acceptable|safe|allowed|within|alright|good enough)\b/i.test(q) && /\d(?:\.\d+)?\s*(?:k?V|m?A|°\s?C|kHz|MHz)\b/i.test(q)) {
    rules.push("Judge the user's value against the RECOMMENDED OPERATING range of the asked variant: above its max (or below its min) is NOT OK even when it is at or below the absolute-maximum rating - abs-max is a damage limit, not an operating allowance. Say \"No\" / \"not recommended\" in that case and give both ranges.");
  }
  return rules.length ? `\n\nAlso for this question:\n- ${rules.join("\n- ")}` : "";
}

export function buildProSynthesisPayload(
  requestPayload = {},
  searchBlock = "",
  model = "gpt-4.1-mini",
  options = {}
) {
  const { budget = null, synthesizer = "groq" } = options;
  const clientConfig = options.clientConfig || getClientConfig("rochester-electronics");
  const incoming = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  const nonSystem = incoming.filter((m) => m && m.role !== "system");
  const system = (groundedPromptForClient(clientConfig));
  const lastUser = nonSystem[nonSystem.length - 1];
  const history = trimHistoryForGroq(nonSystem.slice(0, -1), budget || {});
  const question = lastUser ? String(lastUser.content || "").trim() : "";
  const topicHint = options.topicHint || "";
  const productListCount = options.productListCount ?? null;
  const isFollowUp = Boolean(
    options.isFollowUp &&
      (topicHint ||
        productListCount ||
        (clientConfig.clientId === "rochester-electronics" &&
          (options.conversationState?.priorRecommendedMpns?.length ||
            options.conversationState?.partNumbers?.length)))
  );
  const isNarrowFollowUp = Boolean(options.isNarrowFollowUp);
  const topicLabel = formatTopicLabel(topicHint);
  let bodyInstructions;
  if (clientConfig.clientId === "rochester-electronics") {
    const turnComposeMeta = isRochesterPipelineDebug() ? {} : null;
    bodyInstructions = buildRochesterTurnInstructions({
      messages: incoming,
      question,
      topicHint: topicLabel,
      isFollowUp,
      isNarrowFollowUp,
      conversationState: options.conversationState || null,
      datasheetRagMode: Boolean(options.datasheetRagMode),
      theoryOnlyTurn: Boolean(options.ragTheoryOnlyTurn),
      mixedTheoryRagTurn: Boolean(options.ragMixedTurn),
      productListCount,
      conversationConstraintsText: String(options.conversationConstraintsText || "").trim(),
      parametricContext: options.parametricContext || null,
      partFinderContext: options.partFinderContext || null,
      policyInformationalTurn: Boolean(options.ragPolicyTurn),
      ragPerplexityFallbackTurn: Boolean(options.ragPerplexityFallbackTurn),
      _composeMeta: turnComposeMeta,
    });
    // What the latest message means once references are resolved against the
    // thread ("What else do you need to confirm that?" → confirming delivery
    // timing). A fact for the writer, not a style rule.
    const interp = options.turnInterpretation;
    if (interp?.reason) {
      bodyInstructions +=
        `\n\nLATEST MESSAGE, RESOLVED AGAINST THE CONVERSATION: "${interp.reason}"` +
        (interp.part ? ` (part: ${interp.part})` : "") +
        ". Answer exactly that.";
    }
    if (turnComposeMeta && Object.keys(turnComposeMeta).length) {
      logRochesterPipeline("TURN_INSTRUCTIONS", {
        turnId: turnComposeMeta.turnId,
        routing: turnComposeMeta.routing || undefined,
        instructionBlocks: turnComposeMeta.instructionBlocks,
        includesConversationConstraints: turnComposeMeta.includesConversationConstraints,
        includesPromptBlock: turnComposeMeta.includesPromptBlock,
        activeMpn: topicLabel || options.conversationState?.partNumbers?.slice(-1)[0] || null,
        questionPreview: question.slice(0, 160),
        bodyInstructionChars: bodyInstructions.length,
        historyMessageCount: history.length + 1,
        datasheetRagMode: Boolean(options.datasheetRagMode),
        ragPerplexityFallbackTurn: Boolean(options.ragPerplexityFallbackTurn),
      });
    }
  } else if (isNarrowFollowUp) {
    bodyInstructions =
      (topicLabel
        ? `Follow-up about ${topicLabel}. `
        : "Follow-up question. ") +
      "Answer ONLY what was asked — 2 to 4 short sentences, plain prose (no ## headings, no tables, no bullet lists, no design/safety/mechanical sections, no related questions, no source lists).\n" +
      "Give exact numbers from the snippets. For output power include forced-air vs convection ratings when relevant.\n";
  } else {
    const companyFollowUp = (options.isFollowUp);
    bodyInstructions =
      (companyFollowUp
        ? buildFollowUpInstruction(topicLabel)
        : isFollowUp && topicLabel
          ? `Follow-up about ${topicLabel}. Stay on topic.\n`
          : "") +
      (topicLabel && !options.isFollowUp
        ? `The subject of this question is ${topicLabel}. Only report facts the results attribute to ${topicLabel}.\n`
        : "") +
      `Use ONLY the numbered live search results from ${clientConfig.domains[0]} below.\n` +
      "Before writing, check spelling, grammar, symbol rendering, and consistency between every name and its quoted facts. Never output raw LaTeX. If a requested fact is not in the sources, say what is verified and what remains unverified.\n" +
      "Write a long, professional answer in the same style as a grounded product answer: exact facts from the snippets, with ## sections only where they apply.\n" +
      "Use a markdown table when the answer compares multiple products, manufacturers, programs, specifications, or options.\n" +
      "Do NOT write \"Not specified in snippets\". Do not invent model names, stock, prices, or lifecycle claims.\n" +
      "Do NOT add ## Official sources or any link/source bullet list — the server adds verified source links separately.\n" +
      "End with ## Related questions (4–6 bullets). No --- horizontal rules. No bare URLs in the body.\n";
  }

  // Numeric grounding: web snippets often describe a sibling part / series, and the
  // writer filled gaps from memory (SEI RMCF0603 50 V vs 75 V, MM3014 18 dB vs 15 dB,
  // SMBJ "AEC-Q101 versions" that the datasheet does not list).
  bodyInstructions +=
    "\nNUMBERS AND CLAIMS: every value, rating, range, qualification or certification you state must appear in the numbered results below for the asked part. A datasheet table for its family / ordering-code variant counts as that part (e.g. LD1117#33 or LD1117 3.3 V for LD1117S33CTR; the RMCF datasheet row for RMCF0603) - use it and pick the matching variant row. " +
    "Do not take it from an unrelated part or a different series, earlier conversation turns, or your own knowledge. " +
    "If the results do not give it, say in one sentence that the sources found do not state it (and offer to check the datasheet), instead of estimating. " +
    "CALCULATIONS ARE NOT ESTIMATES: a value computed from values in the results (a sum, product, ratio, unit conversion, derating, junction rise, cascaded gain, error band, battery life) is required whenever the question asks for it - show the formula with the datasheet values and the result; never answer that the datasheet does not state a result you can compute. USER FORMAT: when the question itself asks for a format (a table with named columns, a row limit, a citation for each row), follow it exactly - those columns, at most that many rows, and the [n] source number inside each row; this overrides the default layout. Only list items the results describe as what was asked (a privacy policy is not a service). PIN NUMBERS: state a pin number only when the excerpt prints that number with that pin name (a pin table or numbered list). A pinout drawing extracted as a list of names without numbers does not give pin numbers - then say the excerpts do not show the pin numbers and point to the datasheet pin-configuration page; never infer numbers from the order of names. MERGED TABLE CELLS: a value that repeats down one column for unrelated rows with different units is an extraction artifact - report that cell as not specified.\n";
  // Datasheet answers: the misreads a 20-part × 4-turn audit found in gpt-4.1-mini
  // answers (typ read as min, 25 °C limit given for "over temperature", ±15 V row on a
  // 5 V question, 1 W into 8 Ω input worked out wrong, "No" next to in-range values).
  if (options.datasheetRagMode) {
    bodyInstructions +=
      "\nDATASHEET ANSWER CHECKLIST: " +
      "(1) Table rows end with their column labels, e.g. [Min —, Typ 10, Max 40 mA] or [H SUFFIX: Min —, Typ 0.75, Max 1.2 mA]: take min / typ / max only from those labels, give every limit the row states for each asked item, and call a Typ-only value typical, never guaranteed. " +
      "(2) Use only the table whose conditions (supply voltage, temperature range, grade or suffix, package) match the question, and keep using that same table in follow-ups. \"Worst case\", \"over temperature\" or \"full range\" means the row specified over the full temperature range. " +
      "(3) Calculations: write the formula, substitute the datasheet values, compute, then check units and magnitude (µ/m/k prefixes, hours vs years). Drift is referenced to 25 °C; a %-of-full-scale error uses the full-scale value; a variant code that encodes a value (frequency, voltage) must be decoded from the datasheet's own naming pattern. A switching converter's on-time is duty × period (buck D = VOUT / VIN), never the period minus the minimum off-time. An estimate built from limits keeps one column throughout (min with min, typ with typ) and is labelled with that column. " +
      "(4) A yes / no answer must agree with the numbers you give (inside the allowed range → yes). " +
      "(5) A chunk marked \"NOT the … supply asked about\" is another supply's table: never quote it for the asked supply. A line \"(… row has merged cells; its group prints them in adjacent rows - …)\" gives that row's values; prefer it over another document's selector table. " +
      "(6) PDF text can garble a stacked formula in a table cell (\"(X 1 − X 10 2)(VY 1 −Y 2 ) + Z 2\" is (X1−X2)(Y1−Y2)/10 V + Z2): when the same formula is printed plainly elsewhere, use the plain one, and reject a result outside the device's own input / output range. " +
      "(7) A converter LSB is the converter's full-scale range from its transfer function divided by 2^N, not the application's span. A design-limit question (minimum load to latch, largest resistor, worst-case error) gets ONE number from the guaranteed limit (the Max of a current the circuit must exceed, the Min of a gain it must reach; a thyristor stays on after the gate pulse only if the load current has reached the latching current IL - the lower holding current IH applies once it is latched). " +
      "(8) When the asked variant / ordering code is not a row of a table, say it is not listed and give the listed rows around it; never give another row's value as the asked variant's. " +
      "(9) \"Can it reach / is it guaranteed / is it met\" questions: check every limit in the excerpts before answering yes - an input can never exceed the supply or the absolute-maximum input range (codes above that input are unused, so full scale is not reached); a threshold written as a fraction of a supply (0.7 × VCC) is computed at the asked supply before comparing; a value between the guaranteed min and max thresholds is not guaranteed. " +
      "(10) A tolerance or error band \"over temperature\" uses the row's min / max over the full temperature range, not the 25 °C initial accuracy; a datasheet design formula (a midpoint / average current term, a ballast or offset term) is used exactly as printed, with every term. " +
      "(11) A parameter split into sub-rows by an operating condition (\"VDD(REG) present / not present\", enabled / disabled, with / without load) takes the sub-row matching the user's scenario - \"main supply off, only the coin cell\" is the \"not present\" row. A table with one column per package (DWW-16 | DW-16 | DBQ-16) is read in the column of the asked part's own package (decoded from its ordering code), never a neighbouring column. " +
      "(12) \"Can I connect / load it with X\" questions: check the pin's source / output impedance, drive limit and any buffering advice in the excerpts; a load comparable to or lower than the stated source impedance causes an error - say so and give the datasheet's remedy, never \"no issue\" without that check. Also give the accuracy the datasheet states for that output. " +
      "(13) Name a package, pin count or ordering option only as the excerpts spell it; when the asked ordering code's package is not one the excerpts list, say this datasheet does not cover that package instead of guessing its name or data. " +
      "(14) A value belongs to the asked condition only when its row's own or carried condition (\"[condition carried from row above: …]\") matches every asked number (supply AND load / current AND temperature); a row at another load (ISINK = 5 mA when 50 mA is asked) is not that value - state the condition it is specified at, or say the datasheet gives no value for the asked combination. " +
      "(15) An \"ASKED PART GRADE\" or \"ASKED PART PACKAGE\" line above the results is decoded from the datasheet and is binding: quote only that grade's / package's columns, rows and thermal data; a TO-92 or A-grade value is never given for a SOT-23 or B-grade part. Only mention pins, address bits or options the asked part's own pin table lists. " +
      "(16) Work the circuit before quoting a minimum: a current set by the user's components (supply minus output over the series resistor, divider current = VREF / R) is computed and used in power and error results, and the datasheet minimum is only the floor it must stay above. When a result depends on a value that itself depends on the result (RDS(on) at the junction temperature the dissipation produces), use the datasheet value at the resulting temperature and say so. " +
      "(17) A register code, address or count is computed from the datasheet's LSB, bit layout or page size (value / LSB → integer → hex, two's complement for negatives); never say the datasheet does not give it when the LSB or layout is in the excerpts." +
      " (18) A setting the user proposes (\"I'll set R to the minimum\", \"rated to 28 V so 12 V is fine\") is checked, not echoed: compute what it produces with the datasheet formula (min / typ / max) and compare with every limit in the excerpts (peak / continuous rating, protection or OVP threshold, recommended range); say plainly when the premise is wrong and what happens instead. (19) When the excerpts describe several variants (a table of device options, \"only the … version has …\", per-variant pin or output behaviour), state only the asked variant's behaviour and name it; another variant's feature is never the asked part's. A row qualified by an option or grade (\"(A option only)\", \"ADuM3223A/ADuM4223A\", \"NCP3020B\", \"H-Grade\") belongs only to that option: decode the asked part's option / grade letter from its ordering code, use the unqualified row for any other grade, and say plainly when the asked part lacks the feature. When the asked ordering code encodes a value (output voltage, frequency) that has no table of its own, say that first, then give the nearest listed version's values labelled with that version. (20) A usable range or limit is the tightest of every stated constraint (input range vs PGA / common-mode headroom, output swing, recommended vs abs-max): name the binding one. (21) A formula input that the excerpts do not give is not a reason to stop: use a value the excerpts give for it (another table, a design example), otherwise state one clearly labelled assumption (e.g. a bus standard's value) and still compute the result. (22) Answer every part of a multi-part message (each \"?\", each \"and … what\"): every asked quantity gets its value with conditions, or an explicit \"not in the excerpts\" - never stop after the first one. (24) PDF text often drops the µ sign: a pin bias / source / quiescent current printed as \"13 A\" or \"440 mA\" (or a test condition \"ID = 250 A\") is µA when amps would be impossible for that pin - use µA and say so, never compute with the impossible value. (23) Before writing that a value is not specified, search every excerpt for its symbol (VF, IFSM, Vuvd, tto): a matching row must be quoted. A footnote or condition attached to a row (\"specified for VIN ≥ 7 V\", \"PT version only\", pulse test) travels with the value and can turn the yes / no. When the datasheet prints an equation for the asked quantity (gate-drive power, bootstrap capacitor, dynamic power (CPD + CL) × VCC² × f), use that equation with every term. A part's dissipation is every current through it times its own drop (collector + base drive, (VIN − VOUT) × I + quiescent), checked against the asked package's θJA; between two specified temperatures or currents, interpolate linearly and label it an estimate.\n";
  }
  // Placed after the question, where gpt-4.1-mini weighs it most: the same rule in the
  // system prompt and in the checklist above did not stop "the datasheet does not state
  // the cascaded gain / derated power / precharge current" refusals.
  const computeTail = options.datasheetRagMode
    ? "\n\nAnswer rule: if any part of this question needs arithmetic on datasheet values (gain sums, dB/power steps, derating, junction rise, error bands, ratios, battery life, a resistor or current from a formula), find the inputs in the results, write formula → numbers → result, and check units. Never reply that the datasheet does not state a value you can compute from it. Temperature coefficients apply from 25 °C to the asked temperature."
    : "";
  const shapeTail = options.datasheetRagMode ? datasheetQuestionShapeRules(question) : "";
  const enrichedUser = {
    role: "user",
    content: `${bodyInstructions}\n${searchBlock}\n\nQuestion: ${question}${computeTail}${shapeTail}`,
  };
  const payload = {
    model,
    messages: [{ role: "system", content: system }, ...history, enrichedUser],
    temperature: requestPayload.temperature ?? 0.2,
    stream: true,
    max_tokens: requestPayload.max_tokens || 4096,
  };
  if (synthesizer === "perplexity") {
    payload.return_citations = true;
    payload.return_related_questions = true;
  }
  return payload;
}

/**
 * Site + datasheet hits for a part, ranked. The Agent API's own browsing does
 * not reliably resolve an exact orderable part number on a catalogue site, so
 * the Max tier is handed the same verified documents the other tiers use.
 */
export async function collectPartEvidence({
  query,
  clientConfig,
  keywordSearch,
  maxResults = 6,
}) {
  const catalogPromise = usesRochesterCatalog(clientConfig)
    ? fetchRochesterCatalogEvidence({ query, clientConfig }).catch(() => [])
    : Promise.resolve([]);

  if (!keywordSearch?.fetchSearchResults && !usesRochesterCatalog(clientConfig)) return [];
  if (!query) return [];

  const lookup = (domains, max) => {
    if (usesRochesterCatalog(clientConfig)) {
      return fetchRochesterCommerceSearchResults({
        query,
        clientConfig,
        maxResults: max,
      }).catch(() => []);
    }
    return keywordSearch?.fetchSearchResults
      ? keywordSearch
          .fetchSearchResults({
            query,
            apiKey: keywordSearch.apiKey,
            searchUrl: keywordSearch.searchUrl,
            domains,
            maxResults: max,
          })
          .catch(() => [])
      : Promise.resolve([]);
  };

  const [siteHits, datasheets, catalogResults] = await Promise.all([
    lookup(clientConfig.domains, maxResults),
    catalogPromise.then((rows) =>
      rows.some((item) => item.officialTechnicalPdf)
        ? []
        : findDocumentDatasheets({
            query,
            documentDomains: clientConfig.documentDomains || [],
            fetchSearchResults: keywordSearch?.fetchSearchResults,
            searchApiKey: keywordSearch?.apiKey,
            searchUrl: keywordSearch?.searchUrl,
          }).catch(() => [])
    ),
    catalogPromise,
  ]);

  const onTopic = filterResultsToPart(siteHits, query);
  return rankSearchResultsForQuery(
    [...catalogResults, ...datasheets, ...onTopic.results],
    query
  ).slice(0, maxResults);
}

/** Verified-URL block appended to an Agent API input. */
export function formatEvidenceForAgent(evidence = [], companyName = "the company") {
  if (!evidence.length) return "";
  const lines = evidence.map((item, idx) => {
    const marker = item.officialTechnicalPdf ? " (official datasheet PDF)" : "";
    return `[${idx + 1}] ${item.title || "Document"}${marker}\nURL: ${item.url}\n${String(item.snippet || "").trim()}`;
  });
  return [
    "",
    `Verified ${companyName} documents for this question. These URLs are confirmed to exist — use them as`,
    "primary evidence and cite them directly instead of reporting that nothing was found:",
    ...lines,
  ].join("\n");
}

export function citationsFromSearchResults(
  results = [],
  query = "",
  clientConfig = getClientConfig("rochester-electronics"),
  topicHint = "",
  options = {}
) {
  if (options.parametricResearch) {
    const rag = parametricRagCitationUrls(results);
    if (rag.length) return rag;
  }
  const ranked = selectResultsForOfficialSources(results, {
    topicHint: String(topicHint || "").trim(),
    query,
  });
  const urls = ranked
    .map((r) => datasheetUrlFromResult(r) || r.url || r.link)
    .filter((u) => u && !isGenericApplicationUrl(u) && !isUnusableSourceUrl(u));
  const companyUrls = filterOfficialCitations(urls, clientConfig).map((source) => source.url);
  const hint = String(topicHint || "").trim();
  if (clientConfig?.clientId === "rochester-electronics" && hint) {
    const pdf = pickBestDatasheetUrl(results, hint)?.url;
    if (pdf && !companyUrls.includes(pdf)) companyUrls.push(pdf);
  }
  return [...new Set(companyUrls)];
}

/** Pro tier — Search API only (no Groq / Sonar synthesis). */
export function relatedQuestionsFromSearchResults(results = [], query = "", clientConfig = getClientConfig("rochester-electronics")) {
  const q = String(query || "").trim();
  const productHint = q.length > 8 ? q : "this product";
  const questions = [];
  const seen = new Set();
  for (const item of results) {
    const title = String(item.title || item.name || "").trim();
    if (!title || title.length < 4) continue;
    const shortTitle = title.replace(/\s*[|\-–—].*$/, "").trim().slice(0, 80);
    const candidate = `What does ${clientName(clientConfig)} document for ${shortTitle}?`;
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    questions.push(candidate);
    if (questions.length >= 5) break;
  }
  if (questions.length < 3) {
    questions.push(`What official ${clientName(clientConfig)} documentation is available for ${productHint}?`);
    questions.push(`Where can I find the official source for ${productHint} on ${clientConfig.domains[0]}?`);
  }
  return sanitizeRelatedQuestions(questions).slice(0, 6);
}

export function formatProSearchAnswerMarkdown(query, results = [], options = {}) {
  const maxSnippet = options.maxSnippetChars ?? 900;
  if (!results.length) {
    return (
      `We could not find official Rochester pages for **${query}** on rocelec.com.\n\n` +
      "Try a specific model number (for example LCM300, LPP300) or add “datasheet” to your query."
    );
  }

  const lines = [
    `Here are the top official Rochester pages for **${query}** (live web search on rocelec.com).`,
    "",
    "Review the excerpts below, then open the source links for full specifications and PDF datasheets.",
    "",
  ];

  results.forEach((item, idx) => {
    const title = item.title || item.name || "Rochester page";
    const url = item.url || item.link || "";
    const snippet = truncateText(
      item.snippet || item.content || item.text || item.description || "",
      maxSnippet
    );
    lines.push(`### ${idx + 1}. [${title}](${url})`);
    if (snippet) {
      lines.push("");
      lines.push(snippet);
    }
    lines.push("");
  });

  lines.push("## Official sources");
  results.forEach((item) => {
    const title = item.title || item.name || "Rochester page";
    const url = item.url || item.link || "";
    if (url) lines.push(`- [${title}](${url})`);
  });

  return lines.join("\n").trim();
}

/** Stream Pro answer built only from Perplexity Search API JSON (no LLM). */
export async function streamProSearchOnlyAnswer({
  res,
  requestPayload,
  queryStartTime,
  stopHeartbeat,
  perplexityApiKey,
  searchUrl,
  maxSearchResults,
}) {
  const userQuery = extractLastUserQuery(
    Array.isArray(requestPayload.messages) ? requestPayload.messages : []
  );
  if (!userQuery) {
    stopHeartbeat();
    res.write(`data: ${JSON.stringify({ error: "Missing user query" })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  let searchResults;
  try {
    searchResults = await fetchPerplexitySearchResults({
      query: userQuery,
      apiKey: perplexityApiKey,
      searchUrl,
      maxResults: maxSearchResults,
    });
  } catch (err) {
    stopHeartbeat();
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  stopHeartbeat();
  const answerText = formatProSearchAnswerMarkdown(userQuery, searchResults, {
    maxSnippetChars: 900,
  });
  const chunkSize = 280;
  for (let i = 0; i < answerText.length; i += chunkSize) {
    const piece = answerText.slice(i, i + chunkSize);
    res.write(`data: ${JSON.stringify(toSonarDeltaFrame(piece))}\n\n`);
  }

  const responseTimeMs = Math.max(100, Date.now() - queryStartTime);
  const cites = citationsFromSearchResults(searchResults, userQuery);
  const related = relatedQuestionsFromSearchResults(searchResults, userQuery);
  const metaPayload = {
    response_time_ms: responseTimeMs,
    search_mode: "pro",
    citations: cites.length ? cites : undefined,
    related_questions: related.length ? related : undefined,
  };
  res.write(`data: ${JSON.stringify(metaPayload)}\n\n`);
  res.end();

  return { userQuery, accumulatedText: answerText, responseTimeMs, cites, searchMode: "pro" };
}

/**
 * Standard tier — Groq synthesis after Search API (legacy helper; Standard uses Groq-only in middleware).
 * @param {"groq"|"perplexity"} synthesisKind — use groq only in production
 */
/** Split a finalized answer into display lines; long paragraphs break at sentence ends. */
function answerLines(text = "") {
  const out = [];
  for (const line of String(text).split(/(?<=\n)/)) {
    if (line.length <= 160) {
      out.push(line);
      continue;
    }
    // Split only AFTER sentence punctuation + whitespace. The previous
    // match()-based regex required whitespace after every "." and silently
    // DROPPED text before decimals and URLs ("…operates at 1.65 V to 3." →
    // "6 V**.", "[datasheet — p.21](https://…opa333.pdf#page=21)" → "pdf#page=21)").
    // split() with a lookbehind keeps every character: pieces join back to the line.
    const sentences = line.split(/(?<=[.!?]\s+)/);
    out.push(...sentences.filter(Boolean));
  }
  return out.filter((l) => l.length);
}

export { answerLines as splitAnswerLinesForStream };

/**
 * Stream a finalized answer to the UI line by line so the user sees it flow.
 * The text is final (validated, links fixed), so nothing changes afterwards.
 * Pace: word by word, the whole answer in about 1.5-6 s.
 */
async function writeProgressiveDeltas(res, text = "") {
  // Word by word, paced so a whole answer types out in ~1.5-6 s (about 400 chars/s), never cut mid-word.
  const words = String(text || "").match(/\S+\s*|\s+/g) || [];
  const tickMs = 30;
  const perTick = Math.max(1, Math.round(words.length / (Math.min(6, Math.max(1.5, String(text || "").length / 400)) * 1000 / tickMs)));
  for (let i = 0; i < words.length; i += perTick) {
    if (res.writableEnded || res.destroyed) return;
    res.write(`data: ${JSON.stringify(toSonarDeltaFrame(words.slice(i, i + perTick).join("")))}\n\n`);
    await new Promise((r) => setTimeout(r, tickMs));
  }
}

/**
 * "Back to TPA6211A1 — price and stock?" / "Could the TLV717 LDO drive…" inside a thread where the
 * user introduced TPA6211A1DRB / TLV71727PDQNT: the short name was looked up on its own and matched
 * a sibling (TPA6211A1DRBR) or an unrelated document. When exactly one full MPN the user named
 * earlier starts with it, the latest question means that part.
 */
function expandShortPartBackReference(messages = []) {
  const last = messages.length - 1;
  if (last < 2 || messages[last]?.role !== "user") return messages;
  const q = String(messages[last].content || "");
  const earlier = collectUserIntroducedParts(messages.slice(0, last), 12);
  if (!earlier.length) return messages;
  let out = q;
  for (const token of extractPartCandidates(q, { max: 3 })) {
    const key = normalizePartKey(token);
    if (key.length < 5 || earlier.some((p) => normalizePartKey(p) === key)) continue;
    const fuller = [...new Set(earlier.filter((p) => {
      const k = normalizePartKey(p);
      return k.length > key.length && k.startsWith(key);
    }))];
    if (fuller.length === 1) out = out.split(token).join(fuller[0]);
  }
  if (out === q) return messages;
  return [...messages.slice(0, last), { ...messages[last], content: out }];
}

export async function streamProTierAnswer({
  res,
  requestPayload,
  readEnvVar,
  initialEnv,
  queryStartTime,
  stopHeartbeat,
  perplexityApiKey,
  synthesisApiKey,
  synthesisUrl,
  synthesisModel,
  searchUrl,
  maxSearchResults,
  searchMode = "pro",
  synthesisKind = "groq",
  fetchSearchResults = fetchPerplexitySearchResults,
  clientConfig = getClientConfig("rochester-electronics"),
  /**
   * Keyword search used for the datasheet CDN lookup and as a fallback when
   * the tier's own provider returns nothing about the requested part. Pro's
   * semantic search answers part numbers with "similar" catalogue entries.
   */
  keywordSearch = null,
}) {
  requestPayload = restatePartPointerTurn(requestPayload);
  const useGroqSynthesis = synthesisKind !== "perplexity";
  synthesisUrl = normalizeOpenAiChatCompletionsUrl(synthesisUrl);
  const bypassSearchCache =
    Boolean(requestPayload?.skip_cache) ||
    clientConfig.clientId === "rochester-electronics" ||
    isApiCacheDisabled();
  let catalogListContinuation = null;
  const messages = expandShortPartBackReference(Array.isArray(requestPayload.messages) ? requestPayload.messages : []);
  let { userQuery, searchQuery, topicHint, isFollowUp, isNarrowFollowUp } =
    resolveGroundedSearchQuery(messages, {
      advancedEnergy: false,
    });

  let rochesterConversationalAnswer = null;
  let rochesterRagRequestOpts = null;
  if (clientConfig.clientId === "rochester-electronics") {
    const { resolveRochesterRetrievalModeFromRequest, logRochesterRetrievalModeChoice, enterRochesterWebOnlyTier } =
      await import("../rag/rochesterRetrievalModeContext.js");
    // Tiers: Standard = Serper + LLM (no datasheet RAG); Pro = datasheet RAG +
    // Perplexity Search API + LLM; Max = Perplexity Agent API (not this path).
    if (searchMode === "standard") enterRochesterWebOnlyTier();
    const effectiveMode = resolveRochesterRetrievalModeFromRequest(requestPayload);
    rochesterRagRequestOpts = { retrievalModeOverride: effectiveMode };
    logRochesterRetrievalModeChoice({
      requestPayload,
      userQuery,
      clientId: clientConfig.clientId,
      sessionId: requestPayload.session_id,
    });
    const convEarly = classifyRochesterUserTurn(userQuery, messages);
    const partClarification = !convEarly.skipRetrieval && needsRochesterPartNumber(userQuery, messages, topicHint);
    if (!partClarification && !convEarly.skipRetrieval && CONVERSATION_RECALL_RE.test(userQuery) && messages.length > 1) {
      const recall = await answerFromConversation({
        messages,
        userQuery,
        call: (payload) => callSynthesisJsonOnce({ synthesisUrl, synthesisApiKey, synthesisModel, payload, timeoutMs: 15_000 }),
      }).catch((err) => {
        console.warn("[recall] conversation answer failed:", err?.message || err);
        return "";
      });
      if (recall) {
        rochesterConversationalAnswer = recall;
        topicHint = "";
        isFollowUp = false;
        isNarrowFollowUp = false;
        searchQuery = userQuery;
      }
    }

    if (partClarification) {
      // A pin / rating question about no particular part: ask for it instead of
      // letting the writer invent values for some device.
      rochesterConversationalAnswer = partClarification;
      topicHint = "";
      isFollowUp = false;
      isNarrowFollowUp = false;
      searchQuery = userQuery;
    } else if (convEarly.skipRetrieval) {
      rochesterConversationalAnswer = convEarly.reply;
      topicHint = "";
      isFollowUp = false;
      isNarrowFollowUp = false;
      searchQuery = userQuery;
    } else if (convEarly.confirmedMpn) {
      topicHint = convEarly.confirmedMpn;
      searchQuery = buildPartScopedRagQuery(convEarly.confirmedMpn, userQuery);
      isFollowUp = false;
      isNarrowFollowUp = false;
    }
  }
  let pipelineCommerceQuery = "";
  if (isRochesterPipelineDebug() && clientConfig.clientId === "rochester-electronics") {
    logRochesterPipeline("UI_INPUT", {
      searchMode,
      userQuery,
      messageCount: messages.length,
      uiThread: summarizeUiMessages(messages, 10),
      resolvedSearchQuery: searchQuery,
      resolvedTopicHint: topicHint || null,
      isFollowUp,
      isNarrowFollowUp,
    });
  }
  if (clientConfig.clientId === "rochester-electronics") {
    catalogListContinuation = resolveCatalogListContinuation(messages, userQuery);
  }
  const pendingQtyForNamedMpn = pendingCommerceQuantityAwaitingMpn(messages, userQuery);
  const rochesterCommerceFollowUp =
    clientConfig.clientId === "rochester-electronics" &&
    isFollowUp &&
    (isProcurementQuantityFollowUp(userQuery) ||
      isStockOrPriceFollowUp(userQuery) ||
      rochesterQueryRequestsCommerce(userQuery) ||
      Boolean(pendingQtyForNamedMpn));
  const threadUserParts = rochesterCommerceFollowUp ? collectUserIntroducedParts(messages) : [];
  if (
    (!rochesterConversationalAnswer) &&
    shouldContextualizeSearchQuery(userQuery, {
      isFollowUp,
      isNarrowFollowUp,
      advancedEnergy: false,
      messages,
    }) &&
    !(rochesterCommerceFollowUp && threadUserParts.length)
  ) {
    searchQuery = await contextualizeFollowUpSearchQuery({
      messages,
      userQuery,
      searchQuery,
      synthesisUrl,
      synthesisApiKey,
      synthesisModel,
    });
    let contextualPart = extractPartCandidates(searchQuery, { max: 1 })[0];
    if (
      clientConfig.clientId === "rochester-electronics" &&
      !contextualPart &&
      !topicHint &&
      isUnresolvedReferenceFollowUp(userQuery)
    ) {
      // "give me its datasheet" after an answer with no orderable MPN: the
      // rewrite may only carry a generic name ("Intel 8096"). Keep the user's own
      // earlier wording so retrieval finds the same documents as that turn.
      const priorUser = [...messages.slice(0, -1)].reverse().find((m) => m?.role === "user");
      const anchor = String(priorUser?.content || "").trim().slice(0, 220);
      if (anchor && !searchQuery.toLowerCase().includes(anchor.toLowerCase())) {
        searchQuery = `${searchQuery} ${anchor}`.replace(/\s+/g, " ").trim();
      }
    }
    const userPartKeys = new Set(threadUserParts.map((p) => normalizePartKey(p)));
    if (contextualPart && userPartKeys.size && !userPartKeys.has(normalizePartKey(contextualPart))) {
      const anchor =
        resolveAuthoritativeListedMpnFromThread(messages, userQuery) || threadUserParts.at(-1);
      if (anchor) searchQuery = buildPartSearchQuery(userQuery, anchor);
      // The rewriter shortened the user's ordering code to its family ("TL431" for
      // TL431AIDBZR,215): the follow-up then read other makers' TL431 sheets. Keep the
      // user's own part when the rewrite is a prefix of it.
      const anchorKey = normalizePartKey(anchor || "");
      const shortKey = normalizePartKey(contextualPart);
      if (anchor && shortKey.length >= 3 && anchorKey.startsWith(shortKey)) contextualPart = anchor;
    }
    if (contextualPart && isSecondaryPartMention(userQuery, contextualPart)) {
      const subject = resolveCompanyTopicFromMessages(messages);
      if (subject && normalizePartKey(subject) !== normalizePartKey(contextualPart)) {
        contextualPart = subject;
        searchQuery = buildPartSearchQuery(userQuery, subject);
      }
    }
    if (contextualPart && !isRochesterPriorAnswerRecallTurn(userQuery)) {
      const commerceFollowUp =
        rochesterQueryRequestsCommerce(userQuery) ||
        isStockOrPriceFollowUp(userQuery) ||
        isProcurementQuantityFollowUp(userQuery);
      const authoritative =
        clientConfig.clientId === "rochester-electronics"
          ? resolveAuthoritativeListedMpnFromThread(messages, userQuery)
          : "";
      if (commerceFollowUp && (authoritative || topicHint)) {
        topicHint = authoritative || topicHint;
      } else if (!topicHint) {
        topicHint = contextualPart;
      } else if (!commerceFollowUp) {
        topicHint = contextualPart;
      }
    } else if (!topicHint) {
      const scope = pickMessageScopeForSearch(messages, userQuery, { advancedEnergy: false });
      topicHint = (resolveCompanyTopicFromMessages(scope));
    }
    if (!isFollowUp && topicHint) isFollowUp = true;
  }

  const isRochesterClient = clientConfig.clientId === "rochester-electronics";
  const rochesterDatasheetRagMode =
    isRochesterClient &&
    isRochesterDatasheetRagMode(rochesterRagRequestOpts?.retrievalModeOverride);
  if (isRochesterClient && isRochesterPriorAnswerRecallTurn(userQuery)) {
    isNarrowFollowUp = false;
    isFollowUp = true;
    const recalled =
      topicHint ||
      resolveLikelyCorrectedPartFromThread(messages, userQuery) ||
      resolvePartFromLastAssistant(messages, userQuery);
    if (recalled) {
      topicHint = recalled;
      searchQuery = buildPartSearchQuery(userQuery, topicHint);
    }
  }
  let productMemory = null;
  let memoryFirstAnswer = null;
  let skipSiteSearch = false;
  let requiresFreshSearch = false;
  let rochesterUseOrchestrator = false;
  if (isRochesterClient) {
    if (rochesterConversationalAnswer) {
      skipSiteSearch = true;
      memoryFirstAnswer = null;
    }
    productMemory = buildRochesterProductMemory(
      pendingQtyForNamedMpn
        ? messages
        : sliceMessagesForActiveTopicWindow(messages)
    );
    if (!rochesterConversationalAnswer) {
    const newTopicTurn = isStandaloneTopicAnchor(userQuery, messages);

    if (newTopicTurn) {
      const [freshPart] = extractPartCandidates(userQuery, { max: 1 });
      topicHint = freshPart || "";
      isFollowUp = false;
      isNarrowFollowUp = false;
      searchQuery = userQuery;
    } else {
      const ordinalIdx = resolveOrdinalProductIndex(userQuery);
      const listOrder = productMemory?.assistantProductOrder || [];
      if (ordinalIdx >= 0 && listOrder[ordinalIdx]) {
        topicHint = listOrder[ordinalIdx];
        isFollowUp = true;
        isNarrowFollowUp = true;
        searchQuery = buildPartSearchQuery(userQuery, topicHint);
      }
    }
    let requestedPart = isRochesterPriorAnswerRecallTurn(userQuery)
      ? ""
      : extractRequestedCatalogPart(userQuery);
    if (requestedPart && isSecondaryPartMention(userQuery, requestedPart)) {
      const subject = resolveCompanyTopicFromMessages(messages);
      if (subject && normalizePartKey(subject) !== normalizePartKey(requestedPart)) {
        requestedPart = "";
        topicHint = sanitizeDisplayMpn(subject) || subject;
      }
    }
    let activePart = requestedPart || topicHint;
    if (!activePart && isManufacturerBrandConfirmFollowUp(userQuery)) {
      activePart =
        resolveActivePartForFollowUp(messages, userQuery) ||
        resolvePartFromLastAssistant(messages, userQuery) ||
        resolveCompanyTopicFromMessages(pickMessageScopeForSearch(messages, userQuery));
      if (activePart) topicHint = activePart;
    }
    if (!newTopicTurn) {
      const authoritative = resolveAuthoritativeListedMpnFromThread(messages, userQuery);
      const topicPart = resolveActiveTopicPart(messages, userQuery);
      const commerceContextFollowUp =
        isProcurementQuantityFollowUp(userQuery) ||
        isStockOrPriceFollowUp(userQuery) ||
        isCommercePricingTableFollowUp(userQuery) ||
        isCommerceConfirmationFollowUp(userQuery) ||
        isQuantityComparisonRequest(userQuery);
      if (commerceContextFollowUp && topicPart && !requestedPart) {
        activePart = topicPart;
        topicHint = sanitizeDisplayMpn(topicPart) || topicPart;
      } else if (authoritative && !requestedPart) {
        activePart = authoritative;
        topicHint = authoritative;
      } else if (!activePart) {
        activePart = resolveActivePartForFollowUp(messages, userQuery) || topicHint;
      } else if (topicPart && !requestedPart && commerceContextFollowUp) {
        activePart = topicPart;
        topicHint = sanitizeDisplayMpn(topicPart) || topicPart;
      }
    }
    if (
      !requestedPart &&
      !newTopicTurn &&
      !isOrdinalProductReferenceQuery(userQuery) &&
      !isProcurementQuantityFollowUp(userQuery) &&
      !isStockOrPriceFollowUp(userQuery) &&
      !isCommercePricingTableFollowUp(userQuery) &&
      (isRochesterCatalogDiscoveryTurn(userQuery) || isStandaloneTopicAnchor(userQuery, messages))
    ) {
      activePart = "";
      topicHint = "";
    }
    if (isPriorProductListFollowUp(userQuery)) {
      if (isDatasheetForPriorListCheapestFollowUp(userQuery)) {
        const cheapest = resolveCheapestPartFromMemory(productMemory);
        if (cheapest) {
          activePart = cheapest;
          topicHint = cheapest;
          searchQuery = buildPartSearchQuery(userQuery, cheapest);
        }
      } else {
        activePart = "";
        topicHint = "";
      }
    }
    if (activePart) {
      topicHint = sanitizeDisplayMpn(activePart) || activePart;
      searchQuery =
        requestedPart && /\b(spec|specification|details)\b/i.test(userQuery)
          ? requestedPart
          : buildPartSearchQuery(userQuery, topicHint);
      isFollowUp = Boolean(requestedPart) ? false : true;
      if (pendingQtyForNamedMpn) {
        isFollowUp = true;
        isNarrowFollowUp = false;
      }
      if (requestedPart && isRochesterSpecLookupQuery(userQuery)) {
        skipSiteSearch = false;
        memoryFirstAnswer = null;
        requiresFreshSearch = true;
      }
      if (
        pendingQtyForNamedMpn ||
        (!requestedPart &&
          (isStockOrPriceFollowUp(userQuery) ||
            isProcurementQuantityFollowUp(userQuery) ||
            rochesterQueryRequestsCommerce(userQuery)))
      ) {
        // STRICT COMMERCE MODE needs multi-paragraph prose — not narrow 520-char condense.
        isNarrowFollowUp = false;
        isFollowUp = true;
      }
    }
    if (newTopicTurn) {
      memoryFirstAnswer = null;
    }
    if (
      isPartIdentityConfirmationFollowUp(userQuery, messages)
    ) {
      isFollowUp = true;
      isNarrowFollowUp = true;
      memoryFirstAnswer = null;
    }
    if (
      isCommerceConfirmationFollowUp(userQuery) ||
      isStockPriceTableRequest(userQuery) ||
      isCompletePricingBreakRequest(userQuery) ||
      isQuantityComparisonRequest(userQuery)
    ) {
      requiresFreshSearch = true;
      skipSiteSearch = false;
      memoryFirstAnswer = null;
      isNarrowFollowUp = false;
      isFollowUp = true;
    }
    requiresFreshSearch = requiresFreshSearch || requiresFreshCatalogSearch(userQuery);
    rochesterUseOrchestrator = shouldDelegateToRochesterOrchestrator({
      userQuery,
      messages,
      topicHint,
      rochesterDatasheetRagMode,
      clientConfig,
    });
    if (rochesterUseOrchestrator) {
      requiresFreshSearch = true;
      skipSiteSearch = false;
      memoryFirstAnswer = null;
    }
    if (!newTopicTurn && !rochesterUseOrchestrator) {
      memoryFirstAnswer = tryMemoryDeterministicAnswer(
        userQuery,
        topicHint,
        productMemory,
        messages
      );
    }
    // A canned memory reply only knows catalogue attributes (package, memory size, …).
    // It must not answer an engineering question that only mentions one of them:
    // "how many can share one I2C bus and what total memory…" got "Memory: 4 Kbit.",
    // and "cascade two of them" got a two-column comparison against a package code.
    if (
      memoryFirstAnswer &&
      !isProcurementQuantityFollowUp(userQuery) &&
      !isStockOrPriceFollowUp(userQuery) &&
      !rochesterQueryRequestsCommerce(userQuery) &&
      memoryAnswerCannotCoverQuestion(userQuery)
    ) {
      memoryFirstAnswer = null;
    }
    const noSearchRequested = /\bwithout\s+(performing\s+)?(another\s+)?search\b/i.test(userQuery);
    const memoryClarifyOnly =
      memoryFirstAnswer && isMemoryClarifyOnlyAnswer(memoryFirstAnswer);
    if (
      memoryFirstAnswer &&
      (!requiresFreshSearch || noSearchRequested) &&
      !memoryClarifyOnly &&
      !isCompareClosestMatchesQuery(userQuery)
    ) {
      skipSiteSearch = true;
      isFollowUp = true;
      const wideMemoryAnswer = /^## Comparison/m.test(memoryFirstAnswer);
      const commerceMemoryAnswer =
        isProcurementQuantityFollowUp(userQuery) ||
        isStockOrPriceFollowUp(userQuery) ||
        Boolean(pendingQtyForNamedMpn);
      isNarrowFollowUp = !wideMemoryAnswer && !commerceMemoryAnswer;
    }
    // "Assuming it's the BC846 family…" inside a BC846-QR thread named the family, not a new
    // part: every later turn was answered from another BC846 datasheet. Keep the full MPN the
    // user introduced when the resolved part is only its prefix.
    if (topicHint) {
      const key = normalizePartKey(topicHint);
      const fuller = key.length >= 4 && collectUserIntroducedParts(messages).find((p) => {
        const k = normalizePartKey(p);
        return k.length > key.length && k.startsWith(key);
      });
      if (fuller) {
        searchQuery = String(searchQuery || "").split(topicHint).join(fuller);
        topicHint = fuller;
      }
    }
    if (isRochesterPipelineDebug()) {
      logRochesterPipeline("FOLLOWUP_RESOLVED", {
        userQuery,
        resolvedMpn: topicHint || null,
        searchQuery: skipSiteSearch ? null : searchQuery,
        memoryHit: Boolean(memoryFirstAnswer),
        memoryFirstAnswerPreview: memoryFirstAnswer
          ? String(memoryFirstAnswer).slice(0, 200)
          : null,
        skipSiteSearch,
        requiresFreshSearch,
        isFollowUp,
        isNarrowFollowUp,
        procurementQtyFollowUp: isProcurementQuantityFollowUp(userQuery),
        stockPriceFollowUp: isStockOrPriceFollowUp(userQuery),
        engineeringSpecTurn: isEngineeringSpecNumericTurn(userQuery),
        commerceQuery: rochesterQueryRequestsCommerce(userQuery),
      });
    } else {
      console.info(
        "[Rochester follow-up] " +
          JSON.stringify({
            resolvedMpn: topicHint || null,
            memoryHit: Boolean(memoryFirstAnswer),
            skipSiteSearch,
            requiresFreshSearch,
            searchQuery: skipSiteSearch ? null : searchQuery,
          })
      );
    }
    }
    if (rochesterConversationalAnswer && isRochesterPipelineDebug()) {
      logRochesterPipeline("CONVERSATIONAL_TURN", {
        userQuery,
        preview: rochesterConversationalAnswer.slice(0, 200),
      });
    }
  }

  let rochesterActiveConstraints = null;
  let rochesterQueryIntent = null;
  if (isRochesterClient) {
    rochesterActiveConstraints = mergeConversationConstraints(messages, userQuery);
    rochesterQueryIntent = classifyRochesterQueryIntent(userQuery, messages);
    if (
      !skipSiteSearch &&
      rochesterActiveConstraints &&
      (isRefiningPriorProductSearch(userQuery) ||
        rochesterQueryIntent.kind === "technical_selection")
    ) {
      searchQuery = augmentSearchQueryWithConstraints(searchQuery, rochesterActiveConstraints);
    }
  }

  // Rochester-site search (rocelec.com domains) for policy / delivery /
  // sourcing turns and the RAG web fallback. Pro uses the Perplexity Search
  // API; Standard is Serper + LLM only, so it never calls Perplexity.
  const standardTierSearch = searchMode === "standard" && !/perplexity/i.test(String(searchUrl || ""));
  const webSearchFn = standardTierSearch ? serperSearchAsSiteSearch : fetchPerplexitySearchResults;
  const envPerplexityKey = String(
    (readEnvVar && readEnvVar("PERPLEXITY_API_KEY")) || process.env.PERPLEXITY_API_KEY || ""
  ).trim();
  const tierKeyIsPerplexity =
    isUsablePerplexitySearchApiKey(perplexityApiKey) && /perplexity/i.test(String(searchUrl || ""));
  const rochesterSiteSearchKey = standardTierSearch
    ? isUsablePerplexitySearchApiKey(perplexityApiKey)
      ? perplexityApiKey
      : "" // no SERPER_API_KEY: skip the site search instead of a 403 call
    : tierKeyIsPerplexity
      ? perplexityApiKey
      : envPerplexityKey;
  const rochesterSiteSearchUrl = standardTierSearch
    ? searchUrl
    : tierKeyIsPerplexity
      ? searchUrl
      : "https://api.perplexity.ai/search";

  // Rochester-site rows fetched this turn (kept for the Sources block even if
  // later evidence selection replaces searchResults).
  let rochesterSiteRowsForSources = [];

  // LLM intent for this turn (cached for every routing call in this request).
  // Keyword routing is only the fallback when this returns null.
  let rochesterLlmIntent = null;
  if (isRochesterClient && !rochesterConversationalAnswer) {
    const { classifyRochesterTurnWithLlm } = await import("../intent/rochesterIntentClassifier.js");
    const t0 = Date.now();
    rochesterLlmIntent = await classifyRochesterTurnWithLlm({
      userQuery,
      messages,
      callChat: (payload) =>
        // The resolution JSON runs to ~760 tokens: 4 s timed out on cross references (intent null → no part finder).
        callSynthesisJsonOnce({ synthesisUrl, synthesisApiKey, synthesisModel, payload, timeoutMs: Number(process.env.ROCHESTER_INTENT_TIMEOUT_MS || 10_000) }),
    });
    console.info(
      "[Rochester intent] " +
        JSON.stringify({ query: String(userQuery).slice(0, 120), intent: rochesterLlmIntent, ms: Date.now() - t0 })
    );
    const llmPart = rochesterLlmIntent?.part || "";
    // A part only anchors part-specific turns; a requirement search must not
    // be pinned to whichever part an earlier answer happened to name.
    if (
      llmPart &&
      !topicHint &&
      isPartLikeToken(llmPart) &&
      (rochesterLlmIntent.intent === "commerce" || rochesterLlmIntent.intent === "part_technical")
    ) {
      topicHint = llmPart;
    }
  }

  const rochesterRetrieval = isRochesterClient
    ? interpretRochesterRetrievalStrategy(userQuery, messages, {
        catalogListContinuation,
        skipSiteSearch,
        topicHint,
        requiresFreshCatalogSearch: requiresFreshSearch,
      })
    : null;
  const rochesterQueryRoute =
    isRochesterClient ? rochesterRetrieval?.queryRoute || interpretRochesterQueryRoute(userQuery, messages, { topicHint, skipSiteSearch }) : null;
  const rochesterEvidenceNeed =
    isRochesterClient
      ? rochesterQueryRoute?.evidenceNeed ||
        classifyRochesterEvidenceNeed(userQuery, topicHint, messages)
      : null;
  const commerceSupplement =
    isRochesterClient && Boolean(rochesterRetrieval?.commerceSupplement) && !skipSiteSearch;
  const catalogDiscoveryTurn = commerceSupplement;
  if (isRochesterClient) {
    if (isRochesterPipelineDebug()) {
      logRochesterPipeline("RETRIEVAL_PLAN", {
        userQuery,
        topicHint: topicHint || null,
        searchQuery,
        skipSiteSearch,
        strategy: rochesterRetrieval?.strategy,
        reason: rochesterRetrieval?.reason,
        commerceSupplement,
        queryRoute: rochesterQueryRoute,
        evidenceNeed: rochesterEvidenceNeed,
        preferredSource: rochesterEvidenceNeed
          ? resolvePreferredRetrievalSource(rochesterEvidenceNeed)
          : null,
        datasheetRagMode: rochesterDatasheetRagMode,
        perplexitySearchUrl: searchUrl,
        maxSearchResults,
      });
    } else {
      console.info(
        "[Rochester retrieval] " +
          JSON.stringify({
            strategy: rochesterRetrieval?.strategy,
            reason: rochesterRetrieval?.reason,
            commerceCrawlerOnly: true,
            commerceSupplement,
          })
      );
    }
  }

  /* Tavily product discovery is retired. Rochester product, price, and stock
     evidence now comes exclusively from the Rochester commerce crawler. */
  /*
  const tavilyApiKey = isRochesterClient
    ? String(resolveTavilyApiKey(readEnvVar || (() => ""), initialEnv || {}) || "").trim()
    : "";
  const tavilySearchUrl =
    (readEnvVar && readEnvVar("TAVILY_SEARCH_URL")) ||
    initialEnv?.TAVILY_SEARCH_URL ||
    DEFAULT_TAVILY_SEARCH_URL;

  if (
    isRochesterClient &&
    !tavilyApiKey &&
    !rochesterDatasheetRagMode &&
    !String(perplexityApiKey || "").trim()
  ) {
    stopHeartbeat();
    res.write(
      `data: ${JSON.stringify({
        error:
          "Rochester requires PERPLEXITY_API_KEY (Search API) and/or TAVILY_API_KEY in .env for site search. Groq synthesis is unchanged.",
      })}\n\n`
    );
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  const rochesterTavilyFetch = async (opts) => {
    const queries = buildParametricSearchQueries(opts.query || userQuery);
    const seen = new Set();
    const merged = [];
    const batches = await Promise.all(
      queries.map((query) =>
        discoverCandidates({
          query,
          apiKey: tavilyApiKey,
          searchUrl: tavilySearchUrl,
          maxResults: opts.maxResults,
        }).then((urls) => urls.map((url) => ({
          title: "Rochester product candidate",
          url,
          // Do not propagate Tavily page text into product synthesis.
          snippet: "",
          sourceType: "discovery",
        }))).catch((err) => {
          console.warn("[Rochester search] Tavily query failed:", query, err.message);
          return [];
        })
      )
    );
    for (const hits of batches) {
      for (const hit of hits) {
        const key = String(hit.url || hit.link || "").toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(hit);
      }
    }
    const filtered = applySearchResultHardFilters(merged, userQuery);
    console.info(
      "[Rochester search] " +
        JSON.stringify({
          provider: "tavily",
          queries,
          raw: merged.length,
          kept: filtered.length,
        })
    );
    return filtered;
  };
  */

  let siteSearchFetch = fetchSearchResults;
  // Rochester Standard = Serper (rocelec.com) + LLM: keep the tier's web search.
  const rochesterStandardWeb = isRochesterClient && searchMode === "standard";
  if (isRochesterClient && !rochesterStandardWeb) {
    // Rochester Pro: product facts come from the datasheet RAG / commerce crawler.
    // Policy turns use Perplexity explicitly below; no Tavily request is permitted.
    siteSearchFetch = async () => [];
  }

  const rochesterState =
    clientConfig.clientId === "rochester-electronics"
      ? buildRochesterConversationState(messages, userQuery)
      : null;
  const rochesterThreadFollowUp = Boolean(isFollowUp || isNarrowFollowUp);
  if (
    rochesterState?.searchAugment &&
    rochesterThreadFollowUp &&
    !isStandaloneTopicAnchor(userQuery, messages)
  ) {
    searchQuery = `${searchQuery} ${rochesterState.searchAugment}`.replace(/\s+/g, " ").trim();
  }
  const narrowFollowUp = isNarrowFollowUp;
  if (!userQuery) {
    stopHeartbeat();
    res.write(`data: ${JSON.stringify({ error: "Missing user query" })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  const runSearch = (query) => {
    const exec = () =>
      siteSearchFetch({
        query,
        apiKey: perplexityApiKey,
        searchUrl,
        domains: clientConfig.domains,
        maxResults: maxSearchResults,
      });
    if (bypassSearchCache) return exec();
    return searchResultsCache.resolve(
      `${clientConfig.clientId}|${searchMode}|${maxSearchResults}|${String(query).toLowerCase()}`,
      exec
    );
  };

  const documentSearch = keywordSearch || {
    fetchSearchResults: siteSearchFetch,
    apiKey: perplexityApiKey,
    searchUrl,
  };

  const catalogLookup =
    usesRochesterCatalog(clientConfig) && skipSiteSearch
      ? (async () => {
          const primary = await fetchRochesterCatalogEvidence({
            query: searchQuery || userQuery,
            clientConfig,
          }).catch(() => []);
          if (primary.length || !topicHint) return primary;
          return fetchRochesterCatalogEvidence({ query: topicHint, clientConfig }).catch(() => []);
        })()
      : Promise.resolve([]);

  // Widen Google search is a fallback only. The catalogue already has the PDF
  // URL, and a 20s empty site:rocelec.widen.net lookup is what made answers slow.
  const datasheetLookup = catalogLookup.then((rows) => {
    const hasUsablePdf = rows.some((item) => datasheetUrlFromResult(item));
    if (hasUsablePdf) return [];
    const docQuery =
      topicHint ||
      extractPartCandidates(searchQuery || userQuery, { max: 1 })[0] ||
      searchQuery;
    return withDeadline(
      findDocumentDatasheets({
        query: docQuery,
        documentDomains: clientConfig.documentDomains || [],
        fetchSearchResults: documentSearch.fetchSearchResults,
        searchApiKey: documentSearch.apiKey,
        searchUrl: documentSearch.searchUrl,
      }).catch(() => []),
      2_500,
      []
    );
  });

  let searchResults;
  let parametricContext = null;
  // Part finder (query resolution → part-profile index → live catalogue rows).
  let partFinderContext = null;
  let partFinderTurn = false;
  let catalogResults = [];
  let ragNumericClock = null;
  let ragTheoryOnlyTurn = false;
  let ragMixedTurn = false;
  let ragPolicyTurn = false;
  let ragPerplexityFallbackTurn = false;
  let rochesterProductListCount = null;
  let lastRagRoute = "";
  let lastScopeValidation = null;
  let parametricExactMatches = null;
  // Evidence coverage of the asked terms in the final datasheet hits (fix F).
  let ragEvidenceCoverage = null;
  const requestedComparison = isRochesterClient
    ? resolveComparisonPairFromThread(messages, userQuery)
    : { pair: [], needsClarification: false };
  if (!rochesterConversationalAnswer) {
  try {
    if (rochesterDatasheetRagMode) {
      const { searchDatasheetRag, searchDatasheetRagForProductList, ragHitsToSearchResults } =
        await import("../rag/rochesterDatasheetRag.js");
      const listPlan = productListCountFromQuery(userQuery);
      if (listPlan?.count) rochesterProductListCount = listPlan.count;
      const topK = ragTopK();
      const parametricTurn = rochesterQueryRoute?.llmIntent
        ? rochesterQueryRoute.route === ROCHESTER_QUERY_ROUTE.PARAMETRIC_RAG
        : rochesterQueryRoute?.route === ROCHESTER_QUERY_ROUTE.PARAMETRIC_RAG ||
          isRochesterParametricEngineeringQuery(userQuery) ||
          isRochesterParametricEngineeringQuery(
            buildMergedParametricUserQuery(messages, userQuery)
          );
      const informationalTurn =
        rochesterQueryRoute?.route === ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED;
      const commercePrimaryTurn =
        rochesterQueryRoute?.route === ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE &&
        (Boolean(rochesterQueryRoute?.llmIntent) ||
          rochesterUseOrchestrator ||
          isCompletePricingBreakRequest(userQuery) ||
          isCommercePricingTableFollowUp(userQuery) ||
          isStockPriceTableRequest(userQuery) ||
          isQuantityComparisonRequest(userQuery));

      const { partFinderApplies, runRochesterPartFinder, isShownPartsFollowUp, runShownPartsFollowUp } = await import(
        "../rag/rochesterPartFinder.js"
      );
      // "Which of these are TVS diodes?" / "Compare the top three": about the listed parts.
      const shownFollowUp =
        !["policy", "other"].includes(String(rochesterLlmIntent?.intent || "")) && isShownPartsFollowUp(userQuery, messages)
          ? await runShownPartsFollowUp({ userQuery, messages, clientConfig }).catch((err) => {
              console.warn("[Rochester shown-parts follow-up] failed:", err?.message || err);
              return null;
            })
          : null;
      const partFinderOut =
        shownFollowUp ||
        (partFinderApplies(rochesterLlmIntent)
          ? await runRochesterPartFinder({ intent: rochesterLlmIntent, userQuery, clientConfig, messages }).catch((err) => {
              console.warn("[Rochester part finder] failed:", err?.message || err);
              return null;
            })
          : null);
      if (partFinderOut) {
        partFinderTurn = true;
        searchResults = partFinderOut.rows;
        catalogResults = partFinderOut.rows.filter((r) => r.sourceType === "catalog");
        partFinderContext = {
          addendum: partFinderOut.addendum,
          mode: partFinderOut.mode,
          requirements: partFinderOut.requirements,
          table: partFinderOut.table,
        };
        if (isRochesterPipelineDebug()) {
          logRochesterPipeline("PART_FINDER", {
            userQuery,
            mode: partFinderOut.mode,
            requirements: partFinderOut.requirements,
            original: partFinderOut.original?.profile?.mpn || null,
            candidates: partFinderOut.candidates.map((c) => `${c.live.mpn} (${c.live.stock ?? "?"})`),
          });
        }
      } else if (commercePrimaryTurn) {
        const part =
          topicHint ||
          extractRequestedCatalogPart(userQuery) ||
          extractPartCandidates(userQuery, { max: 1 })[0] ||
          "";
        const catalog = part
          ? await fetchRochesterCatalogEvidence({
              query: part,
              clientConfig,
              bypassCache:
                requiresFreshSearch ||
                isCompletePricingBreakRequest(userQuery) ||
                isCommerceConfirmationFollowUp(userQuery),
            }).catch(() => [])
          : [];
        catalogResults = dedupeCatalogSearchResults(catalog, 24);
        searchResults = catalogResults;
        // Delivery / lead time / order-process questions: the catalogue has the
        // stock number, but the answer itself lives on Rochester's own site.
        if (rochesterQueryRoute?.llmIntent?.needsSiteInfo) {
          const siteRows = await fetchRochesterInformationalEvidence({
            userQuery,
            messages,
            topicHint,
            queryRoute: { ...rochesterQueryRoute, kind: "service_policy" },
            perplexityApiKey: rochesterSiteSearchKey,
            searchFn: webSearchFn,
            searchUrl: rochesterSiteSearchUrl,
            clientConfig,
            maxSearchResults,
          }).catch(() => []);
          rochesterSiteRowsForSources = siteRows.map(markRochesterSiteEvidence);
          searchResults = [...catalogResults, ...rochesterSiteRowsForSources];
          console.info(
            "[Rochester retrieval] " +
              JSON.stringify({ strategy: "commerce+site_search", siteQuery: rochesterQueryRoute.llmIntent.siteQuery, siteHits: siteRows.length })
          );
        }
        if (isRochesterPipelineDebug()) {
          logRochesterPipeline("COMMERCE_PRIMARY_TURN", {
            userQuery,
            part: part || null,
            catalogRows: catalogResults.length,
            orchestrator: rochesterUseOrchestrator,
          });
        }
      } else if (informationalTurn) {
        searchResults = (
          await fetchRochesterInformationalEvidence({
            userQuery,
            messages,
            topicHint,
            queryRoute: rochesterQueryRoute,
            perplexityApiKey: rochesterSiteSearchKey,
            searchFn: webSearchFn,
            searchUrl: rochesterSiteSearchUrl,
            clientConfig,
            maxSearchResults,
          })
        ).map(markRochesterSiteEvidence);
        rochesterSiteRowsForSources = searchResults;
        // Item-specific policy question about the active part ("Do you manufacture this
        // device or sell remaining original stock?", "documentation for this item"): the
        // policy pages alone made the writer guess the origin ("Rochester does not
        // manufacture this device" for the Rochester-built MC68040FE40A-ROC). Add the
        // part's catalogue record as a PRODUCT ORIGIN row.
        const originPart = extractPartCandidates(userQuery, { max: 1 })[0] || topicHint || "";
        if (originPart && ROCHESTER_ITEM_ORIGIN_QUESTION_RE.test(userQuery)) {
          const originRows = await fetchRochesterCatalogEvidence({ query: originPart, clientConfig }).catch(() => []);
          const originRow = buildRochesterProductOriginRow(originRows[0], originPart);
          if (originRow) {
            searchResults = [originRow, ...searchResults];
            console.info("[Rochester retrieval] " + JSON.stringify({ strategy: "product_origin", part: originPart, origin: originRow.productOrigin }));
          }
        }
        ragPolicyTurn = rochesterQueryRoute?.kind === "service_policy";
        ragTheoryOnlyTurn = rochesterQueryRoute?.kind === "general_theory";
        if (isRochesterPipelineDebug()) {
          logRochesterPipeline("PERPLEXITY_SEARCH", {
            mode: "informational_rag",
            userQuery,
            topicHint: topicHint || null,
            kind: rochesterQueryRoute?.kind,
            searchUrl,
            hits: searchResults.length,
            rows: summarizeEvidenceRows(searchResults, 10),
          });
        } else {
          console.info(
            "[Rochester retrieval] " +
              JSON.stringify({
                strategy: "perplexity_informational",
                kind: rochesterQueryRoute?.kind,
                reason: rochesterQueryRoute?.reason,
                hits: searchResults.length,
              })
          );
        }
      } else if (parametricTurn) {
        const { searchParametricDatasheetRag } = await import("../rag/rochesterParametricRag.js");
        const { buildParametricTurnAddendum } = await import("../shared/parametricPresentation.js");
        const parametricOut = await searchParametricDatasheetRag(userQuery, clientConfig, {
          messages,
          ...(rochesterRagRequestOpts || {}),
        });
        searchResults = parametricOut.searchResults;
        parametricContext = {
          requirements: parametricOut.requirements,
          validationSummary: parametricOut.validationSummary,
          addendum: buildParametricTurnAddendum(parametricOut.searchResults, parametricOut.requirements, {
            userQuery,
            // Follow-up = the thread already has an assistant answer and this
            // message only refines / asks about the ongoing parametric search.
            isFollowUp:
              messages.some((m) => m?.role === "assistant") &&
              !isRochesterParametricEngineeringQuery(userQuery),
          }),
        };
        parametricExactMatches = parametricOut.validationSummary?.exactMatches ?? null;
        console.info(
          "[Rochester retrieval] " +
            JSON.stringify({
              strategy: "datasheet_rag",
              mode: "parametric_requirements",
              requirements: parametricOut.requirements,
              exactMatches: parametricOut.validationSummary.exactMatches,
              hits: searchResults.length,
            })
        );
      } else if (listPlan?.count) {
        searchResults = await searchDatasheetRagForProductList(
          userQuery,
          listPlan.count,
          clientConfig,
          rochesterRagRequestOpts || {}
        );
        console.info(
          "[Rochester retrieval] " +
            JSON.stringify({
              strategy: "datasheet_rag",
              mode: "product_list_plus_specs",
              count: listPlan.count,
              hits: searchResults.length,
            })
        );
      } else {
        const ragThread = sliceMessagesForActiveTopicWindow(messages);
        const ragConversationState = buildRochesterConversationState(ragThread, userQuery);
        const ragCallOpts = {
          messages: ragThread,
          conversationState: ragConversationState,
          // The raw question: the RAG query is a keyword bag, but aspect retrieval
          // needs the user's own separators ("…, and …?").
          userQuestion: userQuery,
          // The whole thread: the supply a follow-up's tables must match is often only in an
          // earlier turn ("on a single 5 V supply"), which the topic window can drop.
          threadMessages: messages,
          ...(rochesterRagRequestOpts || {}),
        };
        const namedPart =
          extractRequestedCatalogPart(userQuery) ||
          extractPartCandidates(userQuery, { max: 1 })[0] ||
          topicHint ||
          "";
        const ragQuery =
          requestedComparison.pair.length >= 2
            ? `${requestedComparison.pair[0]} ${requestedComparison.pair[1]} compare technical specifications package electrical characteristics datasheet ${userQuery}`
            : namedPart && isEngineeringSpecNumericTurn(userQuery)
            ? `${buildPartScopedRagQuery(namedPart, userQuery, { partHints: [topicHint] })} recommended operating conditions absolute maximum ratings`
            : namedPart
              ? // Retrieve the sections that answer THIS question (timers, pinout, RDS(on)…);
                // bare-part / "tell me more" turns fall back to the general part profile.
                buildPartScopedRagQuery(namedPart, userQuery, { partHints: [topicHint] })
              : searchQuery || userQuery;
        const ragOut = await searchDatasheetRag(ragQuery, topK, {
          ...ragCallOpts,
          // Comparisons must retrieve both MPNs independently. Pinning the
          // query to its first MPN drops evidence for the other product.
          requestedPart:
            requestedComparison.pair.length >= 2
              ? undefined
              : namedPart || topicHint || undefined,
        });
        ragNumericClock = ragOut.numericClock ?? null;
        ragEvidenceCoverage = ragOut.evidenceCoverage || null;
        lastRagRoute = ragOut.route || "";
        lastScopeValidation = ragOut.scopeValidation || null;
        if (isRochesterPipelineDebug()) {
          logRochesterPipeline("DATASHEET_RAG", {
            userQuery,
            ragQuery,
            namedPart: namedPart || topicHint || null,
            route: ragOut.route,
            requestedPart: ragOut.requestedPart,
            chunkHits: ragOut.results?.length ?? 0,
            scopeValidation: ragOut.scopeValidation || null,
            comparisonPair: requestedComparison.pair?.length ? requestedComparison.pair : undefined,
            chunkPreviews: (ragOut.results || []).slice(0, 5).map((h, i) => ({
              rank: i + 1,
              product: h.product || h.metadata?.productName,
              section: h.section,
              text: String(h.text || "").replace(/\s+/g, " ").trim().slice(0, 120),
            })),
          });
        }
        if (ragOut.route === "theory" && !namedPart) {
          searchResults = [];
          ragTheoryOnlyTurn = true;
          console.info("[Rochester retrieval] theory-only query — Groq without datasheet RAG evidence");
        } else if (ragOut.route === "theory" && namedPart) {
          const forced = await searchDatasheetRag(ragQuery, topK, {
            ...ragCallOpts,
            forceRag: true,
            requestedPart: namedPart || topicHint,
          });
          ragNumericClock = forced.numericClock ?? ragNumericClock;
          ragEvidenceCoverage = forced.evidenceCoverage || ragEvidenceCoverage;
          searchResults = ragHitsToSearchResults(forced.results);
          console.info(
            "[Rochester retrieval] " +
              JSON.stringify({
                strategy: "datasheet_rag",
                mode: "part_scoped_rag",
                hits: searchResults.length,
                requestedPart: namedPart,
              })
          );
        } else if (ragOut.route === "mixed") {
          ragMixedTurn = true;
          const mixedQuery = ragOut.requestedPart
            ? buildPartScopedRagQuery(ragOut.requestedPart, userQuery, { partHints: [topicHint] })
            : `${userQuery} Rochester parts datasheet`;
          const mixedOut = await searchDatasheetRag(mixedQuery, topK, {
            ...ragCallOpts,
            forceRag: true,
            requestedPart: ragOut.requestedPart || topicHint || undefined,
          });
          ragNumericClock = mixedOut.numericClock ?? ragNumericClock;
          ragEvidenceCoverage = mixedOut.evidenceCoverage || ragEvidenceCoverage;
          searchResults = ragHitsToSearchResults(mixedOut.results);
          console.info(
            "[Rochester retrieval] " +
              JSON.stringify({
                strategy: "datasheet_rag",
                mode: "mixed_theory_plus_rag",
                hits: searchResults.length,
                scopeValidation: mixedOut.scopeValidation,
              })
          );
        } else {
          searchResults = ragHitsToSearchResults(ragOut.results);
          console.info(
            "[Rochester retrieval] " +
              JSON.stringify({
                strategy: "datasheet_rag",
                hits: searchResults.length,
                topK,
                requestedPart: ragOut.requestedPart,
                scopeValidation: ragOut.scopeValidation,
              })
          );
        }
        if (!ragTheoryOnlyTurn && namedPart && usesRochesterCatalog(clientConfig)) {
          const catalogParts = requestedComparison.pair.length >= 2
            ? requestedComparison.pair
            : [namedPart];
          const catalog = (
            await Promise.all(
              catalogParts.map((part) =>
                fetchRochesterCatalogEvidence({ query: part, clientConfig }).catch(() => [])
              )
            )
          ).flat();
          if (catalog.length) {
            // dedupeCatalogSearchResults keeps ONLY catalogue rows. Passing the
            // merged list here silently discarded every retrieved datasheet
            // chunk whenever the part had a catalogue record, so the model
            // answered specs from catalogue fields (or invented them).
            const datasheetRows = (searchResults || []).filter(
              (r) => r?.sourceType !== "catalog" && !r?.officialCatalogRecord
            );
            searchResults = [...dedupeCatalogSearchResults([...catalog, ...searchResults]), ...datasheetRows];
            catalogResults = dedupeCatalogSearchResults(catalog, 24);
          }
        }
      }
      if (!catalogResults.length) {
        catalogResults = rochesterCatalogRowsFromResults(searchResults);
      }

      if (
        !informationalTurn &&
        !partFinderTurn &&
        rochesterQueryRoute?.route !== ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE &&
        rochesterQueryRoute?.route !== ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED
      ) {
        const weakRag = isWeakRochesterDatasheetRagEvidence({
          searchResults,
          ragRoute: lastRagRoute,
          scopeValidation: lastScopeValidation,
          parametricExactMatches,
          userQuery,
          queryRoute: rochesterQueryRoute,
          ragTheoryOnlyTurn,
          topicHint,
          messages,
          evidenceNeed: rochesterEvidenceNeed,
        });
        const forceComparePerplexity =
          isCompareClosestMatchesQuery(userQuery) &&
          !(searchResults || []).some(
            (r) => r.ragPerplexityFallback || r.sourceType === "site_search"
          );
        if (weakRag || forceComparePerplexity) {
          const perplexitySearchQuery = buildRochesterRagPerplexityFallbackQuery(
            userQuery,
            messages,
            topicHint
          );
          if (isRochesterPipelineDebug()) {
            logRochesterPipeline("RAG_PERPLEXITY_FALLBACK_ATTEMPT", {
              userQuery,
              topicHint: topicHint || null,
              parametricExactMatches,
              hasSearchApiKey: isUsablePerplexitySearchApiKey(perplexityApiKey),
              ragResultRows: searchResults?.length ?? 0,
              weakRag,
              forceComparePerplexity,
              perplexitySearchQuery,
            });
          }
          const fallbackQueryRoute =
            rochesterEvidenceNeed?.need?.startsWith("external_") ||
            rochesterEvidenceNeed?.kind === "service_policy"
              ? {
                  ...(rochesterQueryRoute || {}),
                  kind: rochesterEvidenceNeed?.kind || "service_policy",
                  reason: rochesterEvidenceNeed?.reason || rochesterQueryRoute?.reason,
                }
              : rochesterQueryRoute;
          const fallbackHits = await fetchRochesterRagPerplexityFallback({
        searchFn: webSearchFn,
            userQuery,
            messages,
            topicHint,
            perplexityApiKey,
            searchUrl,
            clientConfig,
            maxSearchResults,
            queryRoute: fallbackQueryRoute,
          });
          if (fallbackHits.length) {
            searchResults = dedupeSearchResultsByUrl([...fallbackHits, ...(searchResults || [])]);
            ragPerplexityFallbackTurn = true;
            ragTheoryOnlyTurn = true;
            if (isRochesterPipelineDebug()) {
              logRochesterPipeline("RAG_PERPLEXITY_FALLBACK", {
                userQuery,
                topicHint: topicHint || null,
                fallbackHits: fallbackHits.length,
                rows: summarizeEvidenceRows(fallbackHits, 8),
              });
            } else {
              console.info(
                "[Rochester retrieval] " +
                  JSON.stringify({
                    strategy: "rag_perplexity_fallback",
                    fallbackHits: fallbackHits.length,
                    weakRag,
                  })
              );
            }
          } else if (isRochesterPipelineDebug()) {
            logRochesterPipeline("RAG_PERPLEXITY_FALLBACK_EMPTY", {
              userQuery,
              topicHint: topicHint || null,
              hasSearchApiKey: isUsablePerplexitySearchApiKey(perplexityApiKey),
              reason: isUsablePerplexitySearchApiKey(perplexityApiKey)
                ? "search_returned_no_hits"
                : "missing_perplexity_api_key",
            });
          }
        }
      }
    } else {
    const informationalTurn =
      rochesterQueryRoute?.route === ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED;

    const siteSearch = skipSiteSearch
      ? Promise.resolve([])
      : informationalTurn
        ? fetchRochesterInformationalEvidence({
            searchFn: webSearchFn,
            userQuery,
            messages,
            topicHint,
            queryRoute: rochesterQueryRoute,
            perplexityApiKey,
            searchUrl,
            clientConfig,
            maxSearchResults,
          }).catch(() => [])
        : isRochesterClient && !rochesterStandardWeb
          ? Promise.resolve([])
          : // Rochester Standard: the tier's web search (Serper).
            (async () => {
              let hits = await runSearch(searchQuery).catch((err) => {
                console.warn("[web search] failed:", err?.message || err);
                return [];
              });
              if (!hits?.length && topicHint && topicHint !== searchQuery) {
                hits = await runSearch(topicHint).catch(() => []);
              }
              return hits || [];
            })();

    if (usesRochesterCatalog(clientConfig)) {
      const perplexityDeadlineMs = 32_000;
      const commerceDeadlineMs = 45_000;
      const siteHits = await withDeadline(siteSearch, perplexityDeadlineMs, []);
      searchResults = siteHits;
      catalogResults = [];
      if (isRochesterPipelineDebug() && siteHits.length) {
        logRochesterPipeline("PERPLEXITY_SEARCH", {
          mode: "site_search_non_rag",
          userQuery,
          topicHint: topicHint || null,
          searchQuery,
          searchUrl,
          hits: siteHits.length,
          rows: summarizeEvidenceRows(siteHits, 10),
        });
      }

      if (commerceSupplement && !skipSiteSearch) {
        const commerceQuery =
          topicHint ||
          extractRequestedCatalogPart(userQuery) ||
          catalogListContinuation?.baseUserQuery ||
          searchQuery ||
          userQuery;
        pipelineCommerceQuery = commerceQuery;
        if (isRochesterPipelineDebug()) {
          logRochesterPipeline("COMMERCE_CRAWLER_QUERY", {
            commerceQuery,
            topicHint: topicHint || null,
            userQuery,
            searchQuery,
          });
        }
        const commerceHits = await withDeadline(
          fetchRochesterCommerceSearchResults({
            query: commerceQuery,
            maxResults: maxSearchResults,
            clientConfig,
            catalogContinuation: catalogListContinuation,
            bypassCache: bypassSearchCache,
          }),
          commerceDeadlineMs,
          []
        );
        catalogResults = commerceHits.filter(
          (row) => row.sourceType === "catalog" || row.officialCatalogRecord
        );
        if (isRochesterPipelineDebug()) {
          logRochesterPipeline("COMMERCE_CRAWLER_RESULTS", {
            commerceQuery: pipelineCommerceQuery,
            rawHits: commerceHits.length,
            catalogRows: catalogResults.length,
            rows: summarizeEvidenceRows(catalogResults, 12),
          });
        }

        // Targeted backfill: the commerce API's keyword search above can
        // miss parametric/theory-style queries (e.g. "3.3V regulator that
        // supplies >=500mA from 5V") across a 200k+ SKU catalogue. Tavily
        // is good at that kind of matching and already discovered specific
        // rocelec.com/part/<slug> candidates for this turn (searchResults).
        // Look each of those exact candidates up directly so stock/price/
        // spec still get backfilled even when the keyword search above came
        // back empty or missed the SKUs Tavily actually found.
        if (searchResults.length) {
          const covered = new Set(catalogResults.map((row) => String(row.url || "").toLowerCase()));
          const seenTokens = new Set();
          const tokens = [];
          for (const hit of searchResults) {
            const token = partTokenFromRochesterUrl(hit.url);
            const key = normalizePartKey(token);
            if (!token || key.length < 6 || seenTokens.has(key)) continue;
            seenTokens.add(key);
            tokens.push(token);
            if (tokens.length >= 6) break;
          }
          if (tokens.length) {
            const backfillBatches = await withDeadline(
              Promise.all(
                tokens.map((token) =>
                  lookupRochesterCatalog({ query: token, clientConfig }).catch(() => [])
                )
              ),
              commerceDeadlineMs,
              []
            );
            for (const rows of backfillBatches) {
              for (const row of rows) {
                const key = String(row.url || "").toLowerCase();
                if (key && covered.has(key)) continue;
                if (key) covered.add(key);
                catalogResults.push(row);
              }
            }
          }
        }
      }

      if (
        !searchResults.length &&
        !skipSiteSearch &&
        queryWantsParametricCatalogFallback(userQuery)
      ) {
        const commerceHits = await withDeadline(
          fetchRochesterCommerceSearchResults({
            query: userQuery,
            maxResults: maxSearchResults,
            clientConfig,
            catalogContinuation: catalogListContinuation,
            bypassCache: bypassSearchCache,
          }),
          commerceDeadlineMs,
          []
        );
        catalogResults = commerceHits.filter(
          (row) => row.sourceType === "catalog" || row.officialCatalogRecord
        );
        if (catalogResults.length) {
          searchResults = catalogResults;
          console.info(
            "[Rochester search] " +
              JSON.stringify({
                provider: "commerce_fallback",
                reason: "parametric_tavily_empty",
                hits: catalogResults.length,
              })
          );
        }
      }
      if (!searchResults.length && commerceSupplement && catalogResults.length) {
        searchResults = catalogResults;
      }
    } else {
      searchResults = await siteSearch;
    }
    }
  } catch (err) {
    // A vector store / network failure is weak retrieval evidence, not a user-facing
    // answer error. Let Perplexity supply evidence before the common Groq
    // synthesis step instead of ending the SSE stream here.
    const canRecoverWithPerplexity =
      isRochesterClient &&
      rochesterDatasheetRagMode &&
      rochesterQueryRoute?.route !== ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE &&
      rochesterQueryRoute?.route !== ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED;

    if (canRecoverWithPerplexity) {
      console.warn("[Rochester RAG] retrieval failed; attempting Perplexity fallback:", err.message);
      searchResults = [];
      catalogResults = [];
      lastRagRoute = "error";
      lastScopeValidation = { pass: false, reason: "rag_retrieval_error" };
      parametricExactMatches =
        rochesterQueryRoute?.route === ROCHESTER_QUERY_ROUTE.PARAMETRIC_RAG ? 0 : parametricExactMatches;
      ragTheoryOnlyTurn = true;
      // Keep this true even if Perplexity is also unavailable: the synthesis
      // prompt then explicitly avoids inventing an MPN or numeric specs.
      ragPerplexityFallbackTurn = true;

      const fallbackHits = await fetchRochesterRagPerplexityFallback({
        searchFn: webSearchFn,
        userQuery,
        messages,
        topicHint,
        perplexityApiKey,
        searchUrl,
        clientConfig,
        maxSearchResults,
        queryRoute: rochesterQueryRoute,
      });
      searchResults = fallbackHits;

      if (isRochesterPipelineDebug()) {
        logRochesterPipeline("RAG_ERROR_PERPLEXITY_FALLBACK", {
          userQuery,
          topicHint: topicHint || null,
          ragError: err.message || String(err),
          fallbackHits: fallbackHits.length,
        });
      }
    } else {
      stopHeartbeat();
      const networkErr = /fetch failed|ECONNRESET|UND_ERR/i.test(String(err?.message));
      res.write(`data: ${JSON.stringify({ error: networkErr ? "The datasheet search could not be reached (network error). Please try again." : err.message })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
  }
  } else {
    searchResults = [];
    catalogResults = [];
  }

  if (isRochesterClient && Array.isArray(searchResults) && searchResults.length) {
    const integrity = validateRetrievalPayload(searchResults);
    if (!integrity.ok) {
      console.info(
        "[Rochester source integrity] " + JSON.stringify(integrity.issues.slice(0, 8))
      );
    }
  }

  // Rochester-site policy / process pages never mention the part number, so
  // the part-scoping below would drop them; they are re-added afterwards.
  const preservedSiteRows = Array.isArray(searchResults)
    ? searchResults.filter((r) => r?.rochesterSiteEvidence)
    : [];

  // A requirement search (parametric turn) is not about the part an earlier
  // answer named: scoping its candidates to that part threw away every new
  // verified match (OPA333 / OPA350 filtered out for "5962-9453402MCA").
  if (topicHint && !catalogDiscoveryTurn && !parametricContext) {
    const comparisonParts = requestedComparison.pair || [];
    if (comparisonParts.length >= 2) {
      // topicHint is the first comparison MPN. Do not use the regular
      // active-topic filter here: it discarded the second part's RAG rows.
      const scoped = comparisonParts.flatMap((part) => {
        const match = filterResultsToPart(searchResults, part);
        return match.matched ? match.results : [];
      });
      if (scoped.length) {
        const seen = new Set();
        searchResults = scoped.filter((row) => {
          // Datasheet chunks carry no id or url and share a title per page ("5.3 Reset Function
          // (p.21)"): keying on the title dropped the table chunk holding the asked row.
          const key = String(row.chunkId || row.id || `${row.url || ""}|${row.title || ""}|${String(row.snippet || "").slice(0, 300)}`);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }
    } else {
    let onTopic = filterResultsToPart(searchResults, topicHint);
    if (
      !onTopic.matched &&
      keywordSearch &&
      !catalogResults.length &&
      clientConfig.clientId !== "rochester-electronics"
    ) {
      // Nothing in the result set mentions the part. A keyword provider finds
      // the exact catalogue entry that semantic search ranked away.
      const keywordHits = await keywordSearch
        .fetchSearchResults({
          query: searchQuery,
          apiKey: keywordSearch.apiKey,
          searchUrl: keywordSearch.searchUrl,
          domains: clientConfig.domains,
          maxResults: maxSearchResults,
        })
        .catch(() => []);
      const keywordOnTopic = filterResultsToPart(keywordHits, topicHint);
      if (keywordOnTopic.matched) onTopic = keywordOnTopic;
    }
    if (onTopic.matched) {
      // Datasheet RAG rows were retrieved with the part's MPN filter, but their
      // text names the family ("LD1117#33"), not the orderable MPN: the part filter
      // kept only the catalogue row and the writer answered specs from memory.
      const kept = new Set(onTopic.results);
      const ragRows = rochesterDatasheetRagMode
        ? searchResults.filter((r) => r?.sourceType === "datasheet" && !kept.has(r))
        : [];
      searchResults = [...onTopic.results, ...ragRows];
    } else if (catalogResults.length) {
      const isRochester = clientConfig.clientId === "rochester-electronics";
      const datasheetRows = searchResults.filter(
        (r) => r.sourceType === "datasheet" || r.officialTechnicalPdf
      );
      if (isRochester && datasheetRows.length) {
        // Catalogue rows deduped, datasheet rows kept (the dedupe drops non-catalogue rows).
        searchResults = [...dedupeCatalogSearchResults(catalogResults, 24), ...datasheetRows];
      } else {
        searchResults = [];
      }
    } else {
      searchResults = onTopic.results;
    }
    }
  }

  if (clientConfig.clientId === "rochester-electronics") {
    if (!rochesterDatasheetRagMode) {
      const catalogEvidence = rochesterEvidenceForGroq(catalogResults, searchResults, userQuery);
      // Standard: the Serper rocelec.com pages ARE the evidence (not catalog / datasheet rows).
      if (rochesterStandardWeb) {
        const have = new Set(catalogEvidence.map((r) => r?.url).filter(Boolean));
        const webRows = (searchResults || []).filter((r) => r?.url && !have.has(r.url));
        searchResults = [...catalogEvidence, ...webRows].slice(0, 12);
      } else {
        searchResults = catalogEvidence;
      }
    }
    catalogResults = dedupeCatalogSearchResults(catalogResults, 24);
  } else {
    searchResults = [...catalogResults, ...searchResults];
  }
  if (preservedSiteRows.length) {
    const have = new Set((searchResults || []).map((r) => r?.url).filter(Boolean));
    searchResults = [...(searchResults || []), ...preservedSiteRows.filter((r) => !have.has(r.url))];
  }

  if (!rochesterDatasheetRagMode) {
    const enriched = await enrichWithDatasheets({
      results: searchResults,
      domains: clientConfig.domains,
      documentDomains: clientConfig.documentDomains || [],
      documentDatasheets: await datasheetLookup,
      crawlLinkedPdfs: clientConfig.crawlLinkedPdfs !== false,
    });
    searchResults = enriched;
  }

  if (isRochesterPipelineDebug() && clientConfig.clientId === "rochester-electronics") {
    logRochesterPipeline("EVIDENCE_ARRAY", {
      userQuery,
      searchQuery,
      topicHint: topicHint || null,
      pipelineCommerceQuery: pipelineCommerceQuery || null,
      skipSiteSearch,
      perplexityOrSiteHits: summarizeEvidenceRows(
        searchResults.filter((r) => r.sourceType !== "catalog" && !r.officialCatalogRecord),
        8
      ),
      catalogHits: summarizeEvidenceRows(catalogResults, 12),
      mergedSearchResults: summarizeEvidenceRows(searchResults, 15),
      catalogCount: catalogResults.length,
      searchResultsCount: searchResults.length,
    });
  }

  const isRochester = clientConfig.clientId === "rochester-electronics";
  // Never hand the model or the user a datasheet URL the viewer cannot open:
  // probe each distinct PDF (cached), swap broken ones for a reachable
  // alternative for the same part, or drop them from evidence.
  if (isRochester && Array.isArray(searchResults) && searchResults.length) {
    try {
      searchResults = await ensureReachableDatasheetUrls(searchResults, {
        parts: [topicHint, ...extractPartCandidates(userQuery, { max: 2 })].filter(Boolean),
      });
    } catch (err) {
      console.warn("[Rochester datasheet] reachability check skipped:", err?.message || err);
    }
  }
  const datasheetTurn = isRochester && isRochesterDatasheetTurn(userQuery, topicHint);
  const catalogUserPart =
    extractRequestedCatalogPart(userQuery) || extractPartCandidates(userQuery, { max: 1 })[0];
  const specLookupTurn = isRochester && isRochesterSpecLookupQuery(userQuery);
  const catalogLookupTurn =
    isRochester &&
    Boolean(catalogUserPart || extractRequestedCatalogPart(userQuery)) &&
    (isRochesterCatalogLookupQuery(userQuery) || specLookupTurn);
  let rochesterDeterministicAnswer = "";
  let engineeringCheckNote = "";
  let rochesterNearMissDeterministic = false;
  if (rochesterConversationalAnswer) {
    rochesterDeterministicAnswer = rochesterConversationalAnswer;
  }
  if (
    !rochesterDeterministicAnswer &&
    isRochester &&
    rochesterUseOrchestrator &&
    // Part finder / shown-parts follow-up turns already have their evidence (a
    // "For each recommendation … current stock" turn was answered for one part only).
    !partFinderTurn &&
    // Policy / service turns are answered from the site evidence: the orchestrator only
    // sees its inventory tool and invented a "Last Time Buy service" for an EOL question.
    rochesterQueryRoute?.route !== ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED &&
    // Item-origin question with a PRODUCT ORIGIN catalogue row: the tool-calling
    // orchestrator only sees its inventory tool and guessed "Rochester does not
    // manufacture MC68040FE40A" — let the writer answer from the evidence.
    !(searchResults || []).some((r) => r?.productOrigin) &&
    // Listing fields beyond stock / price (package, packaging quantity, lifecycle, ECCN …)
    // are in the catalogue record, not in the orchestrator's inventory / price tools: it
    // answered "Package: not explicitly provided" for PEF24628EV1X (324-BGA, tray of 420).
    !(ROCHESTER_LISTING_FIELD_RE.test(userQuery) && (searchResults || []).some((r) => r?.officialCatalogRecord)) &&
    !isRochesterCompliancePolicyQuery(userQuery) &&
    !isRochesterFulfillmentGuaranteeQuery(userQuery) &&
    !isRochesterPriorAnswerRecallTurn(userQuery) &&
    !isPartIdentityConfirmationFollowUp(userQuery, messages) &&
    !isTypoClarificationFollowUp(userQuery) &&
    !(commerceSupplement && isRochesterProductListTurn(userQuery, messages))
  ) {
    try {
      const orch = await runRochesterOrchestrator({
        userQuery,
        messages,
        topicHint,
        clientConfig,
        readEnvVar,
        initialEnv,
      });
      if (orch?.ok && orch.text) {
        rochesterDeterministicAnswer = orch.text;
        if (isRochesterPipelineDebug()) {
          logRochesterPipeline("ORCHESTRATOR_ANSWER", {
            userQuery,
            topicHint: topicHint || null,
            toolTrace: orch.toolTrace,
            chars: orch.text.length,
            preview: orch.text.slice(0, 400),
          });
        }
      }
    } catch (orchErr) {
      console.warn("[Rochester orchestrator]", orchErr?.message || orchErr);
    }
  }
  if (!rochesterDeterministicAnswer && isRochester && isRochesterCompliancePolicyQuery(userQuery)) {
    rochesterDeterministicAnswer = buildRochesterCompliancePolicyAnswer(userQuery);
  }
  if (!rochesterDeterministicAnswer && isRochester && isRochesterFulfillmentGuaranteeQuery(userQuery)) {
    rochesterDeterministicAnswer = buildRochesterFulfillmentAnswer();
  }
  if (!rochesterDeterministicAnswer && isRochester && isRochesterSpecAndDatasheetQuery(userQuery) && !rochesterDatasheetRagMode) {
    const specPart =
      extractRequestedCatalogPart(userQuery) || extractPartCandidates(userQuery, { max: 1 })[0];
    rochesterDeterministicAnswer = buildRochesterSpecAndDatasheetAnswer(searchResults, specPart);
  }
  if (
    !rochesterDeterministicAnswer &&
    !partFinderTurn &&
    isRochester &&
    commerceSupplement &&
    isRochesterProductListTurn(userQuery, messages)
  ) {
    const listAnswer = buildRochesterProductListAnswer(searchResults, userQuery, {
      catalogContinuation: catalogListContinuation,
      listingOnly:
        rochesterQueryIntent?.kind === "catalog_list" &&
        !rochesterQueryRequestsCommerce(userQuery),
    });
    if (listAnswer) {
      rochesterDeterministicAnswer = listAnswer;
    } else if (catalogDiscoveryTurn) {
      rochesterDeterministicAnswer = buildRochesterNoVerifiedProductsMessage(userQuery);
    }
  }
  if (!rochesterDeterministicAnswer && isRochester && isRochesterPriorAnswerRecallTurn(userQuery)) {
    rochesterDeterministicAnswer = buildRochesterPriorAnswerRecallAnswer(
      messages,
      userQuery,
      topicHint
    );
  }
  if (
    !rochesterDeterministicAnswer &&
    isRochester &&
    isPartIdentityConfirmationFollowUp(userQuery, messages)
  ) {
    const confirmPart =
      extractPartCandidates(userQuery, { max: 1 })[0] ||
      topicHint ||
      resolveAuthoritativeListedMpnFromThread(messages, userQuery);
    if (confirmPart) {
      rochesterDeterministicAnswer = buildPartIdentityConfirmationAnswer(
        userQuery,
        confirmPart,
        searchResults,
        messages
      );
    }
  }
  if (!rochesterDeterministicAnswer && isRochester && isTypoClarificationFollowUp(userQuery)) {
    const listed =
      topicHint || resolveAuthoritativeListedMpnFromThread(messages, userQuery);
    if (listed) {
      rochesterDeterministicAnswer = buildRochesterTypoSuffixFollowUpAnswer(
        messages,
        userQuery,
        listed,
        searchResults
      );
    }
  }
  if (!rochesterDeterministicAnswer && datasheetTurn && !partFinderTurn) {
    searchResults = await ensureDatasheetEvidence(searchResults, topicHint, clientConfig);
    rochesterDeterministicAnswer = buildRochesterDatasheetAnswer(searchResults, topicHint);
  }
  if (
    !rochesterDeterministicAnswer &&
    !partFinderTurn &&
    catalogLookupTurn &&
    !specLookupTurn &&
    commerceSupplement &&
    !isRochesterTechnicalAndCommerceQuery(userQuery) &&
    // The stock/price template answers ONLY stock/availability/price asks.
    // "What package and shipping options does X come in?" is a datasheet
    // question and must be synthesized from catalogue + datasheet evidence.
    isRochesterAvailabilityOrPriceAsk(userQuery)
  ) {
    rochesterDeterministicAnswer = buildRochesterPartAvailabilityAnswer(
      searchResults,
      catalogUserPart || extractRequestedCatalogPart(userQuery),
      userQuery,
      messages
    );
  }
  if (
    !rochesterDeterministicAnswer &&
    // Part-finder turns list many parts; "600V" is a requirement, not a mistyped MPN.
    !partFinderTurn &&
    isRochester &&
    commerceSupplement &&
    rochesterQueryRoute?.route !== ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED &&
    // A technical question with the part's datasheet in evidence is answered from it;
    // the validator then adds the closest catalogue line in one sentence.
    !(
      rochesterDatasheetRagMode &&
      !isRochesterAvailabilityOrPriceAsk(userQuery) &&
      hasOfficialDatasheetEvidence(searchResults)
    )
  ) {
    const reqPart =
      extractRequestedCatalogPart(userQuery) ||
      extractPartCandidates(userQuery, { max: 1 })[0] ||
      topicHint;
    const em = resolveEvidencePartMatch(searchResults, reqPart);
    if (em.listedPart && !em.exact) {
      rochesterDeterministicAnswer = buildRochesterNearMissEvidenceAnswer(
        searchResults,
        reqPart,
        userQuery
      );
      rochesterNearMissDeterministic = Boolean(rochesterDeterministicAnswer);
    } else if (reqPart && !em.exact && !em.listedPart && isRochesterUnmatchedPartLookup(searchResults, reqPart)) {
      // Named part with no exact listing and no close spelling: the keyword search still
      // returns *some* catalogue row (crystal 017149 for ROCHESTER-TEST-NOT-A-REAL-PART-001),
      // which the writer then described as the requested part. Say "not found" instead.
      rochesterDeterministicAnswer = buildRochesterPartNotFoundAnswer(reqPart, userQuery, messages);
    }
  }
  // "Just give me the closest replacement." for a part that does not exist: the
  // alternatives-research route only reads website pages and the writer proposed NXP
  // PowerPC parts from a news article. Check the catalogue for the active part first.
  if (
    !rochesterDeterministicAnswer &&
    isRochester &&
    topicHint &&
    !partFinderTurn &&
    /\b(?:closest|replacement|alternative|substitute|equivalent|similar)\b/i.test(userQuery) &&
    !extractPartCandidates(userQuery, { max: 1 }).length
  ) {
    const rows = await fetchRochesterCatalogEvidence({ query: topicHint, clientConfig }).catch(() => null);
    if (Array.isArray(rows) && isRochesterUnmatchedPartLookup(rows, topicHint) && !resolveEvidencePartMatch(rows, topicHint).listedPart) {
      rochesterDeterministicAnswer = buildRochesterPartNotFoundAnswer(topicHint, userQuery, messages);
    }
  }
  // Part finder ran on fresh catalogue evidence this turn: a canned memory reply must not replace it.
  if (!rochesterDeterministicAnswer && memoryFirstAnswer && skipSiteSearch && !partFinderTurn) {
    rochesterDeterministicAnswer = memoryFirstAnswer;
  }
  // Product-list / browse turns: live catalogue evidence → Groq (no server-side table bypass).
  const memoryFacetTurn = Boolean(
    memoryFirstAnswer &&
      skipSiteSearch &&
      rochesterDeterministicAnswer === memoryFirstAnswer &&
      !/^## Comparison/m.test(memoryFirstAnswer)
  );

  if (productMemory && (catalogResults.length || searchResults.length)) {
    mergeCatalogIntoMemory(
      productMemory,
      rochesterCatalogEvidenceForProcurement(catalogResults, searchResults),
      requestedComparison.pair.length >= 2 ? "" : topicHint
    );
  }

  // A quantity-only follow-up has no MPN of its own.  Do not leave it to
  // Groq/RAG synthesis after the live catalogue has already supplied the
  // active part's stock and price: the model can otherwise treat the RAG
  // excerpt as the only evidence and falsely say that the established MPN is
  // unavailable.  This also guarantees the strict-commerce no-table shape.
  if (
    isRochesterClient &&
    !rochesterDeterministicAnswer &&
    // Part finder / shown-parts turns cover several parts ("which have the largest
    // stock?" became a one-part "179,959 units for CAV24C512WE-GT3" reply).
    !partFinderTurn &&
    // "If only EOL stock remains, can Rochester support continued production?" is a
    // service question: the word "stock" made it a "274 units in stock" reply.
    rochesterQueryRoute?.route !== ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED &&
    !isRochesterTechnicalAndCommerceQuery(userQuery) &&
    // "Do you manufacture this device, or are you selling remaining original stock?" is an
    // origin question; the word "stock" made it a canned "215 units in stock" reply.
    !(searchResults || []).some((r) => r?.productOrigin) &&
    (isProcurementQuantityFollowUp(userQuery) ||
      isStockOrPriceFollowUp(userQuery) ||
      isCommerceConfirmationFollowUp(userQuery) ||
      isStockPriceTableRequest(userQuery) ||
      isQuantityComparisonRequest(userQuery) ||
      pendingCommerceQuantityAwaitingMpn(messages, userQuery))
  ) {
    const partForQuantity = topicHint || catalogUserPart;
    const quantityAnswer =
      tryAnswerProcurementFromCatalogResults(
        userQuery,
        partForQuantity,
        rochesterCatalogEvidenceForProcurement(catalogResults, searchResults),
        messages
      ) ||
      tryAnswerProcurementFromMemory(
        userQuery,
        partForQuantity,
        productMemory,
        messages
      ) ||
      tryAnswerCommerceFromPriorAssistant(userQuery, partForQuantity, messages);
    if (quantityAnswer) rochesterDeterministicAnswer = quantityAnswer;
  }

  if (
    isRochesterClient &&
    !rochesterDeterministicAnswer &&
    isEngineeringSpecNumericTurn(userQuery) &&
    topicHint &&
    rochesterQueryRoute?.route !== ROCHESTER_QUERY_ROUTE.PARAMETRIC_RAG
  ) {
    // The temperature check is computed from the datasheet evidence, but the
    // ANSWER is written by the model (a canned "Yes — X meets …" reply ignored
    // everything else the user asked in the same message).
    const engineeringCheck = tryAnswerEngineeringConstraintFollowUp(
      userQuery,
      topicHint,
      messages,
      searchResults
    );
    if (engineeringCheck) {
      engineeringCheckNote =
        `VERIFIED OPERATING-RANGE CHECK for **${topicHint}** (computed from the retrieved datasheet evidence — state this result accurately in your own words, then answer the rest of the user's message):\n` +
        engineeringCheck;
    }
  }

  // Parametric turns (incl. follow-ups such as "It needs to operate at −40 °C"
  // or "Which options have the lowest dropout?") are written by the model from
  // the parametric context; the canned template is only a fallback when the
  // model returns nothing (see after validation below).

  if (isRochesterPipelineDebug() && isRochesterClient) {
    logRochesterPipeline("ANSWER_PATH", {
      userQuery,
      topicHint: topicHint || null,
      deterministic: Boolean(rochesterDeterministicAnswer),
      deterministicPreview: rochesterDeterministicAnswer
        ? String(rochesterDeterministicAnswer).slice(0, 350)
        : null,
      willCallOpenRouter: !rochesterDeterministicAnswer && useGroqSynthesis,
      rochesterCommerceSynthesisTurn:
        rochesterQueryRequestsCommerce(userQuery) ||
        isProcurementQuantityFollowUp(userQuery) ||
        isStockOrPriceFollowUp(userQuery),
      engineeringSpecTurn: isEngineeringSpecNumericTurn(userQuery),
    });
  }

  const rochesterCommerceSynthesisTurn =
    isRochesterClient &&
    (rochesterQueryRequestsCommerce(userQuery) ||
      isProcurementQuantityFollowUp(userQuery) ||
      isStockOrPriceFollowUp(userQuery));

  const configuredBudget = parseBudgetFromEnv(readEnvVar || (() => ""), initialEnv || {});
  let budget =
    ({
          ...configuredBudget,
          maxInputChars: Math.max(configuredBudget.maxInputChars, 26_000),
          maxHistoryMessages: Math.max(configuredBudget.maxHistoryMessages, 20),
          maxAssistantChars: Math.max(configuredBudget.maxAssistantChars, 4_200),
          maxUserHistoryChars: Math.max(configuredBudget.maxUserHistoryChars, 1_200),
          maxSearchBlockChars: Math.min(configuredBudget.maxSearchBlockChars, 4_500),
          maxOutputTokens:
            clientConfig.clientId === "rochester-electronics"
              ? Math.max(configuredBudget.maxOutputTokens ?? 4096, 4096)
              : Math.min(configuredBudget.maxOutputTokens ?? 4096, 2048),
        });
  if (rochesterDatasheetRagMode) {
    budget = ragGroqBudget(budget);
    if (rochesterProductListCount) {
      budget.maxOutputTokens = Math.max(budget.maxOutputTokens ?? 8192, 10_000);
      budget.maxSearchBlockChars = Math.max(budget.maxSearchBlockChars ?? 14_000, 18_000);
    }
  }
  const snippetCap =
    rochesterDatasheetRagMode
      ? Math.max(ragSnippetChars(), snippetLimitFromBudget(budget))
      : searchMode === "pro" || searchMode === "standard"
        ? Math.max(snippetLimitFromBudget(budget), 640)
        : snippetLimitFromBudget(budget);
  // Datasheets are appended after the search hits, so without ranking they are
  // the first thing the input-size trim throws away.
  let evidence = (rankSearchResultsForQuery(searchResults, searchQuery || userQuery));
  // The ranker drops rows that do not print the orderable MPN; datasheet RAG
  // chunks name the family ("LD1117#33") and were already MPN-filtered in
  // Milvus. Dropping them left the writer with the catalogue row only.
  if (rochesterDatasheetRagMode) {
    const kept = new Set(evidence);
    evidence = [...evidence, ...(searchResults || []).filter((r) => r?.sourceType === "datasheet" && !kept.has(r))];
  }
  // The ranker drops rows that do not mention the active part; Rochester
  // policy / process pages never do, but they are this turn's answer.
  {
    const siteRows = (searchResults || []).filter((r) => r?.rochesterSiteEvidence);
    if (siteRows.length) {
      const kept = new Set(evidence);
      evidence = [...evidence, ...siteRows.filter((r) => !kept.has(r))];
    }
  }
  if (isRochester && rochesterProductListCount) {
    const cataloguePool = dedupeCatalogSearchResults(
      [...catalogResults, ...rochesterCatalogRowsFromResults(searchResults)],
      rochesterProductListCount
    );
    if (cataloguePool.length) evidence = cataloguePool;
  }
  const memoryBlock =
    productMemory && clientConfig.clientId === "rochester-electronics"
      ? formatProductMemoryForSynthesis(productMemory, {
          activePart: topicHint,
          userQuery,
        })
      : "";
  // The asked ordering code's package, decoded from the evidence's orderable-device table,
  // so per-package ratings (PW vs PWP) are not mixed up (see orderablePackageNote).
  let packageNote = "";
  if (isRochester && topicHint) {
    try {
      const { orderablePackageNote, gradeSiblingNote, variantFeatureNote, operatingRangeNote } = await import("../rag/rochesterTableConditions.js");
      const evidenceText = evidence.map((r) => r?.snippet || r?.content || r?.text || "").join("\n");
      packageNote = [
        orderablePackageNote(topicHint, evidenceText),
        gradeSiblingNote(topicHint, evidenceText),
        variantFeatureNote(topicHint, evidenceText),
        operatingRangeNote(topicHint, evidenceText),
      ]
        .filter(Boolean)
        .join("\n");
      // The catalogue maker vs the publisher of the datasheet the answer will quote.
      const { datasheetPublisherNote } = await import("../answer/rochesterDatasheetPublisher.js");
      const partKey = normalizePartKey(topicHint);
      const catalogueRow = evidence.find(
        (r) => (r?.sourceType === "catalog" || r?.officialCatalogRecord) && normalizePartKey(String(r?.title || "").split("|")[0]) === partKey
      );
      const catalogueMaker = String(catalogueRow?.manufacturer || String(catalogueRow?.title || "").split("|")[1] || "").trim();
      const sheetText = evidence
        .filter((r) => r?.officialTechnicalPdf || r?.sourceType === "datasheet")
        .map((r) => `${r?.url || r?.link || ""}\n${r?.snippet || r?.content || r?.text || ""}`)
        .join("\n");
      const identityNote = datasheetPublisherNote(topicHint, catalogueMaker, sheetText);
      if (identityNote) {
        packageNote = [identityNote, packageNote].filter(Boolean).join("\n");
        console.info("[Rochester datasheet identity] " + JSON.stringify({ part: topicHint, catalogueMaker }));
      }
    } catch {
      packageNote = "";
    }
  }
  const searchBlock = [memoryBlock, packageNote, "", appendRagNumericHint(
    formatSearchResultsBlock(evidence, {
      maxSnippetChars: snippetCap,
      clientConfig,
      productListCount: rochesterProductListCount,
    }),
    ragNumericClock
  )].filter(Boolean).join("\n\n");
  let accumulatedText = "";
  let lastParsedPayload = null;
  let relatedQuestionsFromStream = [];
  let isStream = false;
  // The writer's final request, for the correction / review passes after the stream.
  let finalSynthPayload = null;
  // A recommendation turn gets the server verdict prepended after synthesis: hold it too.
  const holdClientStreamUntilFinalize = isRochester || false || false || false || false;

  if (rochesterDeterministicAnswer) {
    stopHeartbeat();
    accumulatedText = rochesterDeterministicAnswer;
    if (isRochesterPipelineDebug() && isRochester) {
      logRochesterPipeline("DETERMINISTIC_ANSWER", {
        userQuery,
        topicHint: topicHint || null,
        chars: accumulatedText.length,
        preview: accumulatedText.slice(0, 500),
      });
    }
    if (!holdClientStreamUntilFinalize) {
      res.write(`data: ${JSON.stringify(toSonarDeltaFrame(accumulatedText))}\n\n`);
      // Already sent in full: the end-of-turn "!isStream" replay would send it twice.
      isStream = true;
    }
  } else {
  const synthesisMessages = Array.isArray(requestPayload.messages)
    ? isRochester
      ? sliceMessagesForActiveTopicWindow(requestPayload.messages)
      : catalogDiscoveryTurn
        ? sliceMessagesForActiveTopic(requestPayload.messages)
        : (requestPayload.messages)
    : requestPayload.messages;
  const synthesisRequest =
    isRochester || catalogDiscoveryTurn || false
      ? { ...requestPayload, messages: synthesisMessages }
      : requestPayload;
  const synthesisFollowUp =
    catalogDiscoveryTurn
      ? rochesterThreadFollowUp
      : isFollowUp;
  let synthPayload = buildProSynthesisPayload(synthesisRequest, searchBlock, synthesisModel, {
    budget,
    synthesizer: "groq",
    topicHint:
      clientConfig.clientId === "rochester-electronics"
        ? ragPolicyTurn || parametricContext ? "" : topicHint
        : catalogDiscoveryTurn ? "" : topicHint,
    isFollowUp: synthesisFollowUp,
    isNarrowFollowUp:
      clientConfig.clientId === "rochester-electronics"
        ? rochesterDatasheetRagMode
          ? isNarrowFollowUp
          : narrowFollowUp
        : catalogDiscoveryTurn
          ? false
          : narrowFollowUp,
    clientConfig,
    conversationState: rochesterState,
    datasheetRagMode: rochesterDatasheetRagMode,
    ragTheoryOnlyTurn: ragTheoryOnlyTurn,
    ragMixedTurn: ragMixedTurn,
    ragPerplexityFallbackTurn,
    productListCount: rochesterProductListCount,
    conversationConstraintsText: [
      // A new self-contained part search (or a question about the listed parts) carries
      // its own requirements: the −40 °C of an earlier ARM-processor search leaked into
      // the next multiplexer and flash searches ("… with industrial temperature rating").
      rochesterActiveConstraints && !(partFinderTurn && (partFinderContext?.mode === "shown_parts" || isSelfContainedPartRequest(userQuery)))
        ? formatConstraintsForSynthesis(rochesterActiveConstraints)
        : "",
      engineeringCheckNote,
      // D + F: verified MPN relationship and datasheet evidence coverage.
      clientConfig.clientId === "rochester-electronics"
        ? composeEvidenceNotes({
            familyMatch: resolveDocumentedFamilyMatch(
              searchResults,
              extractRequestedCatalogPart(userQuery) ||
                extractPartCandidates(userQuery, { max: 1 })[0] ||
                topicHint
            ),
            coverage: ragEvidenceCoverage,
            userQuery,
            searchResults,
            part: extractRequestedCatalogPart(userQuery) || extractPartCandidates(userQuery, { max: 1 })[0] || topicHint,
          })
        : "",
    ]
      .filter(Boolean)
      .join("\n\n"),
    parametricContext,
    partFinderContext,
    ragPolicyTurn,
    turnInterpretation: rochesterLlmIntent,
  });
  if (useGroqSynthesis) {
    synthPayload = fitGroqSynthesisPayload(synthPayload, budget);
    const maxOut = budget.maxOutputTokens ?? 4096;
    const cap =
      narrowFollowUp && !rochesterDatasheetRagMode && !rochesterCommerceSynthesisTurn
        ? Math.min(384, maxOut)
        : maxOut;
    synthPayload.max_tokens = Math.max(synthPayload.max_tokens || 4096, cap);
  }
  finalSynthPayload = synthPayload;

  if (isRochesterPipelineDebug() && isRochester) {
    logRochesterPipeline("OPENROUTER_REQUEST", summarizeOpenRouterPayload(synthPayload, {
      synthesisUrl,
      searchBlockChars: searchBlock.length,
      searchBlockPreview: searchBlock,
    }));
  }

  let pRes;
  const synthesisFallback = resolveSynthesisFallback(readEnvVar, initialEnv);
  // A dropped connection ("fetch failed": ECONNRESET / connect timeout) is retried
  // twice before the turn fails — it reached the user as a bare "fetch failed".
  const postSynthesis = async (url, apiKey, payload) => {
    const body = JSON.stringify(
      normalizeOpenAiChatCompletionsPayload(payload, { chatUrl: url, model: payload?.model })
    );
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await fetch(url, {
          method: "POST",
          headers: buildSynthesisRequestHeaders(apiKey, url),
          body,
          signal: AbortSignal.timeout(120_000),
        });
      } catch (err) {
        const network = err?.name === "TypeError" || /fetch failed|ECONNRESET|UND_ERR|socket/i.test(`${err?.message} ${err?.cause?.code || ""}`);
        if (!network || attempt >= 3) {
          if (network) err.message = "The answer service could not be reached (network error). Please try again.";
          throw err;
        }
        console.warn(`[Rochester synthesis] network error (${err?.cause?.code || err?.message}); retry ${attempt}/2`);
        await new Promise((resolve) => setTimeout(resolve, 800 * attempt));
      }
    }
  };

  try {
    pRes = await postSynthesis(synthesisUrl, synthesisApiKey, synthPayload);
  } catch (err) {
    stopHeartbeat();
    if (isRochesterPipelineDebug() && isRochester) {
      logRochesterPipeline("OPENROUTER_ERROR", { message: err.message || String(err) });
    }
    res.write(`data: ${JSON.stringify({ error: err.message || "Synthesis request failed" })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  if (!pRes.ok) {
    let errText = await pRes.text().catch(() => "");
    if (
      synthesisFallback &&
      isOpenRouterBillingError(pRes.status, errText) &&
      /openrouter\.ai/i.test(synthesisUrl)
    ) {
      console.warn(
        "[Synthesis] OpenRouter billing error (402); retrying with LLM_SYNTHESIS_FALLBACK (OpenAI-compatible)"
      );
      const fallbackPayload = { ...synthPayload, model: synthesisFallback.model };
      try {
        pRes = await postSynthesis(
          synthesisFallback.url,
          synthesisFallback.apiKey,
          fallbackPayload
        );
        if (pRes.ok) {
          errText = "";
        } else {
          errText = await pRes.text().catch(() => errText);
        }
      } catch (fallbackErr) {
        stopHeartbeat();
        res.write(
          `data: ${JSON.stringify({ error: fallbackErr.message || "Fallback synthesis failed" })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
    }
    const overCapacity =
      useGroqSynthesis &&
      (pRes.status === 413 || /too large|rate_limit_exceeded|tokens per minute/i.test(errText));
    if (overCapacity) {
      const info = parseGroqCapacityError(errText);
      console.warn(
        `[Groq] capacity limit on ${clientConfig.clientId}; retrying smaller payload`,
        info
      );
      if (info.waitMs) await new Promise((resolve) => setTimeout(resolve, info.waitMs));
      try {
        pRes = await postSynthesis(
          synthesisUrl,
          synthesisApiKey,
          shrinkGroqPayloadForCapacity(synthPayload, info)
        );
      } catch (err) {
        stopHeartbeat();
        res.write(`data: ${JSON.stringify({ error: err.message || "Synthesis request failed" })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
    }
    if (!pRes.ok) {
      stopHeartbeat();
      const retryText = overCapacity ? await pRes.text().catch(() => "") : errText;
      if (isRochesterPipelineDebug() && isRochester) {
        logRochesterPipeline("OPENROUTER_HTTP_ERROR", {
          status: pRes.status,
          bodyPreview: retryText.slice(0, 600),
        });
      }
      res.write(
        `data: ${JSON.stringify({
          error: overCapacity
            ? "The answer service is busy. Ask this question again in a few seconds."
            : formatSynthesisHttpError(pRes.status, retryText),
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
  }

  stopHeartbeat();
  isStream = pRes.headers.get("content-type")?.includes("text/event-stream");

  if (isStream) {
    const reader = pRes.body.getReader();
    const decoder = new TextDecoder();
    let sseLineBuffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sseLineBuffer += decoder.decode(value, { stream: true });
      const lines = sseLineBuffer.split("\n");
      sseLineBuffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        try {
          const payload = JSON.parse(raw);
          lastParsedPayload = payload;
          if (Array.isArray(payload.related_questions) && payload.related_questions.length) {
            relatedQuestionsFromStream = payload.related_questions;
          }
          const delta =
            payload.choices?.[0]?.delta?.content ??
            payload.choices?.[0]?.delta?.text ??
            payload.choices?.[0]?.text;
          if (delta) {
            accumulatedText += delta;
            // Comparison summaries are rewritten after Groq (sanitize, datasheet
            // inject). Streaming the draft then swapping display_text flashes a
            // glitch in the UI — hold tokens until the closing frame.
            if (!holdClientStreamUntilFinalize) {
              res.write(`data: ${JSON.stringify(toSonarDeltaFrame(delta))}\n\n`);
            }
          }
        } catch {
          /* ignore */
        }
      }
    }
    if (!accumulatedText.trim()) {
      const snap = extractGroqStreamText(lastParsedPayload);
      if (snap) accumulatedText = snap;
    }
  } else {
    const resText = await pRes.text();
    try {
      const parsed = JSON.parse(resText);
      const text = parsed.choices?.[0]?.message?.content || "";
      if (text) {
        accumulatedText = text;
        res.write(`data: ${JSON.stringify(toSonarDeltaFrame(text))}\n\n`);
      }
      lastParsedPayload = parsed;
    } catch {
      res.write(`data: ${resText}\n\n`);
    }
  }
  }

  if (isRochesterPipelineDebug() && isRochester && !rochesterDeterministicAnswer) {
    logRochesterPipeline("OPENROUTER_RAW_RESPONSE", {
      userQuery,
      topicHint: topicHint || null,
      answerChars: accumulatedText.length,
      answerPreview: accumulatedText.slice(0, process.env.ROCHESTER_PIPELINE_FULL_TEXT ? 20_000 : 600),
    });
  }

  if (useGroqSynthesis) {
    const parametricResearch =
      clientConfig.clientId === "rochester-electronics" &&
      isRochesterParametricEngineeringQuery(userQuery);
    const comparisonSummary =
      clientConfig.clientId === "rochester-electronics" &&
      Boolean(isComparisonSummaryRequest(userQuery) || requestedComparison.summaryOnly);
    accumulatedText = sanitizeGroundedAnswerText(accumulatedText, {
      parametricResearch,
      comparisonSummary,
      messages,
    });
  }

  // Groq can finish a successful request with reasoning/tool frames but no
  // visible content. Never persist a blank turn: render sourced evidence in
  // that case, and send only the finalized server text to the browser.
  if (!accumulatedText.trim()) {
    accumulatedText = buildSearchEvidenceFallback(
      searchQuery || userQuery,
      searchResults,
      clientConfig,
      topicHint
    );
    if (
      clientConfig.clientId === "rochester-electronics" &&
      (isBarePartNumberTurn(userQuery) || isPartIdentificationQuery(userQuery)) &&
      topicHint
    ) {
      const rich = buildRochesterPartResearchOverview(searchResults, topicHint);
      if (rich && rich.trim().length > accumulatedText.trim().length) {
        accumulatedText = rich;
      }
    }
  }

  if (
    clientConfig.clientId === "rochester-electronics" &&
    useGroqSynthesis &&
    !rochesterConversationalAnswer
  ) {
    const parametricResearch =
      isRochesterParametricEngineeringQuery(userQuery);
    const typoSuffixTurn = isTypoClarificationFollowUp(userQuery);
    const validated = validateRochesterAnswer(accumulatedText, {
      // Part-finder / cross-reference answers are server-classified: the near-miss template
      // must not replace them (PEF24624E lost its verdict and verification list to it).
      partFinderTurn,
      citationUrls: citationsFromSearchResults(
        searchResults,
        searchQuery || userQuery,
        clientConfig,
        topicHint
      ),
      requireNextStep:
        !datasheetTurn &&
        !catalogLookupTurn &&
        !memoryFacetTurn &&
        !isRochesterPriorAnswerRecallTurn(userQuery) &&
        !typoSuffixTurn,
      turnHint: rochesterState?.intentPrimary || "",
      conversationState: rochesterState,
      userQuery,
      searchResults,
      topicHint,
      parametricResearch,
      parametricRequirements: parametricContext?.requirements || null,
      repairPartPresentation:
        !isRochesterPriorAnswerRecallTurn(userQuery) && !typoSuffixTurn && !ragPolicyTurn,
      policyInformationalTurn: ragPolicyTurn,
    });
    accumulatedText = validated.text;
    if (rochesterDatasheetRagMode && !partFinderTurn && !rochesterDeterministicAnswer) {
      // Values the writer could not have read (scanned table, OCR lost the numbers).
      const grounded = guardUngroundedSpecValues(accumulatedText, {
        searchResults,
        messages,
        userQuery,
        part: topicHint,
      });
      if (grounded.replaced) {
        accumulatedText = grounded.text;
        validated.issues = [...(validated.issues || []), "ungrounded_spec_values"];
      }
      if (grounded.ungrounded.length) {
        console.info("[Rochester spec grounding] " + JSON.stringify({ replaced: grounded.replaced, ungrounded: grounded.ungrounded.slice(0, 12) }));
      }
      // "minimum 10 mA, typical 40 mA, maximum 40 mA" against a row labelled
      // [Min —, Typ 10, Max 40 mA]: relabel from the row.
      if (!grounded.replaced) {
        const relabelled = repairMinTypMaxLabels(
          accumulatedText,
          (searchResults || []).map((r) => `${r?.snippet || ""}\n${r?.text || ""}`)
        );
        if (relabelled.repaired) {
          accumulatedText = relabelled.text;
          validated.issues = [...(validated.issues || []), "min_typ_max_relabelled"];
          console.info("[Rochester min/typ/max repair] " + JSON.stringify({ runs: relabelled.repaired }));
        }
      }
      // A single value under the wrong label ("typical 30 ppm/mA" for a row [Typ 20, Max 30])
      // also feeds the calculations after it: one correction pass rewrites the value and
      // everything computed from it. Only runs when a contradiction is found.
      const contradictions = findMinTypMaxContradictions(
        accumulatedText,
        (searchResults || []).map((r) => `${r?.snippet || ""}\n${r?.text || ""}`)
      );
      if (contradictions.length && process.env.ROCHESTER_MINTYPMAX_CORRECT !== "0") {
        const name = { min: "minimum", typ: "typical", max: "maximum" };
        const list = contradictions
          .map((c) => {
            const row = ["min", "typ", "max"].map((l) => `${name[l]} ${c.row[l] || "—"}`).join(", ");
            return `- "${c.line}": the answer gives ${c.value} as the ${name[c.label]} value, but the datasheet row is [${row}], so the ${name[c.label]} value is ${c.correct}.`;
          })
          .join("\n");
        try {
          const corrected = await callSynthesisJsonOnce({
            synthesisUrl,
            synthesisApiKey,
            synthesisModel: finalSynthPayload?.model,
            timeoutMs: 30_000,
            payload: {
              temperature: 0,
              max_tokens: 4096,
              messages: [
                {
                  role: "system",
                  content:
                    "You correct a datasheet answer. Fix ONLY the listed min/typ/max values and every calculation, result and summary line that used them (recompute those numbers). Keep every other word, number, heading, link and the markdown format exactly as they are. Return the full corrected answer and nothing else.",
                },
                { role: "user", content: `Corrections:\n${list}\n\nAnswer:\n${accumulatedText}` },
              ],
            },
          });
          const fixed = String(corrected || "").trim();
          if (fixed.length >= accumulatedText.length * 0.6 && fixed.length <= accumulatedText.length * 1.5) {
            accumulatedText = fixed;
            validated.issues = [...(validated.issues || []), "min_typ_max_corrected"];
          }
          console.info("[Rochester min/typ/max correction] " + JSON.stringify({ found: contradictions.length, applied: accumulatedText === fixed }));
        } catch (err) {
          console.warn("[Rochester min/typ/max correction] failed: " + (err?.message || err));
        }
      }
      // Review pass: most remaining datasheet misses had the value in the evidence - a
      // sub-question or one limit of the row left out, another grade's / package's row
      // quoted, or a calculation mis-computed. The writer re-reads its draft against the
      // same evidence once; it returns OK or the full corrected answer.
      if (process.env.ROCHESTER_ANSWER_REVIEW !== "0" && Array.isArray(finalSynthPayload?.messages) && accumulatedText.trim()) {
        try {
          const reviewed = await callSynthesisJsonOnce({
            synthesisUrl,
            synthesisApiKey,
            synthesisModel: finalSynthPayload?.model,
            timeoutMs: 45_000,
            payload: {
              temperature: 0,
              max_tokens: 4096,
              messages: [
                ...finalSynthPayload.messages,
                { role: "assistant", content: accumulatedText },
                { role: "user", content: ANSWER_REVIEW_PROMPT },
              ],
            },
          });
          const out = String(reviewed || "").trim();
          const ok = /^ok\b[.!]?$/i.test(out) || /^ok\s*$/i.test(out.split("\n")[0]) && out.length < 40;
          if (!ok && out.length >= accumulatedText.length * 0.7 && out.length <= accumulatedText.length * 2) {
            accumulatedText = out;
            validated.issues = [...(validated.issues || []), "answer_reviewed"];
          }
          console.info("[Rochester answer review] " + JSON.stringify({ changed: !ok, applied: accumulatedText === out }));
        } catch (err) {
          console.warn("[Rochester answer review] failed: " + (err?.message || err));
        }
      }
    }
    accumulatedText = enforceRochesterProductOrigin(accumulatedText, searchResults);
    // Policy / delivery / sourcing answers grounded on Rochester's site: show
    // which pages they came from (the model does not reliably link them).
    accumulatedText = appendRochesterSiteSources(accumulatedText, rochesterSiteRowsForSources, userQuery);
    if (validated.issues?.includes("empty") && parametricContext?.requirements) {
      // Synthesis produced nothing: fall back to the evidence-built parametric summary.
      const fallback = tryBuildDeterministicParametricAnswer(searchResults, parametricContext.requirements);
      if (fallback) accumulatedText = fallback;
    }
    if (isRochesterPipelineDebug()) {
      logRochesterPipeline("FINAL_ANSWER", {
        userQuery,
        topicHint: topicHint || null,
        validationIssues: validated.issues,
        chars: accumulatedText.length,
        preview: accumulatedText.slice(0, 600),
      });
    }
    if (
      isRochesterPartBriefQuery(userQuery) &&
      answerDeniesCatalogListing(accumulatedText, userQuery, searchResults)
    ) {
      const briefPart =
        extractRequestedCatalogPart(userQuery) ||
        extractPartCandidates(userQuery, { max: 1 })[0] ||
        topicHint ||
        "";
      if (briefPart) {
        accumulatedText = buildRochesterPartResearchOverview(searchResults, briefPart);
      }
    }
  }

  let related = sanitizeRelatedQuestions(relatedQuestionsFromStream);
  if (!related.length && accumulatedText) {
    const split = splitEmbeddedRelatedQuestions(accumulatedText);
    related = sanitizeRelatedQuestions(split.questions);
  }
  const rochesterB2bTurn =
    isRochester && !rochesterQueryRequestsCommerce(userQuery) && !narrowFollowUp;
  if (rochesterB2bTurn) {
    related = [];
  }

  if (useGroqSynthesis && !isRochesterCompliancePolicyQuery(userQuery)) {
    const typoSuffixTurn = isTypoClarificationFollowUp(userQuery);
    const partIdentityConfirmTurn = isPartIdentityConfirmationFollowUp(userQuery, messages);
    const barePartNarrativeTurn =
      isBarePartNumberTurn(userQuery) || isPartIdentificationQuery(userQuery);
    const reqPartNearMiss =
      extractRequestedCatalogPart(userQuery) ||
      extractPartCandidates(userQuery, { max: 1 })[0] ||
      topicHint;
    const nearMissTurn =
      rochesterNearMissDeterministic ||
      isNearMissPartEvidenceTurn(searchResults, reqPartNearMiss);
    const wantOfficialSources = rochesterUserRequestedOfficialSources(userQuery, topicHint);
    // Part finder: the candidate table comes from the server (live stock / price, fixed columns and order).
    if (partFinderTurn && partFinderContext?.table && String(accumulatedText || "").trim()) {
      const { replaceFirstMarkdownTable } = await import("../rag/rochesterPartFinder.js");
      accumulatedText = replaceFirstMarkdownTable(accumulatedText, partFinderContext.table);
    }
    accumulatedText = finalizeGroundedSearchAnswer(accumulatedText, searchResults, {
      relatedQuestions: related,
      query: searchQuery || userQuery,
      topicHint: ragPolicyTurn || partFinderTurn ? "" : topicHint,
      // Part finder answers ARE a table of several parts: never trim them as a narrow follow-up.
      // Policy / sourcing follow-ups ("Would the replacement work without redesigning our
      // board?") were condensed to 520 characters: the caveat paragraph was cut mid-word
      // ("… detailed fe…") and bullet lists were dropped.
      narrowFollowUp:
        narrowFollowUp &&
        !rochesterCommerceSynthesisTurn &&
        !partFinderTurn &&
        !ragPolicyTurn &&
        !(rochesterSiteRowsForSources || []).length,
      commerceProseTurn: rochesterCommerceSynthesisTurn,
      datasheetOnly: datasheetTurn,
      priorAnswerRecall: isRochesterPriorAnswerRecallTurn(userQuery),
      typoSuffixTurn,
      nearMissTurn,
      barePartNarrativeTurn,
      policyInformationalTurn: ragPolicyTurn,
      pruneHollowDatasheet: isRochester && !rochesterConversationalAnswer,
      skipDatasheetInject: Boolean(rochesterConversationalAnswer),
      conversationalTurn: Boolean(rochesterConversationalAnswer),
      messages,
      companyName: clientName(clientConfig),
      parametricResearch: isRochesterParametricEngineeringQuery(userQuery),
      omitOfficialSources: isRochester && !wantOfficialSources,
      partIdentityConfirmTurn,
      enforceVerifiedPdfLinks: isRochester,
    });
  }
  if (isRochester && !rochesterConversationalAnswer && accumulatedText.trim()) {
    // Last step on every Rochester answer: no "not verified" rows in the UI,
    // mandatory datasheet evidence on technical turns, light bold emphasis.
    accumulatedText = presentRochesterAnswer(accumulatedText, searchResults, {
      topicHint: ragPolicyTurn || partFinderTurn ? "" : topicHint,
      attachDatasheetEvidence:
        !ragPolicyTurn && !rochesterCommerceSynthesisTurn && !rochesterProductListCount,
    });
  }

  const responseTimeMs = Math.max(100, Date.now() - queryStartTime);
  const wantOfficialSources =
    (isRochester && rochesterUserRequestedOfficialSources(userQuery, topicHint));
  const parametricResearch =
    isRochester &&
    isRochesterParametricEngineeringQuery(userQuery);
  const rochesterCitePart =
    isRochester && !ragPolicyTurn
      ? String(topicHint || "").trim() ||
        extractRequestedCatalogPart(userQuery) ||
        extractPartCandidates(userQuery, { max: 1 })[0] ||
        ""
      : ragPolicyTurn
        ? ""
        : String(topicHint || "").trim();
  let cites =
    narrowFollowUp || !wantOfficialSources
      ? []
      : citationsFromSearchResults(searchResults, searchQuery || userQuery, clientConfig, rochesterCitePart, {
          parametricResearch,
        });
  if (rochesterProductListCount && isRochester) {
    cites = searchResults.map((r) => datasheetUrlFromResult(r)).filter(Boolean);
    cites = [...new Set(cites)];
  } else if (datasheetTurn) {
    const pdf = pickBestDatasheetUrl(searchResults, topicHint);
    cites = pdf?.url ? [pdf.url] : [];
  } else if (catalogLookupTurn) {
    cites = citationsFromSearchResults(
      searchResults,
      `${catalogUserPart} datasheet`,
      clientConfig,
      catalogUserPart
    ).slice(0, 3);
  }
  if (!useGroqSynthesis && Array.isArray(lastParsedPayload?.citations) && lastParsedPayload.citations.length) {
    cites = filterOfficialCitations(lastParsedPayload.citations, clientConfig).map((source) => source.url);
  }
  // Part finder turns: the listed parts' Rochester product pages (+ datasheets) are the sources.
  if (partFinderTurn && searchResults?.length) {
    cites = [...new Set(searchResults.map((r) => r.url).filter(Boolean))].slice(0, 12);
  }
  if (clientConfig?.clientId === "rochester-electronics" && cites.length) {
    cites = mapCitationUrlsForBrowser(cites, clientConfig.clientId);
  }
  const metaPayload = {
    response_time_ms: responseTimeMs,
    search_mode: searchMode,
    citations: cites.length ? cites : undefined,
  };
  if (related.length && !narrowFollowUp && !datasheetTurn && !catalogLookupTurn) {
    metaPayload.related_questions = related;
  }
  if (useGroqSynthesis && accumulatedText.trim()) {
    metaPayload.display_text = accumulatedText;
    if (holdClientStreamUntilFinalize) {
      // Typing effect from the final text: what is shown never changes afterwards.
      await writeProgressiveDeltas(res, accumulatedText);
    } else if (!isStream) {
      res.write(`data: ${JSON.stringify(toSonarDeltaFrame(accumulatedText))}\n\n`);
    }
  }
  res.write(`data: ${JSON.stringify(metaPayload)}\n\n`);
  res.end();

  return { userQuery, accumulatedText, responseTimeMs, cites, lastParsedPayload, searchMode };
}

/**
 * True when a question needs more than a stored catalogue attribute: several asks,
 * a calculation/design question, or an engineering quantity. Such turns go to
 * retrieval + synthesis, never to a canned product-memory reply.
 */
export function memoryAnswerCannotCoverQuestion(userQuery = "") {
  const q = String(userQuery || "").trim();
  if (!q) return false;
  if ((q.match(/\?/g) || []).length >= 2) return true;
  if (isEngineeringSpecNumericTurn(q)) return true;
  if (/\b(?:how\s+(?:many|much|long|fast|close|is|are|does|do|can|should|would)|why|what\s+(?:happens|would|should|if)|if\s+i\b|calculate|compute|estimate|worst[-\s]?case|total|cascade|share|addressed|address(?:ing)?|guarantee[sd]?|derat\w*|budget|enough|suitable|within)\b/i.test(q)) {
    return true;
  }
  // Two or more asks joined by "and" ("what X …, and what Y …").
  if (/\b(?:and|also)\s+(?:what|which|how|the|its|does|is|are|can)\b/i.test(q) && q.length > 60) return true;
  return false;
}
