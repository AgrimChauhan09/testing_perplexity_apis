/**
 * Rochester Electronics chat turn (POST /api/perplexity/chat with client_id
 * "rochester-electronics"). The platform middleware (server/directlineMiddleware.js)
 * parses the body, opens the usage context and hands the turn here; everything
 * after that — tiers, tool modes, retrieval, prompts, answer shaping — is Rochester's own.
 *
 * Tiers:
 *   standard → web search (Serper / Tavily / Perplexity Search) + catalogue + LLM
 *   pro      → Milvus datasheet RAG + live catalogue + LLM (rochesterProTier.js)
 *   agent    → Perplexity Agent API (Max / deep research) with verified part evidence
 */
import fs from "fs";
import path from "path";
import {
  resolveLlmApiKey,
  resolveProSearchUrl,
  resolveRochesterSynthesisConfig,
  resolveSerperApiKey,
  resolveSerperSearchUrl,
  resolveStandardSearchProvider,
  resolveTavilyApiKey,
  resolveTavilySearchUrl,
  validateChatCompletionsUrl,
} from "../shared/llmProviderConfig.js";
import { isRochesterPipelineDebug, logRochesterPipeline, summarizeUiMessages } from "../core/rochesterPipelineDebug.js";
import {
  collectPartEvidence,
  fetchPerplexitySearchResults,
  formatEvidenceForAgent,
  groundedPromptForClient,
  streamProTierAnswer,
} from "./rochesterProTier.js";
import { fetchRochesterCommerceSearchResults } from "../catalog/rochesterCatalog.js";
import { resolveGroundedSearchQuery } from "../shared/conversationContext.js";
import { rankSearchResultsForQuery } from "../shared/groundedAnswerFinalize.js";
import { fetchSerperSearchResults } from "../shared/serperSearch.js";
import { fetchTavilySearchResults } from "../shared/tavilySearch.js";
import { sanitizeRelatedQuestions, splitEmbeddedRelatedQuestions } from "../shared/answerRelatedQuestions.js";
import { createAgentStreamState, parseAgentSseChunk, toSonarDeltaFrame } from "../shared/agentStream.js";
import { TOOL_MODES, companyToolQuery } from "./rochesterTools.js";
import { rochesterPdfScope, rochesterSpecTablePart } from "../rag/rochesterPdfScope.js";
import { buildAgentPayload, filterOfficialCitations, sourceSnippet } from "../../../server/clientConfig.js";
import { getUserById } from "../../../server/userStore.js";
import { agentAccessError, proAccessError, resolveRequestUserPlanForRequest } from "../../../server/planAccess.js";

export const ROCHESTER_CLIENT_ID = "rochester-electronics";

const AGENT_UPSTREAM_TIMEOUT_MS = 300_000;

export function isRochesterClient(clientConfig) {
  return clientConfig?.clientId === ROCHESTER_CLIENT_ID;
}

function cleanHeaderValue(val) {
  if (!val) return "";
  return String(val).replace(/[^\x20-\x7E]/g, "").trim();
}

