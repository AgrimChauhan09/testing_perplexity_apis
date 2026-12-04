import {
  AE_DOMAINS,
  resolveAeSystemPrompt,
  resolveAeSystemPromptForAgent,
  resolveAeSystemPromptForGroundedGroq,
} from "./aeSearchConfig.js";
import { filterOfficialCitations, getClientConfig, resolveSystemPrompt } from "./clientConfig.js";
import { currentRagProfile, isDatasheetRagClient } from "./ragProfile.js";
import {
  buildAgentResearchRules,
  buildFollowUpInstruction,
  buildGroundedSynthesisRules,
} from "./companyPromptRules.js";
import {
  isRochesterParametricEngineeringQuery,
  rochesterQueryRequestsCommerce,
} from "./common/answerHelpers.js";
import { enrichWithDatasheets, findDocumentDatasheets, withDeadline } from "./datasheetDiscovery.js";
import { rewriteMarkdownDatasheetLinksForBrowser } from "./datasheetViewRoute.js";
import { buildAeOfficialSources, officialSourceUrls, partPageLinks, relevantAeSourceRows, replaceAeOfficialSources } from "./aeSources.js";

import {
  appendRagNumericHint,
  ragSnippetChars,
  } from "./common/answerHelpers.js";
import { aeRequestedSeries, resolveAeRetrievalMode, searchAeComparisonMilvus, searchAeDatasheetsMilvus } from "./aeMilvusRag.js";
import { aeGroundingEnabled, aeSpecRowsMissing, formatAeSpecRowsBlock, loadAeSpecRows, verifyAeAnswerGrounding } from "./aeSpecGrounding.js";
import { aeDocumentsForModel, buildAeNoEvidenceReply, classifyAeUserTurn, isAeDocumentContentQuestion, questionConfirmedByAffirmation, routeAeIntent } from "./aeConversation.js";
import { answerLittelfuseDocumentTurn, answerLittelfuseUnknownSeries } from "./lfDocumentTurns.js";
import { applyLittelfuseRequirementCheck, dropFailedSelectionRows, isSelfContainedLfQuestion, reviseLittelfuseSelection, verifyLittelfuseSelectionRows } from "./lfRequirementCheck.js";
import { addLittelfusePartNumberLine, addLittelfusePartNumbers } from "./lfPartNumbers.js";
import { liveLittelfuseUrl, rewriteLittelfuseLinks } from "./lfUrls.js";
import { answerAeStockTurn, resolveStockPartNumber } from "./aeStockLookup.js";
import { answerAeEolTurn } from "./aeEolLookup.js";
import {
  aeCompetitorShortlist,
  competitorEvidenceText,
  competitorSpecProducts,
  competitorSpecQuery,
  competitorWriterBlock,
  shortlistAsFinderResult,
} from "./aeCompetitorXref.js";
import { aeSiteQuestionKind } from "./aeMilvusRag.js";
import { aeFinderEvidence, aeFinderWriterBlock, findAeProducts, isAeRecommendationTurn, renderAeFinderSummary } from "./aeProductFinder.js";
import { AE_OFFICIAL_SOURCES_RULES, aeExactCrossReference, productPageRow, productPagesForTurn } from "./aeProductPages.js";

const AE_OVERVIEW_TURN_INSTRUCTIONS =
  "OVERVIEW QUESTION (no single product named): answer from the Advanced Energy website pages in the sources first (product-category pages, application / industry pages, series product pages, support pages). " +
  "Name the product categories, families and example series exactly as those pages name them, with the power / voltage ranges and applications the pages state, and cite the page. " +
  "Use a datasheet chunk only for a specific number it states; never describe a product that is not in the sources, and never pad the answer with unrelated datasheets. " +
  "Be comprehensive like a research report: cover EVERY category, family, application or process step the sources give that fits the question (not just the first two), each with its example series / model names, stated power or voltage ranges, and the purpose the page states. When the question names several items (industries, product types, series), give each its own section or table row. " +
  "If the pages do not state something that was asked, say that the AE pages do not state it. Do not add a \"What this means for your design\" section unless the question is about a design choice.";
const AE_SITE_PRESENTATION =
  "PRESENTATION (chat widget): start with 1-3 full sentences that answer the question directly (yes / no first when it is a yes-no question). " +
  "Then organise the rest by what was asked — one ## heading per asked category / industry / service / step, with short bullets naming the families or series and their stated ranges or purpose (bold labels), or ONE table when comparing several items. " +
  "Cover EVERY part of the question (e.g. both the hours and the meaning of \"24x5\"; every product type or industry named). Expand abbreviations the user asks about (24/5 = 24 hours a day, 5 days a week). " +
  "Every fact must come from the sources; give links or contact details exactly as the pages print them. No horizontal rules, no nested bullets, no 'not stated' table columns.";
const AE_POLICY_TURN_INSTRUCTIONS =
  "POLICY / SUPPORT QUESTION: answer only from the Advanced Energy website pages and policy documents in the sources (terms and conditions, RMA / service pages, quality policy, ISO certificates, sustainability, code of conduct, EOL support). " +
  "Quote periods, steps and conditions exactly as the document writes them, with the document name (and page for PDFs). When a document gives several cases (e.g. new / certified used or refurbished / exchange / repaired products), list every case with its own value — never report only one. " +
  "AE Terms & Conditions of SALE (and Sales and Services) state what AE gives its customers (warranty, returns, remedies). AE Terms & Conditions of PURCHASE state what AE requires from its own SUPPLIERS — never present a purchase-terms clause as a customer entitlement. " +
  "Documents of \"String Inverter Repair Services LLC\" apply only to that AE solar-inverter repair business: use them only when the question is about solar / string inverters, and name them as such. " +
  "For how-to questions (RMA / repair, ordering, contacts, calibration) give the steps and point to the page. Do not add a \"What this means for your design\" section. If the sources do not state something, say it is not stated on the AE pages.";
import { aeIntentClassifierEnabled, aeTurnStyleInstructions, classifyAeTurnWithLlm, LF_RESOURCE_QUESTION_RE } from "./aeIntentClassifier.js";
import { buildCatalogFacts } from "./aeCatalogFacts.js";
import { buildMillerCatalogBlock, millerPartsIn } from "./millerCatalog.js";
import { polishRagAnswer } from "./answerPolish.js";
import { fetchSerperSearchResults } from "./serperSearch.js";
import { createTtlCache, isApiCacheDisabled } from "./ttlCache.js";
import { sanitizeGroundedAnswerText } from "./answerSanitizer.js";
import { parametricRagCitationUrls } from "./parametricPresentation.js";
import { toSonarDeltaFrame } from "./aeAgentStream.js";
import {
  sanitizeRelatedQuestions,
  splitEmbeddedRelatedQuestions,
} from "./answerRelatedQuestions.js";
import {
  filterResultsToPart,
  finalizeGroundedSearchAnswer,
  isGenericApplicationUrl,
  isUnusableSourceUrl,
  rankSearchResultsForQuery,
  selectResultsForOfficialSources,
  datasheetUrlFromResult,
  } from "./groundedAnswerFinalize.js";
import {
  isRochesterPriorAnswerRecallTurn,
  isRochesterCompliancePolicyQuery,
  isBarePartNumberTurn,
  isPartIdentificationQuery,
  rochesterUserRequestedOfficialSources,
  isNearMissPartEvidenceTurn,
} from "./common/answerHelpers.js";
import {
  pendingCommerceQuantityAwaitingMpn,
  } from "./conversationEntities.js";
import {
  extractPartCandidates,
  extractRequestedCatalogPart,
  normalizePartKey,
  } from "./partNumbers.js";
import {
  isProcurementQuantityFollowUp,
  isStockOrPriceFollowUp,
  } from "./common/answerHelpers.js";
import {
  fitGroqSynthesisPayload,
  parseBudgetFromEnv,
  parseGroqCapacityError,
  shrinkGroqPayloadForCapacity,
  snippetLimitFromBudget,
  trimHistoryForGroq,
  truncateText,
} from "./groqContextBudget.js";
import {
  buildSynthesisRequestHeaders,
  formatSynthesisHttpError,
  isOpenRouterBillingError,
  normalizeOpenAiChatCompletionsUrl,
  resolveSynthesisFallback,
  normalizeOpenAiChatCompletionsPayload,
} from "./llmProviderConfig.js";
import {
  buildPartSearchQuery,
  extractLastUserQuery,
  formatTopicLabel,
  pickMessageScopeForSearch,
  resolveCompanyTopicFromMessages,
  resolveGroundedSearchQuery,
  resolveTopicHintFromMessages,
  shouldContextualizeSearchQuery,
  resolveAuthoritativeListedMpnFromThread,
  isTypoClarificationFollowUp,
  isPartIdentityConfirmationFollowUp,
} from "./conversationContext.js";

export { extractLastUserQuery };

/** One short non-streaming call to the synthesis model; resolves to the reply text. */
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
  domains = AE_DOMAINS,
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

/** Placeholder when Rochester runs commerce-only without a real Search API key. */
function isUsablePerplexitySearchApiKey(apiKey = "") {
  const k = String(apiKey || "").trim();
  return Boolean(k && k !== "rochester-commerce");
}

/**
 * Standard tier = Serper + LLM only. Same call shape as fetchPerplexitySearchResults
 * so the Rochester site-search / RAG-fallback helpers can run on Serper instead.
 */
function serperSearchAsSiteSearch({ query, apiKey, searchUrl, domains, maxResults = 10, useDomainFilter = true }) {
  return fetchSerperSearchResults({
    query,
    apiKey,
    searchUrl,
    domains: useDomainFilter && Array.isArray(domains) ? domains : [],
    maxResults,
  });
}

function clientName(clientConfig) {
  return clientConfig?.defaultSource?.title || clientConfig?.clientId || "the company";
}

/**
 * Advanced Energy keeps its tuned prompt. Every other company keeps its own
 * curated prompt and receives the same grounding discipline through
 * company-neutral rules, rather than AE's power-supply text rewritten by regex.
 */
