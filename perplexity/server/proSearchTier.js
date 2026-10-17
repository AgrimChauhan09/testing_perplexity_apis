import {
  AE_DOMAINS,
  resolveAeSystemPrompt,
  resolveAeSystemPromptForAgent,
  resolveAeSystemPromptForGroundedGroq,
} from "./aeSearchConfig.js";
import { filterOfficialCitations, getClientConfig } from "./clientConfig.js";
import { sanitizeGroundedAnswerText } from "./answerSanitizer.js";
import { toSonarDeltaFrame } from "./aeAgentStream.js";
import {
  sanitizeRelatedQuestions,
  splitEmbeddedRelatedQuestions,
} from "./answerRelatedQuestions.js";
import {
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

/** Same Advanced Energy answer structure, scoped to the requesting company's official site. */
export function groundedPromptForClient(clientConfig, { agent = false } = {}) {
  const base = agent ? resolveAeSystemPromptForAgent() : resolveAeSystemPromptForGroundedGroq();
  if (!clientConfig || clientConfig.clientId === "advanced-energy") return base;
  const name = clientName(clientConfig);
  const domain = clientConfig.domains?.[0] || "the official website";
  return (
    base
      .replace(/advancedenergy\.com/gi, domain)
      .replace(/Advanced Energy/g, name)
      .replace(/\bAE\b/g, name) +
    `\n\nCOMPANY SCOPE:\n` +
    `- This request is for ${name}. Use only official pages on ${domain}.\n` +
    `- Ignore Advanced Energy, Artesyn, and power-supply examples unless those exact products appear in the retrieved ${domain} sources.\n` +
    `- Keep the long, information-dense answer style. Use a markdown table when comparing products, manufacturers, programs, or specifications.\n` +
    `- Include a section only when the retrieved sources support it.\n`
  );
}

export function formatSearchResultsBlock(results = [], options = {}) {
  const clientConfig = options.clientConfig || getClientConfig();
  if (!results.length) {
    return `No official ${clientName(clientConfig)} pages were returned for this query.`;
  }
  const maxSnippet = options.maxSnippetChars ?? 320;
  return results
    .map((item, idx) => {
      const title = item.title || item.name || "Advanced Energy page";
      const url = item.url || item.link || "";
      const snippet = truncateText(
        item.snippet || item.content || item.text || item.description || "",
        maxSnippet
      );
      return `[${idx + 1}] ${title}\nURL: ${url}\n${String(snippet).trim()}`;
    })
    .join("\n\n");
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
  if (isNarrowFollowUp) {
    bodyInstructions =
      (topicLabel
        ? `Follow-up about ${topicLabel}. `
        : "Follow-up question. ") +
      "Answer ONLY what was asked — 2 to 4 short sentences, plain prose (no ## headings, no tables, no bullet lists, no design/safety/mechanical sections, no related questions, no source lists).\n" +
      "Give exact numbers from the snippets. For output power include forced-air vs convection ratings when relevant.\n";
  } else {
    const companyFollowUp =
      clientConfig.clientId !== "advanced-energy" && options.isFollowUp && history.length;
    bodyInstructions =
      (isFollowUp && topicLabel
        ? `Follow-up about ${topicLabel}. Stay on topic.\n`
        : "") +
      (companyFollowUp
        ? "This is a follow-up. Resolve words like it, its, this, they, and that from the earlier conversation, stay on that topic, and do not repeat the earlier answer.\n"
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

export function citationsFromSearchResults(results = [], query = "", clientConfig = getClientConfig()) {
  const ranked = rankSearchResultsForQuery(results, query);
  const urls = ranked
    .map((r) => r.url || r.link)
    .filter((u) => u && !isGenericApplicationUrl(u));
  return filterOfficialCitations(urls, clientConfig).map((source) => source.url);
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
}) {
  const useGroqSynthesis = synthesisKind !== "perplexity";
  const messages = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  const { userQuery, searchQuery, topicHint, isFollowUp, isNarrowFollowUp } =
    resolveGroundedSearchQuery(messages, {
      advancedEnergy: clientConfig.clientId === "advanced-energy",
    });
  const narrowFollowUp = isNarrowFollowUp;
  if (!userQuery) {
    stopHeartbeat();
    res.write(`data: ${JSON.stringify({ error: "Missing user query" })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  let searchResults;
  try {
    searchResults = await fetchSearchResults({
      query: searchQuery,
      apiKey: perplexityApiKey,
      searchUrl,
      domains: clientConfig.domains,
      maxResults: maxSearchResults,
    });
  } catch (err) {
    stopHeartbeat();
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  const configuredBudget = parseBudgetFromEnv(readEnvVar || (() => ""), initialEnv || {});
  // White-label widgets used to send a much longer browser-side history than
  // the React AE client. Keep their synthesis payload and completion reserve
  // conservative so a few detailed turns cannot exhaust Groq's window/TPM.
  const budget = clientConfig.clientId === "advanced-energy"
    ? configuredBudget
    : {
        ...configuredBudget,
        maxInputChars: Math.min(configuredBudget.maxInputChars, 16_000),
        maxHistoryMessages: Math.min(configuredBudget.maxHistoryMessages, 6),
      };
  const snippetCap =
    searchMode === "pro" || searchMode === "standard"
      ? Math.max(snippetLimitFromBudget(budget), 640)
      : snippetLimitFromBudget(budget);
  const searchBlock = formatSearchResultsBlock(searchResults, {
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
  });
  if (useGroqSynthesis) {
    synthPayload = fitGroqSynthesisPayload(synthPayload, budget);
    const maxOut = clientConfig.clientId === "advanced-energy"
      ? (budget.maxOutputTokens ?? 4096)
      : Math.min(budget.maxOutputTokens ?? 4096, 2048);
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
      res.write(Buffer.from(value));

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
          if (delta) accumulatedText += delta;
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
  if (useGroqSynthesis && accumulatedText) {
    metaPayload.display_text = accumulatedText;
  }
  res.write(`data: ${JSON.stringify(metaPayload)}\n\n`);
  res.end();

  return { userQuery, accumulatedText, responseTimeMs, cites, lastParsedPayload, searchMode };
}
