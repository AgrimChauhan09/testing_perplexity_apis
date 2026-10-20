import {
  AE_DOMAINS,
  resolveAeSystemPrompt,
  resolveAeSystemPromptForAgent,
  resolveAeSystemPromptForGroundedGroq,
} from "./aeSearchConfig.js";
import { filterOfficialCitations, getClientConfig, resolveSystemPrompt } from "./clientConfig.js";
import {
  buildAgentResearchRules,
  buildFollowUpInstruction,
  buildGroundedSynthesisRules,
} from "./companyPromptRules.js";
import { buildRochesterTurnInstructions } from "./rochesterPrompt.js";
import { enrichWithDatasheets, findDocumentDatasheets, withDeadline } from "./datasheetDiscovery.js";
import {
  fetchRochesterCatalogEvidence,
  usesRochesterCatalog,
} from "./rochesterCatalog.js";
import { fetchRochesterSerperSearchResults } from "./rochesterSerperSearch.js";
import { fetchSerperSearchResults } from "./serperSearch.js";
import { createTtlCache } from "./ttlCache.js";
import { sanitizeGroundedAnswerText } from "./answerSanitizer.js";
import { buildRochesterConversationState } from "./rochesterConversationState.js";
import {
  buildRochesterSafeSynthesisFallback,
  validateRochesterAnswer,
} from "./rochesterAnswerValidate.js";
import { toSonarDeltaFrame } from "./aeAgentStream.js";
import {
  sanitizeRelatedQuestions,
  splitEmbeddedRelatedQuestions,
} from "./answerRelatedQuestions.js";
import {
  filterResultsToPart,
  finalizeGroundedSearchAnswer,
  isGenericApplicationUrl,
  rankSearchResultsForQuery,
} from "./groundedAnswerFinalize.js";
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
  extractLastUserQuery,
  formatTopicLabel,
  resolveGroundedSearchQuery,
} from "./conversationContext.js";

export { extractLastUserQuery };

/** Repeat and follow-up turns hit the same site search; don't pay for it twice. */
const searchResultsCache = createTtlCache({ ttlMs: 300_000, maxEntries: 200 });

export async function fetchPerplexitySearchResults({
  query,
  apiKey,
  searchUrl = "https://api.perplexity.ai/search",
  domains = AE_DOMAINS,
  maxResults = 10,
}) {
  const res = await fetch(searchUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query,
      max_results: Math.min(20, Math.max(1, maxResults)),
      search_domain_filter: [...domains],
    }),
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

function clientName(clientConfig) {
  return clientConfig?.defaultSource?.title || clientConfig?.clientId || "the company";
}

/**
 * Advanced Energy keeps its tuned prompt. Every other company keeps its own
 * curated prompt and receives the same grounding discipline through
 * company-neutral rules, rather than AE's power-supply text rewritten by regex.
 */