/** process.env first, then .env / .env.local in the working directory. */
function readEnvVar(key) {
  const procVal = process.env[key];
  if (procVal && procVal.trim()) return cleanHeaderValue(procVal);
  for (const file of [".env", ".env.local"]) {
    const filePath = path.resolve(process.cwd(), file);
    if (!fs.existsSync(filePath)) continue;
    for (const rawLine of fs.readFileSync(filePath, "utf-8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1 || line.slice(0, eq).trim() !== key) continue;
      let v = line.slice(eq + 1).trim();
      const hash = v.indexOf("#");
      if (hash !== -1) v = v.slice(0, hash).trim();
      v = v.replace(/^["']|["']$/g, "").trim();
      if (v) return cleanHeaderValue(v);
    }
  }
  return "";
}

function normalizeSearchMode(mode) {
  const value = String(mode || "standard").trim().toLowerCase();
  if (["agent", "premium", "deep", "deep_research"].includes(value)) return "agent";
  if (["pro", "sonar", "basic"].includes(value)) return "pro";
  return "standard";
}

/** The live rocelec.com catalogue resolves exact MPNs: every tier uses it for part evidence. */
function catalogKeywordSearch(clientConfig) {
  return {
    fetchSearchResults: (opts) =>
      fetchRochesterCommerceSearchResults({ query: opts.query, maxResults: opts.maxResults, clientConfig }),
    apiKey: "rochester-commerce",
    searchUrl: clientConfig.catalog?.origin || "https://www.rocelec.com",
  };
}

function withRochesterPrompt(payload, clientConfig, options = {}) {
  const prompt = groundedPromptForClient(clientConfig, options);
  if (Array.isArray(payload.messages)) {
    payload.messages = payload.messages.map((m, i) => (i === 0 && m?.role === "system" ? { ...m, content: prompt } : m));
  }
  if (payload.instructions) payload.instructions = prompt;
  return payload;
}

/** Agent API citations: verified documents first, then crawled pages that rank for the question. */
function agentCitations(urls, { userQuery, evidence = [] }) {
  const ranked = rankSearchResultsForQuery(urls.map((url) => ({ url, title: url })), userQuery).map((r) => r.url);
  return [...new Set([...evidence.map((item) => item.url), ...ranked])].slice(0, 10);
}

function logTelemetry(identity, { query, responseTimeMs, sources, answer }) {
  const port = process.env.SERVER_PORT || process.env.PORT || 3001;
  fetch(`http://127.0.0.1:${port}/api/telemetry/log-query`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...identity, query, fromCache: false, similarityScore: 0, responseTimeMs, sources, answer }),
  }).catch(() => {});
}