export function groundedPromptForClient(clientConfig, { agent = false } = {}) {
  if (!clientConfig || isDatasheetRagClient(clientConfig)) {
    return agent ? resolveAeSystemPromptForAgent() : resolveAeSystemPromptForGroundedGroq();
  }
  const companyName = clientName(clientConfig);
  const domain = clientConfig.domains?.[0] || "the official website";
  const rules = agent
    ? buildAgentResearchRules({ companyName, domain, catalog: false })
    : buildGroundedSynthesisRules({
        companyName,
        domain,
        catalog: false,
        clientId: clientConfig.clientId,
      });
  return resolveSystemPrompt(clientConfig) + rules;
}

export function formatSearchResultsBlock(results = [], options = {}) {
  const clientConfig = options.clientConfig || getClientConfig();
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
function buildSearchEvidenceFallback(
  query,
  results = [],
  clientConfig = getClientConfig(),
  topicHint = ""
) {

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

function buildProSynthesisPayload(
  requestPayload = {},
  searchBlock = "",
  model = "gpt-4.1-mini",
  options = {}
) {
  const { budget = null, synthesizer = "groq" } = options;
  const clientConfig = options.clientConfig || getClientConfig();
  const incoming = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  const nonSystem = incoming.filter((m) => m && m.role !== "system");
  const system = isDatasheetRagClient(clientConfig)
    ? (synthesizer === "perplexity"
      ? resolveAeSystemPrompt()
      : resolveAeSystemPromptForGroundedGroq())
    : groundedPromptForClient(clientConfig);
  const lastUser = nonSystem[nonSystem.length - 1];
  const history = trimHistoryForGroq(nonSystem.slice(0, -1), budget || {});
  const question = lastUser ? String(lastUser.content || "").trim() : "";
  const topicHint = options.topicHint || "";
  const productListCount = options.productListCount ?? null;
  const isFollowUp = Boolean(
    options.isFollowUp &&
      (topicHint ||
        productListCount ||
        (false))
  );
  const isNarrowFollowUp = Boolean(options.isNarrowFollowUp);
  const topicLabel = formatTopicLabel(topicHint);
  let bodyInstructions;
  if (isNarrowFollowUp) {
    bodyInstructions =
      (topicLabel
        ? `Follow-up about ${topicLabel}. `
        : "Follow-up question. ") +
      "Answer ONLY what was asked — 2 to 4 short sentences, plain prose (no ## headings, no tables, no bullet lists, no design/safety/mechanical sections, no related questions, no source lists).\n" +
      "Give exact numbers from the snippets. For output power include forced-air vs convection ratings when relevant.\n";
  } else {
    const companyFollowUp = !isDatasheetRagClient(clientConfig) && options.isFollowUp;
    bodyInstructions =
      (companyFollowUp
        ? buildFollowUpInstruction(topicLabel)
        : isFollowUp && topicLabel
          ? `Follow-up about ${topicLabel}. Stay on topic.\n`
          : "") +
      (!isDatasheetRagClient(clientConfig) && topicLabel && !options.isFollowUp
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

  if (isDatasheetRagClient(clientConfig) && options.aeTurnInstructions) {
    // Turn-specific style (comparison table, troubleshooting steps, short answer)
    // placed last so it overrides the generic length guidance above.
    bodyInstructions = `${bodyInstructions}\n${options.aeTurnInstructions}\n`;
  }
  const enrichedUser = {
    role: "user",
    content: `${bodyInstructions}\n${searchBlock}\n\nQuestion: ${question}`,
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
  const catalogPromise = (Promise.resolve([]));

  if ((!keywordSearch?.fetchSearchResults)) return [];
  if (!query) return [];

  const lookup = (domains, max) => {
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

function citationsFromSearchResults(
  results = [],
  query = "",
  clientConfig = getClientConfig(),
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
  return [...new Set(companyUrls)];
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

/**
 * Stream a finalized answer to the UI line by line so the user sees it flow.
 * The text is final (validated, links fixed), so nothing changes afterwards.
 * Pace: ~120 ms per line (blank lines are instant), total capped near 6 s.
 */
async function writeProgressiveDeltas(res, text = "") {
  const lines = answerLines(text);
  const visible = lines.filter((l) => l.trim()).length || 1;
  // The answer is already complete here: the typing effect only adds wait time (a long
  // cross reference took ~7 s at 6 s total) — keep it short.
  const delayMs = Math.max(10, Math.min(60, Math.floor(1500 / visible)));
  for (const line of lines) {
    if (res.writableEnded || res.destroyed) return;
    res.write(`data: ${JSON.stringify(toSonarDeltaFrame(line))}\n\n`);
    if (line.trim()) await new Promise((r) => setTimeout(r, delayMs));
  }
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
  clientConfig = getClientConfig(),
  /**
   * Keyword search used for the datasheet CDN lookup and as a fallback when
   * the tier's own provider returns nothing about the requested part. Pro's
   * semantic search answers part numbers with "similar" catalogue entries.
   */
  keywordSearch = null,
}) {
  const useGroqSynthesis = synthesisKind !== "perplexity";
  synthesisUrl = normalizeOpenAiChatCompletionsUrl(synthesisUrl);
  const bypassSearchCache =
    Boolean(requestPayload?.skip_cache) ||
    false ||
    isApiCacheDisabled();
  const messages = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  let { userQuery, searchQuery, topicHint, isFollowUp, isNarrowFollowUp } =
    resolveGroundedSearchQuery(messages, {
      advancedEnergy: isDatasheetRagClient(clientConfig),
    });
  let rochesterConversationalAnswer = null;
  let aeTurnKind = null;
  let aeDirect = false; // AE turn answered without retrieval / synthesis
  let aeIntent = null; // LLM turn understanding (aeIntentClassifier.js)
  let millerCandidateParts = []; // Miller: catalogue-matched parts for a selection question
  let millerLead = ""; // Miller: catalogue short answer shown first (GaN / GaAs, max frequency)
  let lfNewTopicTurn = false; // Littelfuse: self-contained new question → writer sees no earlier turns
  let aeTurnInstructions = "";
  let aePolicyTurn = false; // AE support / policy question (site pages + policy PDFs)
  let aeSiteKind = ""; // aeSiteQuestionKind: "policy" | "overview" | ""
  let aeFinderResult = null; // AE product recommendation (aeProductFinder.js)
  let aeExactXref = null; // cross reference of a part that is itself a current AE product
  let aeCompetitorSl = null; // competitor cross reference shortlist (aeCompetitorXref.js, light path)
  let aeProductPageHits = []; // AE product pages of the named products (official evidence)
  let aeCatalogFactsBlock = ""; // aeCatalogFacts.js block (also grounding evidence)
  // AE_CONVERSATION_RULES=0 disables the zero-LLM greeting / goodbye / document rules.
  if (isDatasheetRagClient(clientConfig) && !/^(0|false|off|no)$/i.test(String(process.env.AE_CONVERSATION_RULES ?? "1").trim())) {
    // "yes" / "ok" answering the assistant's clarifying question → answer the user's
    // original question in full (it was answered with "You're welcome!").
    const confirmedQuestion = questionConfirmedByAffirmation(userQuery, messages);
    if (confirmedQuestion) {
      console.info("[AE turn] affirmation after clarification → " + JSON.stringify(confirmedQuestion.slice(0, 160)));
      userQuery = `${confirmedQuestion} (answer every part of this question)`;
      searchQuery = confirmedQuestion;
      isNarrowFollowUp = false;
    }
    // Greetings / thanks / document-link requests: answered without retrieval
    // or synthesis (no 25 s RAG round trip, no unrelated "Official sources").
    let aeTurn = classifyAeUserTurn(userQuery, messages);
    if (currentRagProfile().id === "littelfuse" && (aeTurn.kind === "document_request" || aeTurn.kind === "none")) {
      const lfDoc = await answerLittelfuseDocumentTurn({ userQuery, messages }).catch((err) => {
        console.warn("[Littelfuse docs] document turn failed:", err?.message || err);
        return null;
      });
      if (lfDoc?.reply) aeTurn = { kind: lfDoc.kind, reply: lfDoc.reply, skipRetrieval: true };
    }
    aeTurnKind = aeTurn.kind;
    if (aeTurn.skipRetrieval) {
      aeDirect = true;
      rochesterConversationalAnswer = aeTurn.reply;
      topicHint = "";
      isFollowUp = false;
      isNarrowFollowUp = false;
      searchQuery = userQuery;
    }
  }
  // Stock / price / lead time: datasheets have no inventory, so answer from the
  // live distributor APIs (aeStockLookup.js) instead of Milvus RAG.
  if (isDatasheetRagClient(clientConfig) && !rochesterConversationalAnswer) {
    const stockTurn = await answerAeStockTurn(userQuery, messages);
    if (stockTurn?.reply) {
      aeDirect = true;
      aeTurnKind = "live_stock";
      rochesterConversationalAnswer = stockTurn.reply;
      topicHint = "";
      isFollowUp = false;
      isNarrowFollowUp = false;
      searchQuery = userQuery;
      console.info("[AE stock] " + JSON.stringify({ query: String(userQuery).slice(0, 120), part: stockTurn.partNumber }));
    }
  }
  // Replacement / EOL / cross-reference turn naming a model of AE's End-of-Life
  // Product Support database: answered from that table (aeEolLookup.js), no LLM —
  // "Cross reference: F1109" said "replacement not named" although AE lists 2505A.
  if (isDatasheetRagClient(clientConfig) && !rochesterConversationalAnswer) {
    // Competitor turn: userQuery is the server's rewritten request with the competitor's specs
    // ("… power convection w: 120 …") — "120" matched an EOL model and replaced the cross
    // reference (TDK-Lambda CUS150M-12). Look up only the part the user named.
    const competitorPart = requestPayload?.ae_competitor?.part || "";
    const eolTurn = answerAeEolTurn(competitorPart ? `Cross reference: ${competitorPart}` : userQuery, { toolMode: requestPayload?.tool_mode || "" });
    if (eolTurn?.reply) {
      aeDirect = true;
      aeTurnKind = "eol_cross_reference";
      rochesterConversationalAnswer = eolTurn.reply;
      topicHint = "";
      isFollowUp = false;
      isNarrowFollowUp = false;
      searchQuery = userQuery;
      console.info("[AE EOL] " + JSON.stringify({ query: String(userQuery).slice(0, 120), models: eolTurn.records.map((r) => `${r.model}→${r.replacement || "none"}`), class: eolTurn.classification }));
    }
  }
  // Cross reference of a COMPETITOR part (aeCompetitorXref.js): the middleware already ran ONE
  // Perplexity Search API call + ONE extraction call (requestPayload.ae_competitor). Here the AE
  // catalogue is filtered in code (category → input → cooling → voltage → power, datasheet regex
  // hints from Milvus) and the normal RAG writer answers from the shortlisted datasheets.
  if (isDatasheetRagClient(clientConfig) && !rochesterConversationalAnswer && currentRagProfile().id === "ae" && searchMode === "pro" && requestPayload?.ae_competitor?.fields) {
    try {
      aeCompetitorSl = await aeCompetitorShortlist(requestPayload.ae_competitor);
      if (aeCompetitorSl) {
        aeTurnKind = "competitor_cross_reference";
        console.info(
          "[AE competitor xref] " +
            JSON.stringify({
              part: requestPayload.ae_competitor.part,
              category: aeCompetitorSl.ctx.cat,
              input: aeCompetitorSl.ctx.inType,
              cooling: aeCompetitorSl.ctx.cooling,
              watts: aeCompetitorSl.ctx.watts,
              volts: aeCompetitorSl.comp.fields.output_v?.v ?? null,
              shortlist: aeCompetitorSl.cands.map((c) => `${c.page.name}:${c.status}`),
            })
        );
      }
    } catch (err) {
      console.warn("[AE competitor xref] shortlist failed:", err?.message || err);
    }
  }
  // AE and every other datasheet-RAG client (Miller MMIC …) share this path;
  // brand / Milvus target / mapping come from the request's RAG profile.
  const advancedEnergy = isDatasheetRagClient(clientConfig);
  const pendingQtyForNamedMpn = pendingCommerceQuantityAwaitingMpn(messages, userQuery);
  const threadUserParts = ([]);
  // AE stage 2: one LLM call resolves intent, products and the standalone
  // query (it replaces the follow-up contextualizer below for AE turns).
  // Competitor cross reference: the shortlist, the evidence and the writer structure are
  // already fixed — the classifier's ~3 s call changed nothing in that answer.
  if (advancedEnergy && !rochesterConversationalAnswer && !aeCompetitorSl && aeIntentClassifierEnabled()) {
    aeIntent = await classifyAeTurnWithLlm({
      userQuery,
      messages,
      callChat: (payload) =>
        callSynthesisJsonOnce({
          synthesisUrl,
          synthesisApiKey,
          synthesisModel,
          payload,
          timeoutMs: Number(process.env.AE_INTENT_TIMEOUT_MS || 8_000),
        }),
    });
    // Littelfuse: a product category ("automotive fuse", "PTC resettable fuse") is not
    // a product — as one it scoped retrieval to a few documents and switched off the
    // datasheet-worded search. Keep only code-like names (EV1K, TMOV, HV PDU, SMBJ24A).
    if (aeIntent && currentRagProfile().id === "littelfuse" && Array.isArray(aeIntent.products)) {
      const isCodeLike = (p) => {
        const tokens = String(p || "").trim().split(/\s+/).filter(Boolean);
        return tokens.length > 0 && tokens.every((t) => /\d/.test(t) || /^[A-Z][A-Z0-9\-/#.+®™]*$/.test(t));
      };
      let kept = aeIntent.products.filter(isCodeLike);
      // Topic change in the same session: "I need a high-voltage fuse for a 400 V EV
      // battery disconnect" kept JLLS / JLLN from the previous topic and searched only
      // the JLLS datasheet (300 V DC). Earlier products stay only when the latest
      // message names them or points back to them.
      if (kept.length) {
        const latest = String(userQuery || "");
        const latestKey = latest.toLowerCase().replace(/[^a-z0-9]/g, "");
        const named = kept.filter((p) => {
          const k = String(p).toLowerCase().replace(/[^a-z0-9]/g, "");
          return k.length >= 2 && latestKey.includes(k);
        });
        const pointsBack =
          /\b(?:it|its|it's|this|that|these|those|they|them|their|above|same|mentioned|recommended|suggested|listed|previous|earlier|former|latter|either|both|one|ones)\b|\byou\s+(?:said|gave|named|mentioned|suggested|recommended|listed)\b/i.test(latest);
        if (!named.length && !pointsBack) kept = [];
      }
      if (kept.length !== aeIntent.products.length) aeIntent = { ...aeIntent, products: kept };
    }
    // Category search only for open category / application questions ("which product
    // categories should I prioritize", "how do I protect a 48 V pack") — "suggest a
    // 600 W TVS diode for 24 V lines" is one product type and keeps the selection table.
    if (aeIntent?.searchFacets?.length) {
      const q = String(aeIntent.standaloneQuery || userQuery);
      const categoryAsk =
        /\b(?:product\s+)?categor(?:y|ies)\b|\b(?:types?|kinds?|families)\s+of\b|\bprioriti[sz]e\b|\bhow\s+(?:do|should|can|would)\s+(?:i|we)\s+protect\b|\bwhat\s+(?:circuit[-\s]+)?protection\b|\bwhich\s+(?:littelfuse\s+)?(?:products|components|devices|solutions)\b|\bwhat\s+(?:littelfuse\s+)?(?:products|components|devices|solutions)\b|\bprotection\s+(?:strategy|scheme|approach|architecture|layers?)\b|\b(?:components?|products?|devices?|solutions?)\b[^?]{0,40}\b(?:recommended|suitable|relevant|used|needed|required)\s+(?:for|in|at)\b|\b(?:list|identify|map)\b[^?]{0,40}\b(?:families|products|categories|components|technologies)\b|\b(?:product\s+)?families\b|\btechnologies\b[^?]{0,30}\b(?:relevant|used|suitable)\b/i.test(q);
      if (!categoryAsk) aeIntent = { ...aeIntent, searchFacets: [] };
    }
    console.info("[AE intent] " + JSON.stringify({ query: String(userQuery).slice(0, 120), intent: aeIntent }));
    // Littelfuse: datasheet / "is this correct?" turns resolve every part by its exact
    // part number in the datasheet text (prefix matching sent V271BA60 to the V2 switch).
    let lfDocTurn = null;
    if (currentRagProfile().id === "littelfuse") {
      lfDocTurn = await answerLittelfuseDocumentTurn({ userQuery, messages, intent: aeIntent }).catch((err) => {
        console.warn("[Littelfuse docs] document turn failed:", err?.message || err);
        return null;
      });
      // Every series the user names is missing from the index → say so (no invented specs).
      // Only on the Milvus tiers: Standard answers from web search (Serper), so
      // "not in the indexed datasheets" is no reason to stop it there.
      if (!lfDocTurn && aeIntent?.intent !== "conversational" && resolveAeRetrievalMode(requestPayload) === "milvus_rag") {
        lfDocTurn = await answerLittelfuseUnknownSeries({ userQuery, intent: aeIntent, messages }).catch((err) => {
          console.warn("[Littelfuse docs] unknown-series check failed:", err?.message || err);
          return null;
        });
      }
    }
    // Support / policy / overview questions are answered, never bounced back with a
    // clarifying question ("What hours does support run (24x5)?" → "Are you asking …?").
    if (aeIntent?.intent === "clarification_needed" && currentRagProfile().id === "ae" && aeSiteQuestionKind(userQuery, { ...aeIntent, intent: "other" })) {
      aeIntent = { ...aeIntent, intent: "other", clarificationQuestion: "" };
    }
    const routed = lfDocTurn || routeAeIntent(aeIntent, userQuery, messages);
    if (routed?.reply) {
      aeDirect = true;
      aeTurnKind = routed.kind;
      rochesterConversationalAnswer = routed.reply;
      topicHint = "";
      isFollowUp = false;
      isNarrowFollowUp = false;
      searchQuery = userQuery;
    } else if (aeIntent) {
      // Littelfuse: a new self-contained selection question ("okay now suggest a
      // capacitor with 3–6 %, 10–20 µF, 440 V") is a NEW topic even after related
      // turns — the writer framed it with the previous exact-match answer.
      if (currentRagProfile().id === "littelfuse" && isSelfContainedLfQuestion(userQuery, aeIntent)) {
        aeIntent.isFollowUp = false;
        isFollowUp = false;
        lfNewTopicTurn = true;
      }
      aeTurnKind = aeIntent.isFollowUp ? `follow_up:${aeIntent.intent}` : aeIntent.intent;
      if (aeIntent.standaloneQuery) searchQuery = aeIntent.standaloneQuery;
      if (!topicHint && aeIntent.products[0]) topicHint = aeIntent.products[0];
      if (aeIntent.isFollowUp) isFollowUp = true;
      aeTurnInstructions = aeTurnStyleInstructions(aeIntent);
      isNarrowFollowUp = false;
    }
  }
  // Catalogue facts (series identity, unknown series, catalogue overview, contact details).
  if (advancedEnergy && !rochesterConversationalAnswer && process.env.AE_CATALOG_FACTS !== "0") {
    try {
      const facts = buildCatalogFacts({ question: searchQuery || userQuery, intent: aeIntent });
      if (facts.unknownReply) {
        aeDirect = true;
        aeTurnKind = "unknown_series";
        rochesterConversationalAnswer = facts.unknownReply;
        topicHint = "";
        searchQuery = userQuery;
      } else if (facts.block) {
        aeCatalogFactsBlock = facts.block;
        aeTurnInstructions =`${aeTurnInstructions || ""}\n${facts.block}\n`.trim();
      }
      if (facts.known.length || facts.unknown.length) {
        console.info("[AE catalog facts] " + JSON.stringify({ known: facts.known, unknown: facts.unknown, direct: Boolean(facts.unknownReply) }));
      }
    } catch (err) {
      console.warn("[AE catalog facts] skipped:", err?.message || err);
    }
  }
  // Competitor cross reference: binding shortlist + rules for the writer (after the style
  // instructions above, which replace aeTurnInstructions).
  // The cross-reference structure replaces the classifier's style instructions (they asked
  // for a spec-summary layout: "the datasheet gives the following Type …").
  if (aeCompetitorSl) aeTurnInstructions = competitorWriterBlock(aeCompetitorSl);
  // AE product recommendation: requirements → catalogue candidates of the asked
  // category → datasheet verification (aeProductFinder.js). The ranking is binding for
  // the writer, the evidence is the candidates' own datasheets, and the server's
  // verdict + requirement table is put above the answer.
  if (
    advancedEnergy &&
    currentRagProfile().id === "ae" &&
    !rochesterConversationalAnswer &&
    !aeFinderResult &&
    !aeCompetitorSl &&
    // a cross-reference turn whose competitor lookup failed is still a cross reference —
    // the finder answered "Full match: CSU1300AP" for LDA150W-12-R
    requestPayload?.tool_mode !== "cross_reference" &&
    isAeRecommendationTurn(userQuery, aeIntent, requestPayload?.tool_mode || "")
  ) {
    try {
      const finderQuery = aeIntent?.standaloneQuery && aeIntent.isFollowUp ? aeIntent.standaloneQuery : userQuery;
      const found = await findAeProducts(finderQuery);
      if (found?.ranked?.length) {
        aeFinderResult = found;
        aeTurnInstructions = `${aeTurnInstructions || ""}\n${aeFinderWriterBlock(found)}`.trim();
        console.info(
          "[AE finder] " +
            JSON.stringify({
              query: String(finderQuery).slice(0, 140),
              category: found.req.category?.key || null,
              best: found.best ? found.best.page.seriesTitle : null,
              full: found.full.map((c) => c.page.seriesTitle),
              ranked: found.ranked.map((c) => `${c.page.seriesTitle}:${c.met}/${c.checks.length}`),
            })
        );
      }
    } catch (err) {
      console.warn("[AE finder] skipped:", err?.message || err);
    }
  }
  // AE support / policy question (warranty, RMA, T&C, quality, ISO …): evidence is the
  // crawled advancedenergy.com pages + policy PDFs, not datasheets — writer rules for them.
  // Overview / theory question with no model ("what types of power supplies", "how does
  // AE support medical design"): category / application / series pages first.
  if (advancedEnergy && currentRagProfile().id === "ae" && !rochesterConversationalAnswer && !aeFinderResult && !aeCompetitorSl) {
    const kindQuery = aeIntent?.isFollowUp && aeIntent?.standaloneQuery ? aeIntent.standaloneQuery : userQuery;
    aeSiteKind = aeSiteQuestionKind(kindQuery, aeIntent);
  }
  // The classifier's style block is a SPECIFICATION layout ("exact value … ## Key details
  // … What this means for your design") — wrong for a site turn: replaced, catalogue
  // facts (contact details …) kept.
  if (aeSiteKind === "policy") {
    aeTurnInstructions = `${aeCatalogFactsBlock || ""}\n${AE_POLICY_TURN_INSTRUCTIONS}\n${AE_SITE_PRESENTATION}`.trim();
    aePolicyTurn = true;
  } else if (aeSiteKind === "overview") {
    aeTurnInstructions = `${aeCatalogFactsBlock || ""}\n${AE_OVERVIEW_TURN_INSTRUCTIONS}\n${AE_SITE_PRESENTATION}`.trim();
  }
  // AE product pages are official sources too (aeProductPages.js): the named products'
  // pages join the evidence, and a cross reference of a part that IS a current AE
  // product gets a server header ("Drop-in / exact current AE product match").
  if (advancedEnergy && currentRagProfile().id === "ae" && !rochesterConversationalAnswer && !aePolicyTurn) {
    try {
      aeExactXref = aeExactCrossReference(userQuery, { toolMode: requestPayload?.tool_mode || "", products: aeIntent?.products || [] });
      aeProductPageHits = productPagesForTurn(searchQuery || userQuery, aeIntent?.products || []);
      if (aeExactXref) aeTurnInstructions = `${aeTurnInstructions || ""}\n${aeExactXref.instructions}`.trim();
      else if (aeProductPageHits.length) aeTurnInstructions = `${aeTurnInstructions || ""}\n${AE_OFFICIAL_SOURCES_RULES}`.trim();
      if (aeProductPageHits.length || aeExactXref) {
        console.info("[AE product pages] " + JSON.stringify({ query: String(userQuery).slice(0, 120), pages: aeProductPageHits.map((h) => `${h.page.name}:${h.page.status}`), exactCrossRef: aeExactXref?.label || null }));
      }
    } catch (err) {
      console.warn("[AE product pages] skipped:", err?.message || err);
    }
  }
  // AE questions ABOUT documents ("what documentation is available for X", "what does the
  // X datasheet cover"): the product's official document library from the crawler mapping
  // (title, type, date, size, link) — the answer was a bare "not found" link reply.
  if (advancedEnergy && currentRagProfile().id === "ae" && !rochesterConversationalAnswer && isAeDocumentContentQuestion(userQuery)) {
    try {
      const names = [...new Set([...(aeIntent?.products || []), aeRequestedSeries(userQuery)].filter(Boolean))].slice(0, 3);
      const lines = [];
      for (const name of names) {
        const seen = new Set();
        const docs = aeDocumentsForModel(name).docs.filter((d) => d.datasheetUrl && !/[㐀-鿿]/.test(d.documentTitle || "") && (seen.has(d.datasheetUrl) ? false : seen.add(d.datasheetUrl)));
        if (!docs.length) continue;
        lines.push(`${name}:`);
        for (const d of docs.slice(0, 12)) {
          lines.push(`- ${d.documentTitle || d.series} — ${d.documentType || d.typeKey}${d.documentDate ? ` — ${d.documentDate}` : ""}${d.documentSize ? ` — ${d.documentSize}` : ""} — ${d.datasheetUrl}`);
        }
        const page = docs.find((d) => d.productUrl)?.productUrl;
        if (page) lines.push(`- Product page: ${page}`);
      }
      if (lines.length) {
        aeTurnInstructions = `${aeTurnInstructions || ""}\nOFFICIAL DOCUMENT LIBRARY (advancedenergy.com, English documents of the asked products):\n${lines.join("\n")}\nDOCUMENT QUESTION: list every document above by title, type, date and size with its link, and say what each one covers using the numbered sources (sections / pages they show). For "what does X cover / what is in X", summarise that document's sections from the sources, grouped (electrical, mechanical, ordering, communication …). Manuals or documents not in this list may be gated on the product page — say so rather than inventing them.`.trim();
        console.info("[AE documents] " + JSON.stringify({ query: String(userQuery).slice(0, 120), products: names, lines: lines.length }));
      }
    } catch (err) {
      console.warn("[AE documents] skipped:", err?.message || err);
    }
  }
  // Miller MMIC: requirement matching against the millermmic.com catalogue, part identity
  // (driver vs power amplifier), category overview, GaN / GaAs summary.
  if (advancedEnergy && !rochesterConversationalAnswer && currentRagProfile().id === "miller" && process.env.MILLER_CATALOG === "1") {
    try {
      const mc = buildMillerCatalogBlock({ question: searchQuery || userQuery, userQuery, messages });
      if (mc.block) {
        aeCatalogFactsBlock = `${aeCatalogFactsBlock ? `${aeCatalogFactsBlock}\n` : ""}${mc.block}`;
        aeTurnInstructions = `${aeTurnInstructions || ""}\n${mc.block}\n`.trim();
        millerCandidateParts = mc.candidates.map((p) => p.pn);
        millerLead = mc.lead || "";
        // The turn classifier guessed a part the user never named ("6-bit phase shifter
        // 8–12 GHz" → MM6021T, a 14–18 GHz part) and retrieval filtered on it. For a
        // selection turn without a typed part number, the catalogue candidates decide.
        if (millerCandidateParts.length && aeIntent?.products?.length && !millerPartsIn(userQuery).length) {
          const guessed = aeIntent.products;
          aeIntent.products = [];
          if (guessed.includes(topicHint)) topicHint = "";
          // the writer instructions and the standalone query were built with the guess
          aeTurnInstructions = `${aeTurnStyleInstructions(aeIntent) || ""}\n${aeCatalogFactsBlock}\n`.trim();
          if (guessed.some((g) => new RegExp(`\\b${String(g).replace(/[^A-Za-z0-9]/g, "")}\\b`, "i").test(String(searchQuery || "")))) searchQuery = userQuery;
          console.info("[Miller catalogue] dropped classifier products " + JSON.stringify(guessed));
        }
        console.info("[Miller catalogue] " + JSON.stringify({ query: String(userQuery).slice(0, 100), recommended: mc.recommended.map((p) => p.pn), candidates: millerCandidateParts }));
      }
    } catch (err) {
      console.warn("[Miller catalogue] skipped:", err?.message || err);
    }
  }
  if (
    !rochesterConversationalAnswer &&
    !(advancedEnergy && aeIntent) &&
    shouldContextualizeSearchQuery(userQuery, {
      isFollowUp,
      isNarrowFollowUp,
      advancedEnergy,
      messages,
    }) &&
    true
  ) {
    searchQuery = await contextualizeFollowUpSearchQuery({
      messages,
      userQuery,
      searchQuery,
      synthesisUrl,
      synthesisApiKey,
      synthesisModel,
    });
    const contextualPart = extractPartCandidates(searchQuery, { max: 1 })[0];
    const userPartKeys = new Set(threadUserParts.map((p) => normalizePartKey(p)));
    if (contextualPart && userPartKeys.size && !userPartKeys.has(normalizePartKey(contextualPart))) {
      const anchor =
        resolveAuthoritativeListedMpnFromThread(messages, userQuery) || threadUserParts.at(-1);
      if (anchor) searchQuery = buildPartSearchQuery(userQuery, anchor);
    }
    if (contextualPart && !isRochesterPriorAnswerRecallTurn(userQuery)) {
      const commerceFollowUp =
        rochesterQueryRequestsCommerce(userQuery) ||
        isStockOrPriceFollowUp(userQuery) ||
        isProcurementQuantityFollowUp(userQuery);
      if (commerceFollowUp && ((topicHint))) {
        topicHint = (topicHint);
      } else if (!topicHint) {
        topicHint = contextualPart;
      } else if (!commerceFollowUp) {
        topicHint = contextualPart;
      }
    } else if (!topicHint) {
      const scope = pickMessageScopeForSearch(messages, userQuery, { advancedEnergy });
      topicHint = advancedEnergy
        ? resolveTopicHintFromMessages(scope)
        : resolveCompanyTopicFromMessages(scope);
    }
    if (!isFollowUp && topicHint) isFollowUp = true;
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
  if (advancedEnergy && resolveAeRetrievalMode(requestPayload) === "milvus_rag") {
    // AE "RAG Milvus" (like Rochester): answers come only from the AE datasheet
    // RAG in Milvus — no web search provider / API key involved.
    siteSearchFetch = async () => [];
  }

  const rochesterThreadFollowUp = Boolean(isFollowUp || isNarrowFollowUp);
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

  // Advanced Energy: datasheet chunks from the AE Milvus collection, fetched in
  // parallel with the web search and placed FIRST in the evidence list.
  const aeRetrievalMode = advancedEnergy ? resolveAeRetrievalMode(requestPayload) : null;
  // Selection turn without a part ("need an LNA for a 60 GHz link that covers 45-90 GHz,
  // which product fits?"): the raw question's filler words pulled attenuator / plot
  // chunks; the classifier's datasheet-worded query ("Low Noise Amplifier LNA 45 - 90 GHz")
  // ranks the matching part's Features page first. Profiles: AE_RETRIEVAL_REWRITE_PROFILES.
  const rewriteProfiles = String(process.env.AE_RETRIEVAL_REWRITE_PROFILES ?? "miller").split(/[\s,]+/).filter(Boolean);
  const aeMilvusQuery =
    advancedEnergy && aeIntent?.retrievalQuery && !(aeIntent.products || []).length && rewriteProfiles.includes(currentRagProfile().id)
      ? aeIntent.retrievalQuery
      : advancedEnergy && currentRagProfile().id === "littelfuse"
        ? // Littelfuse: the history-prefixed search query ("AT500 Can you identify …
          // Littelfuse official datasheet specifications") guessed a series from the
          // thread. The classifier's self-contained question resolves references with
          // the real product names; without a classifier result, the user's own words.
          (aeIntent?.standaloneQuery && aeIntent.isFollowUp ? aeIntent.standaloneQuery : userQuery) || searchQuery
        : searchQuery || userQuery;
  if (aeMilvusQuery !== (searchQuery || userQuery)) console.info("[AE retrieval query] " + JSON.stringify({ query: String(userQuery).slice(0, 120), retrieval: aeMilvusQuery }));
  // Littelfuse Pro, resource questions (application notes, white papers, guides,
  // fundamentals, TechPoint, support): the Milvus index holds product datasheets
  // only, so a littelfuse.com-only Perplexity search runs next to it (stop-gap until
  // those documents are ingested; LF_RESOURCE_WEB_SEARCH=0 turns it off).
  const lfResourceQuery = String(aeIntent?.standaloneQuery || userQuery || "");
  const lfResourceTurn =
    advancedEnergy &&
    currentRagProfile().id === "littelfuse" &&
    searchMode === "pro" &&
    aeRetrievalMode === "milvus_rag" &&
    !rochesterConversationalAnswer &&
    !/^(0|false|off|no)$/i.test(String(process.env.LF_RESOURCE_WEB_SEARCH ?? "").trim()) &&
    isUsablePerplexitySearchApiKey(rochesterSiteSearchKey) &&
    LF_RESOURCE_QUESTION_RE.test(lfResourceQuery);
  const lfResourceLookup = lfResourceTurn
    ? fetchPerplexitySearchResults({
        query: `Littelfuse ${lfResourceQuery.replace(/\bLittelfuse('s)?\b/gi, "").replace(/\s+/g, " ").trim()}`.slice(0, 300),
        apiKey: rochesterSiteSearchKey,
        searchUrl: "https://api.perplexity.ai/search",
        domains: ["littelfuse.com"],
        maxResults: 8,
      })
        .then((rows) =>
          (rows || [])
            .filter((r) => {
              const u = String(r?.url || "");
              // live littelfuse.com pages only — no legacy /media links, no archive copies
              return /^https?:\/\/(?:www\.)?littelfuse\.com\//i.test(u) && !/littelfuse\.com\/media\?/i.test(u) && String(r?.snippet || r?.content || "").trim();
            })
            .slice(0, 6)
            .map((r) => ({
              // "www.littelfuse.com › bessRenewable Energy | … - Littelfuse" → "Renewable Energy | …"
              title: `${
                String(r.title || "Littelfuse page")
                  .replace(/^(?:https?:\/\/)?(?:www\.)?littelfuse\.com(?:\s*›\s*[a-z0-9-]*)*(?=[A-Z\s]|$)/, "")
                  .replace(/^\s*\[?PDF\]?\s+/i, "")
                  .replace(/\s*[|–-]\s*Littelfuse\s*$/i, "")
                  .replace(/\s*\|\s*Littelfuse.*$/i, "")
                  .trim() || "Littelfuse page"
              } (littelfuse.com)`,
              url: r.url,
              snippet: String(r.snippet || r.content || "").trim(),
              sourceType: "web",
              lfResource: true,
            }))
        )
        .catch((err) => {
          console.warn("[Littelfuse resource search] failed:", err?.message || err);
          return [];
        })
    : Promise.resolve([]);
  let lfResourceRows = [];
  const aeMilvusLookup =
    aeRetrievalMode === "milvus_rag" && !rochesterConversationalAnswer
      ? aeFinderResult
        ? // recommendation turn: the verified candidates' own datasheets are the evidence
          aeFinderEvidence(aeFinderResult, searchQuery || userQuery)
        : shortlistAsFinderResult(aeCompetitorSl)
        ? // competitor cross reference: the shortlisted AE series' own datasheets are the evidence
          aeFinderEvidence(shortlistAsFinderResult(aeCompetitorSl), searchQuery || userQuery, { perProduct: 4, products: 4 })
        : aeIntent?.intent === "comparison" && aeIntent.products.length >= 2
        ? searchAeComparisonMilvus(aeIntent.products, searchQuery || userQuery)
        : millerCandidateParts.length && !(aeIntent?.products || []).length
          ? // Miller selection turn: the catalogue-matched parts' own datasheets are the evidence
            searchAeComparisonMilvus(millerCandidateParts.slice(0, 4), searchQuery || userQuery)
        : searchAeDatasheetsMilvus(aeMilvusQuery, {
            series: aeIntent?.products?.[0] || "",
            // Littelfuse selection turns: also search the classifier's datasheet-worded query.
            altQuery:
              (currentRagProfile().id === "littelfuse" || aeSiteKind === "overview") && !(aeIntent?.products || []).length ? aeIntent?.retrievalQuery || "" : "",
            // Littelfuse category / application questions: one search per product category.
            facetQueries:
              currentRagProfile().id === "littelfuse" && !(aeIntent?.products || []).length ? aeIntent?.searchFacets || [] : [],
            // Littelfuse resource questions: search the ingested application notes / white papers / guides first.
            resourceQuestion: currentRagProfile().id === "littelfuse" && LF_RESOURCE_QUESTION_RE.test(lfResourceQuery),
            // AE support / policy / company questions: the crawled advancedenergy.com pages
            // + policy PDFs (warranty, T&C, RMA, quality, ISO …) are searched first.
            policyQuestion: currentRagProfile().id === "ae" && aeSiteKind === "policy",
            // AE overview / theory questions: category, application and series pages first.
            overviewQuestion: currentRagProfile().id === "ae" && aeSiteKind === "overview",
          })
      : Promise.resolve(null);
  let aeMilvusOut = null;
  // Structured spec rows from each product's own datasheet / TRN (aeSpecGrounding.js),
  // in parallel with the semantic search. Products: classifier first, regex fallback.
  // Competitor cross reference: the shortlisted AE series (their whole datasheets, not
  // just the top chunks — temperature / dimensions / approvals rows were missing).
  const aeSpecProducts = aeCompetitorSl
    ? competitorSpecProducts(aeCompetitorSl)
    : advancedEnergy
    ? (aeIntent?.products?.length ? aeIntent.products : [aeRequestedSeries(searchQuery || userQuery)]).filter(Boolean)
    : [];
  const aeSpecTurn =
    aeMilvusLookup &&
    aeRetrievalMode === "milvus_rag" &&
    !rochesterConversationalAnswer &&
    aeGroundingEnabled() &&
    aeSpecProducts.length > 0 &&
    (Boolean(aeCompetitorSl) || !["pinout", "datasheet", "troubleshooting", "out_of_scope", "conversational", "clarification_needed"].includes(aeIntent?.intent));
  const aeSpecLookup = aeSpecTurn
    ? loadAeSpecRows(aeSpecProducts, aeCompetitorSl ? competitorSpecQuery(aeCompetitorSl) : searchQuery || userQuery, {
        comparison: aeIntent?.intent === "comparison" || aeSpecProducts.length > 1,
      }).catch(() => null)
    : Promise.resolve(null);
  let aeSpecOut = null;

  const documentSearch = keywordSearch || {
    fetchSearchResults: siteSearchFetch,
    apiKey: perplexityApiKey,
    searchUrl,
  };

  const catalogLookup =
    (Promise.resolve([]));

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
  let catalogResults = [];
  const requestedComparison = ({ pair: [], needsClarification: false });
  if (!rochesterConversationalAnswer) {
  try {
    {

    const siteSearch = (((async () => {
              let hits = await runSearch(searchQuery).catch((err) => {
                console.warn("[web search] failed:", err?.message || err);
                return [];
              });
              if (!hits?.length && topicHint && topicHint !== searchQuery) {
                hits = await runSearch(topicHint).catch(() => []);
              }
              return hits || [];
            })()));

    searchResults = await siteSearch;
    }
  } catch (err) {

    stopHeartbeat();
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }
  } else {
    searchResults = [];
    catalogResults = [];
  }

  // Rochester-site policy / process pages never mention the part number, so
  // the part-scoping below would drop them; they are re-added afterwards.
  const preservedSiteRows = Array.isArray(searchResults)
    ? searchResults.filter((r) => r?.rochesterSiteEvidence)
    : [];

  // A requirement search (parametric turn) is not about the part an earlier
  // answer named: scoping its candidates to that part threw away every new
  // verified match (OPA333 / OPA350 filtered out for "5962-9453402MCA").
  if (!isDatasheetRagClient(clientConfig) && topicHint && true && true) {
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
          const key = String(row.chunkId || row.id || row.url || row.title || row.snippet || "");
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
      true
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
      searchResults = onTopic.results;
    } else if (catalogResults.length) {
      const datasheetRows = searchResults.filter(
        (r) => r.sourceType === "datasheet" || r.officialTechnicalPdf
      );
      searchResults = [];
    } else {
      searchResults = onTopic.results;
    }
    }
  }

  searchResults = [...catalogResults, ...searchResults];
  if (advancedEnergy) {
    aeMilvusOut = await aeMilvusLookup;
    // Named products' AE product pages first (product-level claims: GaN, PD3.0, MOPP, Level VII, lifecycle).
    if (aeProductPageHits.length && aeRetrievalMode === "milvus_rag") {
      const pageRows = aeProductPageHits.map((h) => productPageRow(h.page));
      const have = new Set(pageRows.map((r) => r.url));
      aeMilvusOut = { ...(aeMilvusOut || {}), rows: [...pageRows, ...((aeMilvusOut?.rows || []).filter((r) => !have.has(r.url)))] };
    }
    aeSpecOut = await aeSpecLookup;
    if (aeMilvusOut?.rows?.length) searchResults = [...aeMilvusOut.rows, ...(searchResults || [])];
    // Littelfuse resource question: littelfuse.com pages first, then the datasheets.
    lfResourceRows = await lfResourceLookup;
    if (lfResourceRows.length) {
      searchResults = [...lfResourceRows, ...(searchResults || [])];
      console.info("[Littelfuse resource search] " + JSON.stringify({ query: String(userQuery).slice(0, 120), pages: lfResourceRows.map((r) => r.url) }));
    }
    // Pro fallback: no datasheet evidence in Milvus (timeout / not indexed) →
    // official advancedenergy.com pages via the Perplexity search API.
    // AE Pro is RAG-only: the search API is a fallback for cross-reference turns
    // only (policy / support pages are in Milvus now). AE_WEB_FALLBACK=all restores
    // the fallback for every AE Pro turn; other profiles keep it.
    const aeWebFallbackScope = String(process.env.AE_WEB_FALLBACK ?? "cross_reference").trim().toLowerCase();
    const aeCrossRefTurn =
      requestPayload?.tool_mode === "cross_reference" || /\bcross[-\s]?ref\w*|\b(?:equivalent|alternative|replacement|substitute)\s+(?:for|to|of)\b/i.test(String(userQuery || ""));
    const webFallbackAllowed =
      currentRagProfile().id !== "ae" ||
      (!/^(0|false|off|no)$/.test(aeWebFallbackScope) && (aeWebFallbackScope === "all" || aeCrossRefTurn));
    if (
      webFallbackAllowed &&
      aeRetrievalMode === "milvus_rag" &&
      aeMilvusLookup &&
      !aeMilvusOut?.rows?.length &&
      !rochesterConversationalAnswer &&
      perplexityApiKey &&
      !/^(x|none|rochester-commerce)$/i.test(String(perplexityApiKey)) &&
      !/^(0|false|off|no)$/i.test(String(process.env.AE_WEB_FALLBACK ?? "1").trim())
    ) {
      try {
        const fallbackRows = await fetchSearchResults({
          query: searchQuery || userQuery,
          apiKey: perplexityApiKey,
          searchUrl,
          domains: clientConfig.domains,
          maxResults: maxSearchResults,
        });
        if (fallbackRows?.length) {
          searchResults = [...fallbackRows, ...(searchResults || [])];
          aeMilvusOut = { ...(aeMilvusOut || {}), webFallback: fallbackRows.length };
        }
        console.info("[AE RAG] web fallback " + JSON.stringify({ query: String(searchQuery || userQuery).slice(0, 120), hits: fallbackRows?.length || 0 }));
      } catch (err) {
        console.warn("[AE RAG] web fallback failed:", err?.message || err);
      }
    }
  }
  if (preservedSiteRows.length) {
    const have = new Set((searchResults || []).map((r) => r?.url).filter(Boolean));
    searchResults = [...(searchResults || []), ...preservedSiteRows.filter((r) => !have.has(r.url))];
  }

  {
    // AE Milvus chunks bypass enrichment: it de-duplicates by URL, and every
    // chunk of one datasheet shares the PDF URL — 6 retrieved chunks reached
    // the writer as 1 (MINT1500 pinout answered from one chunk).
    const aeChunkRows = advancedEnergy ? (searchResults || []).filter((r) => r?.aeMilvus) : [];
    const enriched = await enrichWithDatasheets({
      results: aeChunkRows.length ? (searchResults || []).filter((r) => !r?.aeMilvus) : searchResults,
      domains: clientConfig.domains,
      documentDomains: clientConfig.documentDomains || [],
      documentDatasheets: await datasheetLookup,
      crawlLinkedPdfs: clientConfig.crawlLinkedPdfs !== false,
    });
    searchResults = aeChunkRows.length ? [...aeChunkRows, ...(enriched || [])] : enriched;
  }

  const catalogUserPart =
    extractRequestedCatalogPart(userQuery) || extractPartCandidates(userQuery, { max: 1 })[0];
  let rochesterDeterministicAnswer = "";
  if (rochesterConversationalAnswer) {
    rochesterDeterministicAnswer = rochesterConversationalAnswer;
  }
  // AE evidence guard: a technical turn with zero retrieved chunks must not be
  // answered from model memory (the "3.3 V from the -3 suffix" answer).
  if (
    !rochesterDeterministicAnswer &&
    advancedEnergy &&
    aeRetrievalMode === "milvus_rag" &&
    !aeDirect &&
    !(aeMilvusOut?.rows?.length) &&
    !aeMilvusOut?.webFallback
  ) {
    const aeProduct = aeIntent?.products?.[0] || topicHint || "";
    const technical = !aeIntent || !["other", "conversational", "out_of_scope"].includes(aeIntent.intent) || Boolean(aeProduct);
    if (technical) {
      rochesterDeterministicAnswer = buildAeNoEvidenceReply(aeProduct, { timedOut: /timeout/i.test(String(aeMilvusOut?.error || "")) });
      aeDirect = true;
      aeTurnKind = "no_evidence";
    }
  }

  // Parametric turns (incl. follow-ups such as "It needs to operate at −40 °C"
  // or "Which options have the lowest dropout?") are written by the model from
  // the parametric context; the canned template is only a fallback when the
  // model returns nothing (see after validation below).

  const configuredBudget = parseBudgetFromEnv(readEnvVar || (() => ""), initialEnv || {});
  let budget =
    isDatasheetRagClient(clientConfig)
      ? configuredBudget
      : {
          ...configuredBudget,
          maxInputChars: Math.max(configuredBudget.maxInputChars, 26_000),
          maxHistoryMessages: Math.max(configuredBudget.maxHistoryMessages, 20),
          maxAssistantChars: Math.max(configuredBudget.maxAssistantChars, 4_200),
          maxUserHistoryChars: Math.max(configuredBudget.maxUserHistoryChars, 1_200),
          maxSearchBlockChars: Math.min(configuredBudget.maxSearchBlockChars, 4_500),
          maxOutputTokens:
            (Math.min(configuredBudget.maxOutputTokens ?? 4096, 2048)),
        };
  if (aeMilvusOut?.rows?.length) {
    // Datasheet chunks are ~1.5-2k chars each; the default 5.5k search block
    // would keep only the first two or three.
    budget = {
      ...budget,
      maxInputChars: Math.max(budget.maxInputChars ?? 26_000, 44_000),
      maxSearchBlockChars: Math.max(budget.maxSearchBlockChars ?? 5_500, Number(process.env.AE_SEARCH_BLOCK_CHARS || 24_000)),
    };
  }
  const snippetCap =
    (advancedEnergy && aeMilvusOut?.rows?.length)
      ? // AE datasheet chunks are 1.5-2.5k chars: a 640-char cap cut pin / spec
        // tables after their first rows (MINT1500 J2 answered with one pin).
        Math.max(ragSnippetChars(), snippetLimitFromBudget(budget))
      : searchMode === "pro" || searchMode === "standard"
        ? Math.max(snippetLimitFromBudget(budget), 640)
        : snippetLimitFromBudget(budget);
  // Datasheets are appended after the search hits, so without ranking they are
  // the first thing the input-size trim throws away.
  let evidence = isDatasheetRagClient(clientConfig)
    ? searchResults
    : rankSearchResultsForQuery(searchResults, searchQuery || userQuery);
  // The ranker drops rows that do not mention the active part; Rochester
  // policy / process pages never do, but they are this turn's answer.
  {
    const siteRows = (searchResults || []).filter((r) => r?.rochesterSiteEvidence);
    if (siteRows.length) {
      const kept = new Set(evidence);
      evidence = [...evidence, ...siteRows.filter((r) => !kept.has(r))];
    }
  }
  // AE: structured spec rows per product go BEFORE the numbered chunks; the
  // block budget grows by their size so no retrieved chunk is trimmed for them.
  const aeSpecBlock = advancedEnergy && aeMilvusOut?.rows?.length ? formatAeSpecRowsBlock(aeSpecOut) : ""; // per-product budget inside (AE_SPEC_BLOCK_CHARS, default 20k)
  if (aeSpecBlock) {
    budget = {
      ...budget,
      maxInputChars: (budget.maxInputChars ?? 44_000) + aeSpecBlock.length,
      maxSearchBlockChars: (budget.maxSearchBlockChars ?? 24_000) + aeSpecBlock.length,
    };
  }
  const searchBlock = ["", aeSpecBlock, appendRagNumericHint(
    formatSearchResultsBlock(evidence, {
      maxSnippetChars: snippetCap,
      clientConfig,
      productListCount: null,
    }),
    null
  )].filter(Boolean).join("\n\n");
  if (advancedEnergy && /^(1|true|on|yes)$/i.test(String(process.env.AE_DEBUG || ""))) {
    console.info(
      "[AE evidence] " +
        JSON.stringify({
          searchResults: (searchResults || []).length,
          evidence: evidence.length,
          snippetCap,
          searchBlockChars: searchBlock.length,
          rows: evidence.slice(0, 10).map((r) => `${String(r.title || "").slice(0, 60)} | ${String(r.snippet || "").length}c`),
        })
    );
  }
  let accumulatedText = "";
  let lastParsedPayload = null;
  let relatedQuestionsFromStream = [];
  let isStream = false;
  // Rochester answers are always rewritten after synthesis (validation, near-miss
  // handling, verified datasheet links, sanitizing). Streaming the raw draft and
  // then swapping in display_text made every answer visibly "jump". Hold the
  // draft and replay the FINAL text progressively instead (see below).
  // AE grounded turns are checked number-by-number after synthesis (values not
  // in the evidence are removed) — same hold + progressive replay as Rochester.
  // (Only on the OpenAI-compatible writer path: it ends with display_text.)
  const aeGroundingCheck = advancedEnergy && useGroqSynthesis && !aeDirect && aeGroundingEnabled() && Boolean(aeMilvusOut?.rows?.length);
  // A recommendation turn gets the server verdict prepended after synthesis: hold it too.
  const holdClientStreamUntilFinalize = (aeGroundingCheck) || Boolean(aeFinderResult) || Boolean(aeExactXref) || Boolean(aeCompetitorSl);

  if (rochesterDeterministicAnswer) {
    stopHeartbeat();
    accumulatedText = rochesterDeterministicAnswer;
    if (!holdClientStreamUntilFinalize) {
      res.write(`data: ${JSON.stringify(toSonarDeltaFrame(accumulatedText))}\n\n`);
      // Already sent in full: the end-of-turn "!isStream" replay would send it twice.
      isStream = true;
    }
  } else {
  const synthesisMessages = Array.isArray(requestPayload.messages)
    ? ((lfNewTopicTurn
          ? requestPayload.messages.slice(-1) // new self-contained question: no earlier turns
          : requestPayload.messages))
    : requestPayload.messages;
  const synthesisRequest =
    (lfNewTopicTurn)
      ? { ...requestPayload, messages: synthesisMessages }
      : requestPayload;
  const synthesisFollowUp =
    (isFollowUp);
  let synthPayload = buildProSynthesisPayload(synthesisRequest, searchBlock, synthesisModel, {
    budget,
    aeTurnInstructions,
    synthesizer: "groq",
    topicHint:
      ((topicHint)),
    isFollowUp: synthesisFollowUp,
    isNarrowFollowUp:
      ((narrowFollowUp)),
    clientConfig,
    conversationState: null,
    datasheetRagMode: false,
    ragTheoryOnlyTurn: false,
    ragMixedTurn: false,
    ragPerplexityFallbackTurn: false,
    productListCount: null,
    conversationConstraintsText: [
      // A new self-contained part search (or a question about the listed parts) carries
      // its own requirements: the −40 °C of an earlier ARM-processor search leaked into
      // the next multiplexer and flash searches ("… with industrial temperature rating").
      (""),
      "",
      // D + F: verified MPN relationship and datasheet evidence coverage.
      (""),
    ]
      .filter(Boolean)
      .join("\n\n"),
    parametricContext: null,
    partFinderContext: null,
    ragPolicyTurn: false,
    turnInterpretation: null,
  });
  if (useGroqSynthesis) {
    synthPayload = fitGroqSynthesisPayload(synthPayload, budget);
    const maxOut = budget.maxOutputTokens ?? 4096;
    const cap =
      (narrowFollowUp)
        ? Math.min(384, maxOut)
        : maxOut;
    synthPayload.max_tokens = Math.max(synthPayload.max_tokens || 4096, cap);
  }

  let pRes;
  const synthesisFallback = resolveSynthesisFallback(readEnvVar, initialEnv);
  const postSynthesis = (url, apiKey, payload) =>
    fetch(url, {
      method: "POST",
      headers: buildSynthesisRequestHeaders(apiKey, url),
      body: JSON.stringify(
        normalizeOpenAiChatCompletionsPayload(payload, { chatUrl: url, model: payload?.model })
      ),
      signal: AbortSignal.timeout(120_000),
    });

  try {
    pRes = await postSynthesis(synthesisUrl, synthesisApiKey, synthPayload);
  } catch (err) {
    stopHeartbeat();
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

  if (useGroqSynthesis) {
    accumulatedText = sanitizeGroundedAnswerText(accumulatedText, {
      parametricResearch: false,
      comparisonSummary: false,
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
  }

  let related = sanitizeRelatedQuestions(relatedQuestionsFromStream);
  if (!related.length && accumulatedText) {
    const split = splitEmbeddedRelatedQuestions(accumulatedText);
    related = sanitizeRelatedQuestions(split.questions);
  }

  // AE greeting / thanks / document-link replies are final as written: no
  // grounded finalize (it appended a second "## Datasheet" block and proxy links).
  const aeDirectReply = advancedEnergy && aeDirect;
  if (useGroqSynthesis && !aeDirectReply && true && !isRochesterCompliancePolicyQuery(userQuery)) {
    const typoSuffixTurn = isTypoClarificationFollowUp(userQuery);
    const partIdentityConfirmTurn = isPartIdentityConfirmationFollowUp(userQuery, messages);
    const barePartNarrativeTurn =
      isBarePartNumberTurn(userQuery) || isPartIdentificationQuery(userQuery);
    const reqPartNearMiss =
      extractRequestedCatalogPart(userQuery) ||
      extractPartCandidates(userQuery, { max: 1 })[0] ||
      topicHint;
    const nearMissTurn =
      (isNearMissPartEvidenceTurn(searchResults, reqPartNearMiss));
    const wantOfficialSources = rochesterUserRequestedOfficialSources(userQuery, topicHint);
    accumulatedText = finalizeGroundedSearchAnswer(accumulatedText, searchResults, {
      relatedQuestions: related,
      query: searchQuery || userQuery,
      // AE Milvus rows are already MPN-filtered by retrieval; re-filtering them by
      // the exact model string ("CSV2000BP-3" vs chunk title "CSV datasheet")
      // emptied Official sources on follow-ups.
      topicHint: (advancedEnergy && aeMilvusOut?.rows?.length) ? "" : topicHint,
      // Part finder answers ARE a table of several parts: never trim them as a narrow follow-up.
      // Policy / sourcing follow-ups ("Would the replacement work without redesigning our
      // board?") were condensed to 520 characters: the caveat paragraph was cut mid-word
      // ("… detailed fe…") and bullet lists were dropped.
      narrowFollowUp:
        narrowFollowUp &&
        true &&
        !advancedEnergy &&
        true &&
        true &&
        !(rochesterSiteRowsForSources || []).length,
      commerceProseTurn: false,
      datasheetOnly: false,
      priorAnswerRecall: isRochesterPriorAnswerRecallTurn(userQuery),
      typoSuffixTurn,
      nearMissTurn,
      barePartNarrativeTurn,
      policyInformationalTurn: false,
      pruneHollowDatasheet: false,
      skipDatasheetInject: Boolean(rochesterConversationalAnswer),
      conversationalTurn: Boolean(rochesterConversationalAnswer),
      messages,
      companyName: clientName(clientConfig),
      parametricResearch: isRochesterParametricEngineeringQuery(userQuery),
      omitOfficialSources: false,
      partIdentityConfirmTurn,
      enforceVerifiedPdfLinks: false,
    });
  }

  // AE numeric grounding: every spec value must be in the evidence the writer
  // saw; comparison-table cells must be in THAT product's evidence.
  if (aeGroundingCheck && String(accumulatedText || "").trim()) {
    // Miller discovery turns name no product up front; check each candidate
    // part's table row against THAT part's own datasheet chunks.
    const groundingProducts =
      currentRagProfile().id === "miller" && !aeSpecProducts.length
        ? [...new Set((aeMilvusOut?.rows || []).map((r) => r.series).filter(Boolean))].slice(0, 8)
        : aeSpecProducts;
    const grounded = verifyAeAnswerGrounding(accumulatedText, {
      // Catalogue facts (contact details, series identity) are evidence too.
      evidenceText: [searchBlock, aeCatalogFactsBlock, competitorEvidenceText(aeCompetitorSl)].filter(Boolean).join("\n"),
      trustedText: competitorEvidenceText(aeCompetitorSl),
      rows: aeMilvusOut?.rows || [],
      products: groundingProducts,
      specByProduct: aeSpecOut?.products || null,
      question: aeCompetitorSl ? "" : userQuery, // competitor turns: the rewritten query lists the COMPETITOR specs, not asked conditions
      undocumentedFeature: aeSpecRowsMissing(aeSpecOut),
    });
    if (grounded.text !== accumulatedText) {
      console.info("[AE grounding] " + JSON.stringify({ query: String(userQuery).slice(0, 120), removed: grounded.removed.slice(0, 12) }));
      accumulatedText = grounded.text;
    }
  }
  // Miller: the catalogue short answer goes first (the writer contradicted it before).
  if (millerLead && !aeDirect && String(accumulatedText || "").trim()) {
    accumulatedText = `**Short answer (millermmic.com catalogue):** ${millerLead}

${accumulatedText}`;
  }
  // Littelfuse selection tables: a row marked "Yes" must show every asked value.
  if (advancedEnergy && !aeDirect && currentRagProfile().id === "littelfuse" && String(accumulatedText || "").trim()) {
    try {
      const checked = applyLittelfuseRequirementCheck(accumulatedText, userQuery);
      if (checked.changed.length) {
        console.info("[Littelfuse requirement check] " + JSON.stringify({ query: String(userQuery).slice(0, 120), changed: checked.changed }));
        accumulatedText = checked.text;
      }
      // Each "Yes" part against its own datasheet row (made-up / mis-named parts).
      const rowChecked = await verifyLittelfuseSelectionRows(accumulatedText, userQuery, { target: currentRagProfile().milvusTarget });
      if (rowChecked.changed.length) {
        console.info("[Littelfuse row check] " + JSON.stringify({ query: String(userQuery).slice(0, 120), changed: rowChecked.changed }));
        accumulatedText = rowChecked.text;
      }
      // Parts that failed the check: rewrite the answer into one coherent reply
      // (only parts that fit; near misses named once with the reason). Fallback:
      // drop the failed rows. Never a pasted correction note.
      const failedParts = [...checked.changed, ...rowChecked.changed];
      if (failedParts.length) {
        const checkAgain = async (text) => {
          const a = applyLittelfuseRequirementCheck(text, userQuery);
          const b = await verifyLittelfuseSelectionRows(a.text, userQuery, { target: currentRagProfile().milvusTarget });
          return { text: b.text, changed: [...a.changed, ...b.changed] };
        };
        let revised = null;
        try {
          revised = await reviseLittelfuseSelection({
            question: userQuery,
            draft: accumulatedText,
            changed: failedParts,
            evidence: searchBlock,
            call: (payload) => callSynthesisJsonOnce({ synthesisUrl, synthesisApiKey, synthesisModel, payload, timeoutMs: 25_000 }),
          });
        } catch (err) {
          console.warn("[Littelfuse selection revise] failed:", err?.message || err);
        }
        if (revised) {
          const again = await checkAgain(revised);
          accumulatedText = again.changed.length ? dropFailedSelectionRows(again.text, again.changed) : again.text;
          if (aeGroundingCheck) {
            const regrounded = verifyAeAnswerGrounding(accumulatedText, {
              evidenceText: [searchBlock, aeCatalogFactsBlock, competitorEvidenceText(aeCompetitorSl)].filter(Boolean).join("\n"),
              trustedText: competitorEvidenceText(aeCompetitorSl),
              rows: aeMilvusOut?.rows || [],
              products: aeSpecProducts,
              specByProduct: aeSpecOut?.products || null,
              question: aeCompetitorSl ? "" : userQuery,
              undocumentedFeature: aeSpecRowsMissing(aeSpecOut),
            });
            accumulatedText = regrounded.text;
          }
          console.info("[Littelfuse selection revise] " + JSON.stringify({ query: String(userQuery).slice(0, 120), failed: failedParts.map((c) => c.part), stillFailing: again.changed.map((c) => c.part) }));
        } else {
          accumulatedText = dropFailedSelectionRows(accumulatedText, failedParts);
        }
      }
      // Catalog number (littelfuse.com "CAP-10/440R") + factory ordering number ("HCKS100R440850Z").
      const numbered = await addLittelfusePartNumbers(accumulatedText, {
        selectionTurn: /\b(suggest|recommend|which\b[^?]{0,60}\b(?:match|meets?|fits?)|find\s+(?:me\s+)?a|looking\s+for)\b/i.test(userQuery),
      });
      if (numbered.added) accumulatedText = numbered.text;
      const oneLine = await addLittelfusePartNumberLine(accumulatedText, userQuery);
      if (oneLine.added) accumulatedText = oneLine.text;
    } catch (err) {
      console.warn("[Littelfuse requirement check] failed:", err?.message || err);
    }
  }

  // AE evidence block: every document used, with all cited sections / pages.
  let aeSourceUrls = [];
  if (advancedEnergy && !aeDirect && aeMilvusOut?.rows?.length && String(accumulatedText || "").trim()) {
    // The asked part's own website page (SEI seielect.com/?stockcheck=PART) is evidence too.
    let websiteLinks = [];
    try {
      websiteLinks = partPageLinks(resolveStockPartNumber(userQuery, messages));
    } catch {
      websiteLinks = [];
    }
    // Littelfuse resource pages are listed outside the datasheet cap (they are the answer).
    for (const r of lfResourceRows.slice(0, 4)) websiteLinks.push({ label: r.title.replace(/\s*\(littelfuse\.com\)$/i, ""), url: r.url });
    // Competitor cross reference with no AE candidate: the retrieved pages are unrelated
    // products (CSU2000ADC, SIL60C2 … for a CompactPCI part) — no "Official sources" list.
    // Only documents the answer actually uses (named product / site pages on a site turn).
    const sourceRows =
      currentRagProfile().id === "ae" && !aeFinderResult && !aeCompetitorSl
        ? relevantAeSourceRows(searchResults || [], accumulatedText, { siteTurn: Boolean(aeSiteKind), products: aeIntent?.products || [] })
        : searchResults || [];
    let aeBlock = aeCompetitorSl && !aeCompetitorSl.cands.length ? "" : buildAeOfficialSources(sourceRows, { extraLinks: websiteLinks });
    // Resource question: the littelfuse.com resources answer it — list them first.
    if (aeBlock && lfResourceRows.length) {
      const resourceUrls = new Set(lfResourceRows.map((r) => r.url));
      const [head, ...items] = aeBlock.split("\n");
      const isResource = (l) => [...resourceUrls].some((u) => l.includes(u));
      aeBlock = [head, ...items.filter(isResource), ...items.filter((l) => !isResource(l))]
        .join("\n")
        .replace(/\s*\(littelfuse\.com\)\]/g, "]");
    }
    aeSourceUrls = officialSourceUrls(aeBlock);
    // Policy answers: the writer still added "## What this means for your design" (a
    // datasheet-answer habit) — it has no place under a warranty / RMA / ISO answer.
    if (aePolicyTurn) {
      accumulatedText = String(accumulatedText).replace(/\n#{1,3}\s*What this means for[^\n]*\n[\s\S]*?(?=\n#{1,3}\s|\s*$)/i, "\n");
    }
    // Recommendation: the server's verdict + requirement table first (after grounding,
    // so its "Not published" / "Not met" cells are never rewritten), the writer's explanation after.
    const finderSummary = aeFinderResult ? renderAeFinderSummary(aeFinderResult) : "";
    if (finderSummary) accumulatedText = `${finderSummary}\n\n${String(accumulatedText).trim()}`;
    // Exact AE product cross reference: server classification header first.
    if (aeExactXref?.header) accumulatedText = `${aeExactXref.header}\n\n${String(accumulatedText).trim()}`;
    // An unmatched "[" (copied from PDF text, e.g. "®/[EC/UL/EN60601-1") opens a link in
    // the UI's streaming markdown parser that never closes: every following line
    // collapsed into one paragraph. Drop "[" that has no "]" after it on the same line.
    accumulatedText = String(accumulatedText)
      .split("\n")
      .map((line) => {
        let out = "";
        for (let i = 0; i < line.length; i++) {
          if (line[i] === "[" && line.indexOf("]", i + 1) < 0) continue;
          out += line[i];
        }
        return out;
      })
      .join("\n");
    if (aeBlock) {
      accumulatedText = rewriteMarkdownDatasheetLinksForBrowser(
        replaceAeOfficialSources(accumulatedText, aeBlock),
        clientConfig.clientId
      );
    }
  }
  const responseTimeMs = Math.max(100, Date.now() - queryStartTime);
  // AE is a research engine: every grounded technical answer carries its
  // evidence in the Sources panel (citations were always empty for AE before).
  const wantOfficialSources =
    (advancedEnergy && !aeDirect);
  const rochesterCitePart =
    ((advancedEnergy && aeMilvusOut?.rows?.length)
        ? "" // AE Milvus rows are already MPN-filtered by retrieval
        : String(topicHint || "").trim());
  let cites =
    (narrowFollowUp && !advancedEnergy) || !wantOfficialSources
      ? []
      : citationsFromSearchResults(searchResults, searchQuery || userQuery, clientConfig, rochesterCitePart, {
          parametricResearch: false,
        });
  if (!useGroqSynthesis && Array.isArray(lastParsedPayload?.citations) && lastParsedPayload.citations.length) {
    cites = filterOfficialCitations(lastParsedPayload.citations, clientConfig).map((source) => source.url);
  }
  // AE: the product page of every series the evidence came from sits next to
  // its PDFs in the Sources panel (users open the website, not only the file).
  if (advancedEnergy && !aeDirect && aeMilvusOut?.rows?.length) {
    const productPages = [...new Set((searchResults || []).filter((r) => r?.aeMilvus && r.productUrl).map((r) => r.productUrl))];
    // Sources panel = the same documents (and pages) as the "Official sources" block, then the rest.
    // One entry per document: "x.pdf#page=4" from the block wins over a plain "x.pdf".
    const seenDoc = new Set();
    cites = [...aeSourceUrls, ...(cites || []), ...productPages]
      .filter((u) => {
        const k = String(u || "").split("#")[0].toLowerCase();
        if (!k || seenDoc.has(k)) return false;
        seenDoc.add(k);
        return true;
      })
      .slice(0, 12);
  }
  // Datasheet-RAG answers (Miller, SEI, Littelfuse, AE): flat lists, tables without
  // all-"not stated" columns, no stray blank lines.
  if (advancedEnergy && String(accumulatedText || "").trim()) {
    try {
      accumulatedText = polishRagAnswer(accumulatedText, {
        part: String((aeSpecProducts || [])[0] || aeIntent?.products?.[0] || topicHint || "").trim(),
        lead: !aeDirect, // direct replies (document lists, verdicts) have their own first line
        // competitor turns: userQuery is the server's rewritten request listing every spec
        // name — not a parameter the user asked for
        question: aeCompetitorSl ? "" : userQuery,
      });
    } catch (err) {
      console.warn("[answer polish] skipped:", err?.message || err);
    }
  }
  // Littelfuse: legacy /media datasheet links are 404 on littelfuse.com — every link
  // in the answer, the evidence block and the Sources panel goes to a live copy.
  if (currentRagProfile().id === "littelfuse") {
    accumulatedText = rewriteLittelfuseLinks(accumulatedText);
    const seenLive = new Set();
    cites = (cites || [])
      .map((u) => liveLittelfuseUrl(u))
      .filter((u) => {
        const k = String(u || "").split("#")[0].toLowerCase();
        if (!k || seenLive.has(k)) return false;
        seenLive.add(k);
        return true;
      });
  }
  const metaPayload = {
    response_time_ms: responseTimeMs,
    search_mode: searchMode,
    citations: cites.length ? cites : undefined,
  };
  if (advancedEnergy && aeRetrievalMode) {
    metaPayload.retrieval = {
      backend: aeRetrievalMode === "milvus_rag" ? "milvus" : "web",
      datasheet_chunks: aeMilvusOut?.rows?.length || 0,
      turn: aeTurnKind || "none",
      ...(aeMilvusOut?.webFallback ? { web_fallback: aeMilvusOut.webFallback } : {}),
      ...(aeMilvusOut?.error ? { error: aeMilvusOut.error } : {}),
    };
  }
  if (related.length && !narrowFollowUp && true && true) {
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