export function groundedPromptForClient(clientConfig, { agent = false } = {}) {
  if (!clientConfig || clientConfig.clientId === "advanced-energy") {
    return agent ? resolveAeSystemPromptForAgent() : resolveAeSystemPromptForGroundedGroq();
  }
  const companyName = clientName(clientConfig);
  const domain = clientConfig.domains?.[0] || "the official website";
  const catalog = usesRochesterCatalog(clientConfig);
  const rules = agent
    ? buildAgentResearchRules({ companyName, domain, catalog })
    : buildGroundedSynthesisRules({
        companyName,
        domain,
        catalog,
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
  return results
    .map((item, idx) => {
      const title = item.title || item.name || `${clientName(clientConfig)} page`;
      const url = item.url || item.link || "";
      const cap =
        item.sourceType === "catalog" || item.officialTechnicalPdf
          ? Math.max(maxSnippet, 900)
          : maxSnippet;
      const snippet = truncateText(
        item.snippet || item.content || item.text || item.description || "",
        cap
      );
      // Flag the authoritative document so synthesis prefers it over a
      // marketing page when the two disagree.
      const label = item.officialTechnicalPdf || item.sourceType === "datasheet"
        ? `[${idx + 1}] (OFFICIAL DATASHEET PDF) ${title}`
        : item.sourceType === "catalog"
          ? `[${idx + 1}] (ROCHESTER CATALOGUE) ${title}`
          : `[${idx + 1}] ${title}`;
      return `${label}\nURL: ${url}\n${String(snippet).trim()}`;
    })
    .join("\n\n");
}

/** A deterministic response when the synthesis provider returns an empty stream. */
export function buildSearchEvidenceFallback(query, results = [], clientConfig = getClientConfig()) {
  if (clientConfig.clientId === "rochester-electronics") {
    const urls = rankSearchResultsForQuery(results, query)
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

export function buildProSynthesisPayload(
  requestPayload = {},
  searchBlock = "",
  model = "openai/gpt-oss-120b",
  options = {}
) {
  const { budget = null, synthesizer = "groq" } = options;
  const clientConfig = options.clientConfig || getClientConfig();
  const incoming = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  const nonSystem = incoming.filter((m) => m && m.role !== "system");
  const system = clientConfig.clientId === "advanced-energy"
    ? (synthesizer === "perplexity"
      ? resolveAeSystemPrompt()
      : resolveAeSystemPromptForGroundedGroq())
    : groundedPromptForClient(clientConfig);
  const lastUser = nonSystem[nonSystem.length - 1];
  const history = trimHistoryForGroq(nonSystem.slice(0, -1), budget || {});
  const question = lastUser ? String(lastUser.content || "").trim() : "";
  const topicHint = options.topicHint || "";
  const isFollowUp = Boolean(options.isFollowUp && topicHint);
  const isNarrowFollowUp = Boolean(options.isNarrowFollowUp && topicHint);
  const topicLabel = formatTopicLabel(topicHint);
  let bodyInstructions;
  if (clientConfig.clientId === "rochester-electronics") {
    bodyInstructions = buildRochesterTurnInstructions({
      question,
      topicHint: topicLabel,
      isFollowUp,
      isNarrowFollowUp,
      conversationState: options.conversationState || null,
    });
  } else if (isNarrowFollowUp) {
    bodyInstructions =
      (topicLabel
        ? `Follow-up about ${topicLabel}. `
        : "Follow-up question. ") +
      "Answer ONLY what was asked — 2 to 4 short sentences, plain prose (no ## headings, no tables, no bullet lists, no design/safety/mechanical sections, no related questions, no source lists).\n" +
      "Give exact numbers from the snippets. For output power include forced-air vs convection ratings when relevant.\n";
  } else {
    const companyFollowUp = clientConfig.clientId !== "advanced-energy" && options.isFollowUp;
    bodyInstructions =
      (companyFollowUp
        ? buildFollowUpInstruction(topicLabel)
        : isFollowUp && topicLabel
          ? `Follow-up about ${topicLabel}. Stay on topic.\n`
          : "") +
      (clientConfig.clientId !== "advanced-energy" && topicLabel && !options.isFollowUp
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
  const catalogPromise = usesRochesterCatalog(clientConfig)
    ? fetchRochesterCatalogEvidence({ query, clientConfig }).catch(() => [])
    : Promise.resolve([]);

  if (!keywordSearch?.fetchSearchResults && !usesRochesterCatalog(clientConfig)) return [];
  if (!query) return [];

  const lookup = (domains, max) =>
    keywordSearch?.fetchSearchResults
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

export function citationsFromSearchResults(results = [], query = "", clientConfig = getClientConfig()) {
  const ranked = rankSearchResultsForQuery(results, query);
  const urls = ranked
    .map((r) => r.url || r.link)
    .filter((u) => u && !isGenericApplicationUrl(u));
  const companyUrls = filterOfficialCitations(urls, clientConfig).map((source) => source.url);
  return [...new Set(companyUrls)];
}

/** Pro tier — Search API only (no Groq / Sonar synthesis). */
export function relatedQuestionsFromSearchResults(results = [], query = "", clientConfig = getClientConfig()) {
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
      `We could not find official Advanced Energy pages for **${query}** on advancedenergy.com.\n\n` +
      "Try a specific model number (for example LCM300, LPP300) or add “datasheet” to your query."
    );
  }

  const lines = [
    `Here are the top official Advanced Energy pages for **${query}** (live web search on advancedenergy.com).`,
    "",
    "Review the excerpts below, then open the source links for full specifications and PDF datasheets.",
    "",
  ];

  results.forEach((item, idx) => {
    const title = item.title || item.name || "Advanced Energy page";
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
    const title = item.title || item.name || "Advanced Energy page";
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
  const siteSearchFetch =
    clientConfig.clientId === "rochester-electronics" && fetchSearchResults === fetchSerperSearchResults
      ? fetchRochesterSerperSearchResults
      : fetchSearchResults;
  const messages = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  let { userQuery, searchQuery, topicHint, isFollowUp, isNarrowFollowUp } =
    resolveGroundedSearchQuery(messages, {
      advancedEnergy: clientConfig.clientId === "advanced-energy",
    });
  const rochesterState =
    clientConfig.clientId === "rochester-electronics"
      ? buildRochesterConversationState(messages)
      : null;
  if (rochesterState?.searchAugment) {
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

  const runSearch = (query) =>
    searchResultsCache.resolve(
      `${clientConfig.clientId}|${searchMode}|${maxSearchResults}|${String(query).toLowerCase()}`,
      () =>
        siteSearchFetch({
          query,
          apiKey: perplexityApiKey,
          searchUrl,
          domains: clientConfig.domains,
          maxResults: maxSearchResults,
        })
    );

  const documentSearch = keywordSearch || {
    fetchSearchResults: siteSearchFetch,
    apiKey: perplexityApiKey,
    searchUrl,
  };

  const catalogLookup = usesRochesterCatalog(clientConfig)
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
    if (rows.some((item) => item.officialTechnicalPdf)) return [];
    return withDeadline(
      findDocumentDatasheets({
        query: searchQuery,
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
  try {
    const siteSearch = (async () => {
      let hits = await runSearch(searchQuery);
      if (!hits?.length && topicHint && topicHint !== searchQuery) {
        hits = await runSearch(topicHint);
      }
      return hits;
    })();

    if (usesRochesterCatalog(clientConfig)) {
      const [siteHits, catalogHits] = await Promise.all([
        withDeadline(siteSearch, 6_000, []),
        catalogLookup,
      ]);
      searchResults = siteHits;
      catalogResults = catalogHits;
    } else {
      searchResults = await siteSearch;
    }
  } catch (err) {
    stopHeartbeat();
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  if (clientConfig.clientId !== "advanced-energy" && topicHint) {
    let onTopic = filterResultsToPart(searchResults, topicHint);
    if (!onTopic.matched && keywordSearch && !catalogResults.length) {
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
      searchResults = [];
    } else {
      searchResults = onTopic.results;
    }
  }

  searchResults = await enrichWithDatasheets({
    results: [...catalogResults, ...searchResults],
    domains: clientConfig.domains,
    documentDomains: clientConfig.documentDomains || [],
    documentDatasheets: await datasheetLookup,
    crawlLinkedPdfs: clientConfig.crawlLinkedPdfs !== false,
  });

  const configuredBudget = parseBudgetFromEnv(readEnvVar || (() => ""), initialEnv || {});
  // White-label widgets send a longer browser-side history than the React AE
  // client. Trim their *input* rather than their answer: the completion was
  // previously capped so low that company answers read as truncated stubs.
  const budget = clientConfig.clientId === "advanced-energy"
    ? configuredBudget
    : {
        ...configuredBudget,
        maxInputChars: Math.min(configuredBudget.maxInputChars, 18_000),
        maxHistoryMessages: Math.min(configuredBudget.maxHistoryMessages, 4),
        maxAssistantChars: Math.min(configuredBudget.maxAssistantChars, 700),
        maxSearchBlockChars: Math.min(configuredBudget.maxSearchBlockChars, 4_500),
        maxOutputTokens: Math.min(configuredBudget.maxOutputTokens ?? 4096, 2048),
      };
  const snippetCap =
    searchMode === "pro" || searchMode === "standard"
      ? Math.max(snippetLimitFromBudget(budget), 640)
      : snippetLimitFromBudget(budget);
  // Datasheets are appended after the search hits, so without ranking they are
  // the first thing the input-size trim throws away.
  const evidence = clientConfig.clientId === "advanced-energy"
    ? searchResults
    : rankSearchResultsForQuery(searchResults, searchQuery || userQuery);
  const searchBlock = formatSearchResultsBlock(evidence, {
    maxSnippetChars: snippetCap,
    clientConfig,
  });
  let synthPayload = buildProSynthesisPayload(requestPayload, searchBlock, synthesisModel, {
    budget,
    synthesizer: "groq",
    topicHint,
    isFollowUp,
    isNarrowFollowUp: narrowFollowUp,
    clientConfig,
    conversationState: rochesterState,
  });
  if (useGroqSynthesis) {
    synthPayload = fitGroqSynthesisPayload(synthPayload, budget);
    const maxOut = budget.maxOutputTokens ?? 4096;
    const cap = narrowFollowUp ? Math.min(384, maxOut) : maxOut;
    synthPayload.max_tokens = Math.min(synthPayload.max_tokens || 4096, cap);
  }

  let pRes;
  try {
    pRes = await fetch(synthesisUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${synthesisApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(synthPayload),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (err) {
    stopHeartbeat();
    res.write(`data: ${JSON.stringify({ error: err.message || "Synthesis request failed" })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  if (!pRes.ok) {
    const errText = await pRes.text().catch(() => "");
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
        pRes = await fetch(synthesisUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${synthesisApiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(shrinkGroqPayloadForCapacity(synthPayload, info)),
          signal: AbortSignal.timeout(120_000),
        });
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
            : `Synthesis error (${pRes.status}): ${retryText || pRes.statusText}`,
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
  }

  stopHeartbeat();
  const isStream = pRes.headers.get("content-type")?.includes("text/event-stream");
  let accumulatedText = "";
  let lastParsedPayload = null;
  let relatedQuestionsFromStream = [];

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
          const delta = payload.choices?.[0]?.delta?.content;
          if (delta) {
            accumulatedText += delta;
            // Render progressively. Both clients replace the body with the
            // finalized display_text in the closing frame, so the server can
            // still rewrite sources and related questions afterwards.
            res.write(`data: ${JSON.stringify(toSonarDeltaFrame(delta))}\n\n`);
          }
        } catch {
          /* ignore */
        }
      }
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

  if (useGroqSynthesis) {
    accumulatedText = sanitizeGroundedAnswerText(accumulatedText);
  }

  // Groq can finish a successful request with reasoning/tool frames but no
  // visible content. Never persist a blank turn: render sourced evidence in
  // that case, and send only the finalized server text to the browser.
  if (!accumulatedText.trim()) {
    accumulatedText = buildSearchEvidenceFallback(searchQuery || userQuery, searchResults, clientConfig);
  }

  if (clientConfig.clientId === "rochester-electronics" && useGroqSynthesis) {
    const validated = validateRochesterAnswer(accumulatedText, {
      citationUrls: citationsFromSearchResults(searchResults, searchQuery || userQuery, clientConfig),
      requireNextStep: true,
      turnHint: rochesterState?.intentPrimary || "",
      conversationState: rochesterState,
    });
    accumulatedText = validated.text;
  }

  let related = sanitizeRelatedQuestions(relatedQuestionsFromStream);
  if (!related.length && accumulatedText) {
    const split = splitEmbeddedRelatedQuestions(accumulatedText);
    related = sanitizeRelatedQuestions(split.questions);
  }

  if (useGroqSynthesis) {
    accumulatedText = finalizeGroundedSearchAnswer(accumulatedText, searchResults, {
      relatedQuestions: related,
      query: searchQuery || userQuery,
      narrowFollowUp,
      companyName: clientName(clientConfig),
    });
  }

  const responseTimeMs = Math.max(100, Date.now() - queryStartTime);
  let cites = narrowFollowUp
    ? []
    : citationsFromSearchResults(searchResults, searchQuery || userQuery, clientConfig);
  if (!useGroqSynthesis && Array.isArray(lastParsedPayload?.citations) && lastParsedPayload.citations.length) {
    cites = filterOfficialCitations(lastParsedPayload.citations, clientConfig).map((source) => source.url);
  }
  const metaPayload = {
    response_time_ms: responseTimeMs,
    search_mode: searchMode,
    citations: cites.length ? cites : undefined,
  };
  if (related.length && !narrowFollowUp) metaPayload.related_questions = related;
  if (useGroqSynthesis && accumulatedText.trim()) {
    metaPayload.display_text = accumulatedText;
    if (!isStream) {
      res.write(`data: ${JSON.stringify(toSonarDeltaFrame(accumulatedText))}\n\n`);
    }
  }
  res.write(`data: ${JSON.stringify(metaPayload)}\n\n`);
  res.end();

  return { userQuery, accumulatedText, responseTimeMs, cites, lastParsedPayload, searchMode };
}