function writeError(res, stopHeartbeat, payload) {
  stopHeartbeat();
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

/**
 * @param {{ req, res, requestPayload: Record<string, any>, clientConfig: Record<string, any>,
 *           initialEnv?: Record<string, string>, apiKey?: string, usageCtx?: Record<string, any> | null }} turn
 */
export async function handleRochesterChat({ req, res, requestPayload, clientConfig, initialEnv = {}, apiKey = "", usageCtx = null }) {
  // Tool modes (product recommendation / cross reference / market pricing): the Pro
  // pipeline with the request rephrased for the tool. A cross reference / pricing lookup
  // is self-contained: with the thread history the previous turn's part leaked in.
  if (TOOL_MODES.includes(requestPayload.tool_mode) && Array.isArray(requestPayload.messages)) {
    const last = [...requestPayload.messages].reverse().find((m) => m?.role === "user");
    if (last) last.content = companyToolQuery(requestPayload.tool_mode, last.content, clientConfig);
    if (last && requestPayload.tool_mode !== "product_recommendation") requestPayload.messages = [last];
    requestPayload.search_mode = "pro";
    console.info(`[Rochester tool] ${requestPayload.tool_mode} → RAG: ${String(last?.content || "").slice(0, 160)}`);
  }

  const officialUrls = (citations) => filterOfficialCitations(citations, clientConfig).map((s) => s.url);
  const telemetryIdentity = {
    clientId: clientConfig.clientId,
    ...(requestPayload.session_id ? { sessionId: String(requestPayload.session_id).slice(0, 120) } : {}),
    ...(requestPayload.user_id ? { userId: String(requestPayload.user_id).slice(0, 200) } : {}),
  };
  const messages = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  const userQuery = messages.slice().reverse().find((m) => m.role === "user")?.content || "";
  const searchMode = normalizeSearchMode(requestPayload.search_mode || requestPayload.searchMode);

  if (usageCtx) {
    usageCtx.searchMode = searchMode;
    usageCtx.query = String(userQuery || "").slice(0, 500);
  }

  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  // Max (Agent API) sends no text for ~30-60 s: proxies must not buffer the stream.
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();
  res.write(": connected\n\n");
  const heartbeat = setInterval(() => {
    try {
      res.write(": keepalive\n\n");
    } catch {
      /* closed */
    }
  }, 15000);
  const stopHeartbeat = () => clearInterval(heartbeat);
  res.on("close", stopHeartbeat);

  const queryStartTime = Date.now();

  // OPEN_PLAN_CLIENTS (default rochester-electronics): no paid plans — every tier is open.
  const openPlanClients = String(process.env.OPEN_PLAN_CLIENTS ?? ROCHESTER_CLIENT_ID)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!openPlanClients.includes(clientConfig.clientId) && !TOOL_MODES.includes(requestPayload.tool_mode)) {
    const jwtSecret = readEnvVar("JWT_SECRET") || initialEnv.JWT_SECRET || process.env.JWT_SECRET || "";
    const userPlan = await resolveRequestUserPlanForRequest(req, { jwtSecret, getUserById });
    const accessError =
      searchMode === "pro" ? proAccessError(userPlan) : searchMode === "agent" ? agentAccessError(userPlan) : null;
    if (accessError) return writeError(res, stopHeartbeat, { error: accessError.message, code: accessError.code });
  }

  const selectedPdf = requestPayload.datasheet ?? requestPayload.datasheetUrl;
  if (rochesterPdfScope(userQuery, selectedPdf) || rochesterSpecTablePart(userQuery)) {
    try {
      const { answerDatasheetRagWithGroq } = await import("../rag/rochesterDatasheetRag.js");
      const result = await answerDatasheetRagWithGroq(userQuery, 8, { datasheet: selectedPdf });
      if (result.synthesisError) return writeError(res, stopHeartbeat, { error: result.synthesisError });
      const cites = [...new Set(result.searchResults.map((source) => source.url).filter(Boolean))];
      res.write(`data: ${JSON.stringify(toSonarDeltaFrame(result.answer))}\n\n`);
      res.write(`data: ${JSON.stringify({ response_time_ms: Date.now() - queryStartTime, search_mode: searchMode, citations: cites })}\n\n`);
      res.write("data: [DONE]\n\n");
      stopHeartbeat();
      res.end();
    } catch (err) {
      console.error("[Rochester datasheet table]", err?.message || err);
      return writeError(res, stopHeartbeat, { error: "Could not retrieve the requested datasheet evidence." });
    }
    return;
  }

  const synthesis = resolveRochesterSynthesisConfig(readEnvVar, initialEnv);
  const synthesisUrl = synthesis.url;
  const synthesisModel = synthesis.model;
  const synthesisApiKey = cleanHeaderValue(synthesis.apiKey) || cleanHeaderValue(apiKey);
  const debugUi = (tier, extra = {}) => {
    if (!isRochesterPipelineDebug()) return;
    logRochesterPipeline("DIRECTLINE_UI", {
      tier,
      userQuery,
      messageCount: messages.length,
      uiThread: summarizeUiMessages(messages, 12),
      synthesisModel,
      synthesisUrl,
      ...extra,
    });
  };

  // ── Pro: datasheet RAG + live catalogue + LLM ─────────────────────────────
  if (searchMode === "pro") {
    if (!synthesisApiKey || !synthesisUrl) {
      return writeError(res, stopHeartbeat, {
        error:
          "Set OPENAI_API_KEY and LLM_STANDARD_CHAT_URL=https://api.openai.com/v1/chat/completions (LLM_STANDARD_MODEL, e.g. gpt-4.1-mini) for Pro synthesis.",
      });
    }
    const perplexityApiKey = cleanHeaderValue(resolveLlmApiKey(readEnvVar, initialEnv, "perplexity"));
    const maxSearchRaw = readEnvVar("LLM_PRO_SEARCH_MAX_RESULTS") || initialEnv.LLM_PRO_SEARCH_MAX_RESULTS || "10";
    debugUi("pro");
    const proResult = await streamProTierAnswer({
      res,
      requestPayload,
      readEnvVar,
      initialEnv,
      queryStartTime,
      stopHeartbeat,
      perplexityApiKey: perplexityApiKey || "rochester-commerce",
      synthesisApiKey,
      synthesisUrl,
      synthesisModel,
      searchUrl: resolveProSearchUrl(readEnvVar, initialEnv),
      maxSearchResults: Math.min(20, Math.max(1, parseInt(maxSearchRaw, 10) || 10)),
      searchMode: "pro",
      synthesisKind: "groq",
      clientConfig,
      keywordSearch: catalogKeywordSearch(clientConfig),
    });
    if (proResult?.userQuery && proResult.accumulatedText?.trim().length > 10) {
      logTelemetry(telemetryIdentity, {
        query: proResult.userQuery,
        responseTimeMs: proResult.responseTimeMs,
        sources: (proResult.cites || []).map((url) => ({ title: url, url, snippet: sourceSnippet(clientConfig) })),
        answer: proResult.accumulatedText,
      });
    }
    return;
  }

  // ── Standard: web search + catalogue + LLM ────────────────────────────────
  if (searchMode === "standard") {
    const urlError = validateChatCompletionsUrl(synthesisUrl);
    if (urlError) return writeError(res, stopHeartbeat, { error: urlError });
    if (!synthesisApiKey) {
      return writeError(res, stopHeartbeat, {
        error: "Set OPENAI_API_KEY and LLM_STANDARD_CHAT_URL for grounded answer synthesis.",
      });
    }
    // "groq-only" (no web search) is not a Rochester mode: Serper is the default.
    const provider = resolveStandardSearchProvider(readEnvVar, initialEnv);
    const usePerplexity = provider === "perplexity";
    const useTavily = provider === "tavily";
    const searchApiKey = cleanHeaderValue(
      usePerplexity
        ? resolveLlmApiKey(readEnvVar, initialEnv, "perplexity")
        : useTavily
          ? resolveTavilyApiKey(readEnvVar, initialEnv)
          : resolveSerperApiKey(readEnvVar, initialEnv)
    );
    const maxSearchRaw = readEnvVar("LLM_STANDARD_SEARCH_MAX_RESULTS") || initialEnv.LLM_STANDARD_SEARCH_MAX_RESULTS || "8";
    debugUi("standard");
    const standardResult = await streamProTierAnswer({
      res,
      requestPayload,
      readEnvVar,
      initialEnv,
      queryStartTime,
      stopHeartbeat,
      // Without a search key the live catalogue still answers part questions.
      perplexityApiKey: searchApiKey || "rochester-commerce",
      synthesisApiKey,
      synthesisUrl,
      synthesisModel,
      searchUrl: usePerplexity
        ? resolveProSearchUrl(readEnvVar, initialEnv)
        : useTavily
          ? resolveTavilySearchUrl(readEnvVar, initialEnv)
          : resolveSerperSearchUrl(readEnvVar, initialEnv),
      maxSearchResults: Math.min(20, Math.max(1, parseInt(maxSearchRaw, 10) || 8)),
      searchMode: "standard",
      synthesisKind: "groq",
      fetchSearchResults: usePerplexity
        ? fetchPerplexitySearchResults
        : useTavily
          ? fetchTavilySearchResults
          : fetchSerperSearchResults,
      clientConfig,
      keywordSearch: catalogKeywordSearch(clientConfig),
    });
    if (standardResult?.userQuery) {
      logTelemetry(telemetryIdentity, {
        query: standardResult.userQuery,
        responseTimeMs: standardResult.responseTimeMs,
        sources: (standardResult.cites || []).map((url) => ({ title: url, url })),
        answer: standardResult.accumulatedText,
      });
    }
    return;
  }

  // ── Max: Perplexity Agent API with verified part evidence ─────────────────
  const agentKey = cleanHeaderValue(resolveLlmApiKey(readEnvVar, initialEnv, "perplexity")) || cleanHeaderValue(apiKey);
  if (!agentKey) return writeError(res, stopHeartbeat, { error: "Deep research requires PERPLEXITY_API_KEY in .env." });
  const upstreamPayload = withRochesterPrompt(buildAgentPayload(requestPayload, clientConfig), clientConfig, { agent: true });
  let agentEvidence = [];
  const { searchQuery, topicHint } = resolveGroundedSearchQuery(messages, { advancedEnergy: false });
  if (topicHint) {
    // Verified-URL hints are optional: a slow lookup must not hold the answer (AGENT_EVIDENCE_MS).
    const evidenceStart = Date.now();
    const evidenceMs = Math.max(1000, Number(process.env.AGENT_EVIDENCE_MS) || 8000);
    let evidenceTimer;
    agentEvidence = await Promise.race([
      collectPartEvidence({ query: searchQuery, clientConfig, keywordSearch: catalogKeywordSearch(clientConfig) }).catch(() => []),
      new Promise((resolve) => {
        evidenceTimer = setTimeout(() => resolve([]), evidenceMs);
      }),
    ]).finally(() => clearTimeout(evidenceTimer));
    console.info(
      "[Agent timing] evidence " +
        JSON.stringify({ clientId: clientConfig.clientId, ms: Date.now() - evidenceStart, rows: agentEvidence.length, capMs: evidenceMs })
    );
    const block = formatEvidenceForAgent(agentEvidence, clientConfig.defaultSource?.title || clientConfig.clientId);
    if (block) upstreamPayload.input = `${upstreamPayload.input}\n${block}`;
  }

  let pRes;
  const upstreamStart = Date.now();
  try {
    pRes = await fetch("https://api.perplexity.ai/v1/agent", {
      method: "POST",
      headers: { Authorization: `Bearer ${agentKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(upstreamPayload),
      signal: AbortSignal.timeout(AGENT_UPSTREAM_TIMEOUT_MS),
    });
    console.info(
      "[Agent timing] upstream headers " +
        JSON.stringify({
          clientId: clientConfig.clientId,
          preset: upstreamPayload?.preset || "",
          status: pRes.status,
          sinceRequestMs: Date.now() - queryStartTime,
          upstreamMs: Date.now() - upstreamStart,
        })
    );
  } catch (fetchErr) {
    const timedOut = fetchErr?.name === "TimeoutError" || fetchErr?.name === "AbortError";
    return writeError(res, stopHeartbeat, {
      error: timedOut
        ? "Deep research timed out — please retry with a narrower question."
        : fetchErr?.message || "LLM API request failed",
    });
  }
  if (!pRes.ok) {
    const errorText = await pRes.text().catch(() => "");
    return writeError(res, stopHeartbeat, { error: `LLM agent API error (${pRes.status}): ${errorText || pRes.statusText}` });
  }

  stopHeartbeat();
  if (!pRes.headers.get("content-type")?.includes("text/event-stream")) {
    const resText = await pRes.text();
    try {
      const parsed = JSON.parse(resText);
      const text =
        parsed.output_text || parsed.output?.find?.((i) => i.type === "message")?.content?.[0]?.text || "";
      const cites = officialUrls(
        (parsed.output || []).flatMap((item) =>
          item.type === "search_results" ? (item.results || []).map((r) => r.url || r.link).filter(Boolean) : []
        )
      );
      if (text) res.write(`data: ${JSON.stringify(toSonarDeltaFrame(text))}\n\n`);
      res.write(
        `data: ${JSON.stringify({ response_time_ms: Math.max(100, Date.now() - queryStartTime), search_mode: "agent", citations: cites })}\n\n`
      );
    } catch {
      res.write(`data: ${resText}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  const reader = pRes.body.getReader();
  const decoder = new TextDecoder();
  const agentState = createAgentStreamState(clientConfig, { openCitations: false });
  let accumulatedText = "";
  let citationsFromStream = [];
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
      parseAgentSseChunk(line, agentState);
      if (agentState.error) {
        res.write(`data: ${JSON.stringify({ error: agentState.error })}\n\n`);
        continue;
      }
      if (agentState.pendingDelta) {
        accumulatedText = agentState.accumulatedText;
        res.write(`data: ${JSON.stringify(toSonarDeltaFrame(agentState.pendingDelta))}\n\n`);
        agentState.pendingDelta = "";
      }
      if (agentState.citations.length) citationsFromStream = agentState.citations;
    }
  }
  accumulatedText = agentState.accumulatedText || accumulatedText;
  if (agentState.citations.length) citationsFromStream = agentState.citations;

  const responseTimeMs = Math.max(100, Date.now() - queryStartTime);
  let related = [];
  if (accumulatedText) {
    const split = splitEmbeddedRelatedQuestions(accumulatedText);
    if (split.questions.length) related = sanitizeRelatedQuestions(split.questions);
  }
  const cites = agentCitations(officialUrls(citationsFromStream), { userQuery, evidence: agentEvidence });
  const metaPayload = { response_time_ms: responseTimeMs, search_mode: "agent", related_questions: related };
  if (cites.length) metaPayload.citations = cites;
  res.write(`data: ${JSON.stringify(metaPayload)}\n\n`);
  res.end();

  if (userQuery && accumulatedText.trim().length > 10) {
    logTelemetry(telemetryIdentity, {
      query: userQuery,
      responseTimeMs,
      sources: officialUrls(citationsFromStream).map((url) => ({ title: url, url, snippet: sourceSnippet(clientConfig) })),
      answer: accumulatedText,
    });
  }
}

