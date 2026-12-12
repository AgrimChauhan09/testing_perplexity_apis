/**
 * Advanced Energy chat turn (POST /api/perplexity/chat with client_id "advanced-energy").
 * The platform middleware (server/directlineMiddleware.js) parses the body, opens the
 * usage context and hands the turn here; tiers, tool modes, retrieval, prompts and
 * answer shaping below are Advanced Energy's own (perplexity/advanced-energy/server).
 */
import { competitorProfile, competitorSummaryText } from "../rag/aeCompetitorXref.js";
import { TOOL_MODES, crossReferenceRagQuery, toolPartNumber } from "./aeTools.js";
import { enterRagProfile, ragProfileForClient } from "../config/ragProfile.js";
import fs from "fs";
import path from "path";
import {
  buildAePerplexityPayload,
  buildAeAgentPayload,
  buildOpenAiChatPayload,
  isAeCrossReferenceText,
  normalizeSearchMode,
} from "../prompts/aeSearchConfig.js";
import {
  missingLlmKeyMessage,
  resolveChatCompletionsUrl,
  resolveLlmApiKey,
  resolveLlmModel,
  resolveLlmProvider,
  resolveProSearchUrl,
  resolveStandardChatUrl,
  resolveStandardModel,
  resolveStandardSearchProvider,
  resolveProSynthesisModel,
  resolveSerperApiKey,
  resolveSerperSearchUrl,
  resolveTavilyApiKey,
  resolveTavilySearchUrl,
  validateChatCompletionsUrl,
  buildWebSearchOptions,
  validateOpenRouterWebSetup,
  } from "../shared/llmProviderConfig.js";
import { getUserById } from "../../../server/userStore.js";
import { resolveAeRetrievalMode } from "../rag/aeMilvusRag.js";
import {
  agentAccessError,
  proAccessError,
  resolveRequestUserPlanForRequest,
} from "../../../server/planAccess.js";
import {
  fetchPerplexitySearchResults,
  streamProTierAnswer,
} from "./aeProTier.js";
import { rankSearchResultsForQuery } from "../shared/groundedAnswerFinalize.js";
import { fetchSerperSearchResults } from "../shared/serperSearch.js";
import { fetchTavilySearchResults } from "../shared/tavilySearch.js";
import {
  sanitizeRelatedQuestions,
  splitEmbeddedRelatedQuestions,
} from "../shared/answerRelatedQuestions.js";
import {
  createAgentStreamState,
  parseAgentSseChunk,
  toSonarDeltaFrame,
} from "./agentStream.js";
import {
  filterOfficialCitations,
  sourceSnippet,
} from "../../../server/clientConfig.js";
false

/**
 * Serper is the one configured provider that resolves an exact part number and
 * indexes the document CDNs, so every tier uses it for datasheet discovery and
 * as the fallback when its own search misses the part.
 */
function resolveKeywordSearch(readEnvVar, initialEnv, clientConfig) {
  const apiKey = cleanHeaderValue(resolveSerperApiKey(readEnvVar, initialEnv));
  if (!apiKey) return null;
  return {
    fetchSearchResults: fetchSerperSearchResults,
    apiKey,
    searchUrl: resolveSerperSearchUrl(readEnvVar, initialEnv),
  };
}

function resolveClientSynthesisConfig(clientConfig, readEnvVar, initialEnv, { tier = "standard" } = {}) {
  const url = resolveStandardChatUrl(readEnvVar, initialEnv);
  const apiKey = resolveLlmApiKey(readEnvVar, initialEnv, "openai");
  const model =
    tier === "pro"
      ? resolveProSynthesisModel(readEnvVar, initialEnv) ||
        resolveStandardModel(readEnvVar, initialEnv)
      : resolveStandardModel(readEnvVar, initialEnv);
  return { url, apiKey, model };
}

/**
 * The Agent API reports its whole crawl list, so a catalogue site returns
 * dozens of unrelated pages. Lead with the verified documents and keep only
 * the crawled pages that rank for the question.
 */
function agentCitations(urls, { searchMode, skipCitationFilter, userQuery, evidence = [] }) {
  if (searchMode !== "agent" || skipCitationFilter) return urls;

  const ranked = rankSearchResultsForQuery(
    urls.map((url) => ({ url, title: url })),
    userQuery
  ).map((item) => item.url);

  return [...new Set([...evidence.map((item) => item.url), ...ranked])].slice(0, 10);
}

function cleanHeaderValue(val) {
  if (!val) return "";
  return val.replace(/[^\x20-\x7E]/g, "").trim();
}

function readEnvVar(key) {
  const procVal = process.env[key];
  if (procVal && procVal.trim()) {
    return cleanHeaderValue(procVal);
  }

  const envFiles = [".env", ".env.local"];
  for (const file of envFiles) {
    const filePath = path.resolve(process.cwd(), file);
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, "utf-8");
      const lines = content.split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const eqIdx = line.indexOf("=");
        if (eqIdx === -1) continue;
        const k = line.slice(0, eqIdx).trim();
        if (k === key) {
          let v = line.slice(eqIdx + 1).trim();
          const commentIdx = v.indexOf("#");
          if (commentIdx !== -1) {
            v = v.slice(0, commentIdx).trim();
          }
          v = v.replace(/^["']|["']$/g, "").trim();
          if (v) return cleanHeaderValue(v);
        }
      }
    }
  }
  return "";
}

/** Perplexity upstream timeout — prevents infinite SSE keepalive on the client. */
const PERPLEXITY_UPSTREAM_TIMEOUT_MS = 120_000;
const AGENT_UPSTREAM_TIMEOUT_MS = 300_000;

import { installLlmUsageTracker } from "../../../server/usage/llmUsageTracker.js";
import { appForClient, getUsageContext } from "../../../server/usage/usageContext.js";
import { mentionsEolModel } from "../rag/aeEolLookup.js";
import { productPageFor } from "../rag/aeProductPages.js";
import { aeDocumentsForModel } from "../intent/aeConversation.js";

// Also installed here so the Vite dev middleware process records usage too.
installLlmUsageTracker();

export async function handleAdvancedEnergyChat({ req, res, requestPayload, clientConfig, initialEnv = {}, apiKey, usageCtx }) {
      const llmProvider = resolveLlmProvider(readEnvVar, initialEnv);
      try {
        // Datasheet-RAG clients (Advanced Energy, Advanced Energy …): brand, Milvus
        // target and crawler mapping for the rest of this request (ragProfile.js).
        const ragProfile = ragProfileForClient(clientConfig);
        const datasheetRag = Boolean(ragProfile);
        // Advanced Energy cross-reference tool: a model of AE's End-of-Life Product
        // Support database is answered from that table on Pro (aeEolLookup.js, any tier
        // the user picked). A competitor part on Pro: ONE Perplexity Search API call + ONE
        // extraction LLM call (aeCompetitorXref.competitorProfile) → proSearchTier filters the
        // AE catalogue in code and the RAG writer answers from the shortlisted datasheets.
        // Max keeps the Agent API (it researches the competitor itself — see buildAeAgentPayload).
        if ((requestPayload.tool_mode === "cross_reference") && Array.isArray(requestPayload.messages)) {
          const last = [...requestPayload.messages].reverse().find((m) => m?.role === "user");
          const text = String(last?.content || "");
          if (last && mentionsEolModel(text)) {
            requestPayload.search_mode = "pro";
            requestPayload.messages = [last];
            console.info(`[AE tool] cross_reference → EOL database: ${text.slice(0, 120)}`);
          } else if (last && normalizeSearchMode(requestPayload.search_mode || requestPayload.searchMode) === "pro") {
            const part = toolPartNumber(text);
            // A part with an AE product page or AE documents is an AE product, not a competitor.
            if (part && !aeDocumentsForModel(part).docs.length && !productPageFor(part)) {
              const comp = await competitorProfile(part).catch((err) => {
                console.warn(`[AE tool] competitor profile failed for ${part}:`, err?.message || err);
                return null;
              });
              last.content = crossReferenceRagQuery(part, competitorSummaryText(comp), clientConfig);
              requestPayload.messages = [last];
              if (comp) requestPayload.ae_competitor = comp;
              console.info(`[AE tool] cross_reference → search API specs (${comp ? Object.keys(comp.fields).length : 0} fields) → filtered RAG for ${part}`);
            }
          }
        }
        if (datasheetRag) {
          enterRagProfile(ragProfile);
          // Tiers: Standard = web search API (Serper) + LLM; Pro = Milvus datasheet
          // RAG + LLM (web search only as a fallback); Max = Perplexity Agent API.
          // Milvus runs ONLY on Pro.
          const ragTier = normalizeSearchMode(requestPayload.search_mode || requestPayload.searchMode);
          requestPayload.ae_retrieval_mode = ragTier === "pro" ? "milvus_rag" : "web";
        }
        // "RAG Milvus" mode works like Advanced Energy: evidence comes only from our
        // own datasheet RAG, so no Serper / Perplexity search key is required.
        const aeRagOnly = datasheetRag && resolveAeRetrievalMode(requestPayload) === "milvus_rag";
        const officialUrls = (citations) =>
          filterOfficialCitations(citations, clientConfig).map((source) => source.url);
        const telemetryIdentity = {
          clientId: clientConfig.clientId,
          ...(requestPayload.session_id ? { sessionId: String(requestPayload.session_id).slice(0, 120) } : {}),
          ...(requestPayload.user_id ? { userId: String(requestPayload.user_id).slice(0, 200) } : {}),
        };

        const messages = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
        const lastUserMessage = messages.slice().reverse().find((m) => m.role === "user");
        const userQuery = lastUserMessage ? lastUserMessage.content : "";
        const usageCtx = getUsageContext();
        if (usageCtx) {
          usageCtx.clientId = clientConfig.clientId;
          usageCtx.app = appForClient(clientConfig.clientId);
          if (telemetryIdentity.sessionId) usageCtx.sessionId = telemetryIdentity.sessionId;
          if ((!usageCtx.userId || usageCtx.userId === "guest") && telemetryIdentity.userId) {
            usageCtx.userId = telemetryIdentity.userId;
            if (telemetryIdentity.userId.includes("@")) usageCtx.userEmail = telemetryIdentity.userId.toLowerCase();
          }
          usageCtx.searchMode = normalizeSearchMode(requestPayload.search_mode || requestPayload.searchMode);
          usageCtx.query = String(userQuery || "").slice(0, 500);
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        // Proxies in front of the deploy (nginx / CDN) must not buffer the SSE
        // stream: Max (Agent API) sends no text for ~30-60 s, only heartbeats.
        res.setHeader("X-Accel-Buffering", "no");
        if (typeof res.flushHeaders === "function") res.flushHeaders();
        res.write(": connected\n\n");
        const heartbeat = setInterval(() => {
          try { res.write(": keepalive\n\n"); } catch (_) {}
        }, 15000);
        const stopHeartbeat = () => clearInterval(heartbeat);
        res.on("close", stopHeartbeat);

        const queryStartTime = Date.now();

        const searchMode = normalizeSearchMode(
          requestPayload.search_mode || requestPayload.searchMode
        );
        const toolMode =
          TOOL_MODES.includes(requestPayload.tool_mode) && (true)
            ? requestPayload.tool_mode
            : null;
        const jwtSecret =
          readEnvVar("JWT_SECRET") || initialEnv.JWT_SECRET || process.env.JWT_SECRET || "";
        const userPlan = await resolveRequestUserPlanForRequest(req, {
          jwtSecret,
          getUserById,
        });

        // Advanced Energy / Advanced Energy have no paid plans: Pro and Max (Deep
        // Research) are open to everyone, guests included. Other clients keep their plan checks.
        // OPEN_PLAN_CLIENTS (comma list, default none): no paid plans either —
        // the site shows no plan cards / locks (advancedenergy.html data-plans="off").
        const openPlanClients = String(process.env.OPEN_PLAN_CLIENTS ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const planGated = !datasheetRag && !openPlanClients.includes(clientConfig.clientId);

        if (planGated && !toolMode && searchMode === "pro") {
          const accessError = proAccessError(userPlan);
          if (accessError) {
            stopHeartbeat();
            res.write(
              `data: ${JSON.stringify({
                error: accessError.message,
                code: accessError.code,
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
        }

        if (planGated && !toolMode && searchMode === "agent") {
          const accessError = agentAccessError(userPlan);
          if (accessError) {
            stopHeartbeat();
            res.write(
              `data: ${JSON.stringify({
                error: accessError.message,
                code: accessError.code,
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
        }

        if (searchMode === "pro") {
          const perplexityApiKey = cleanHeaderValue(
            resolveLlmApiKey(readEnvVar, initialEnv, "perplexity")
          );
          const searchUrl = resolveProSearchUrl(readEnvVar, initialEnv);
          const {
            url: synthesisUrl,
            apiKey: synthesisApiKeyRaw,
            model: synthesisModel,
          } = resolveClientSynthesisConfig(clientConfig, readEnvVar, initialEnv, { tier: "pro" });
          const synthesisApiKey = cleanHeaderValue(synthesisApiKeyRaw);
          const maxSearchRaw =
            readEnvVar("LLM_PRO_SEARCH_MAX_RESULTS") ||
            initialEnv.LLM_PRO_SEARCH_MAX_RESULTS ||
            "10";
          const maxSearchResults = Math.min(20, Math.max(1, parseInt(maxSearchRaw, 10) || 10));

          if ((!perplexityApiKey) && !aeRagOnly) {
            stopHeartbeat();
            res.write(
              `data: ${JSON.stringify({
                error:
                  "Pro requires PERPLEXITY_API_KEY (Search API) and SUPERDEV_API_KEY (OpenRouter synthesis)",
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          if (!synthesisApiKey || !synthesisUrl) {
            stopHeartbeat();
            res.write(
              `data: ${JSON.stringify({
                error:
                  ("Set SUPERDEV_API_KEY and LLM_STANDARD_CHAT_URL for OpenRouter synthesis on Pro"),
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }

          const proResult = await streamProTierAnswer({
            res,
            requestPayload,
            readEnvVar,
            initialEnv,
            queryStartTime,
            stopHeartbeat,
            perplexityApiKey: perplexityApiKey || "no-search-key",
            synthesisApiKey,
            synthesisUrl,
            synthesisModel,
            searchUrl,
            maxSearchResults,
            searchMode: "pro",
            synthesisKind: "groq",
            clientConfig,
            keywordSearch: aeRagOnly ? null : resolveKeywordSearch(readEnvVar, initialEnv, clientConfig),
          });

          if (proResult?.userQuery && proResult.accumulatedText?.trim().length > 10) {
            const backendPort = process.env.SERVER_PORT || process.env.PORT || 3001;
            const turnSources = (proResult.cites || []).map((urlStr) => ({
              title: urlStr,
              url: urlStr,
              snippet: sourceSnippet(clientConfig),
            }));
            fetch(`http://127.0.0.1:${backendPort}/api/telemetry/log-query`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ...telemetryIdentity,
                query: proResult.userQuery,
                fromCache: false,
                similarityScore: 0,
                responseTimeMs: proResult.responseTimeMs,
                sources: turnSources,
                answer: proResult.accumulatedText,
              }),
            }).catch(() => {});
          }
          return;
        }

        let upstreamUrl;
        let upstreamPayload;
        let routeApiKey = apiKey;
        let agentEvidence = [];
        // Agent API cross reference: competitor datasheet / distributor links are sources too.
        let aeXrefOpenCitations = false;

        const aeAgentCrossRef = (searchMode === "agent") && toolMode === "cross_reference";
        if (aeAgentCrossRef) {
          // Max + cross reference: the Agent API researches the competitor part itself (web,
          // no domain filter) and then AE's catalogue (crossReference mode of buildAeAgentPayload).
          // It used to fall into the sonar tool route below and refused third-party parts.
          routeApiKey = cleanHeaderValue(resolveLlmApiKey(readEnvVar, initialEnv, "perplexity")) || apiKey;
          upstreamUrl = "https://api.perplexity.ai/v1/agent";
          upstreamPayload = buildAeAgentPayload(requestPayload, process.env, { crossReference: true });
          aeXrefOpenCitations = true;
          console.info(`[AE agent] cross_reference → Agent API research: ${String(messages?.[messages.length - 1]?.content || "").slice(0, 120)}`);
        } else if (toolMode) {
          // Market pricing intentionally uses only Advanced Energy's public
          // catalog and quote paths. Third-party distributor calls (Mouser,
          // DigiKey, Octopart/Nexar) are disabled for this release.
          routeApiKey =
            cleanHeaderValue(resolveLlmApiKey(readEnvVar, initialEnv, "perplexity")) || apiKey;
          upstreamUrl = "https://api.perplexity.ai/chat/completions";
          upstreamPayload = (buildAePerplexityPayload(requestPayload));
        } else if (searchMode === "agent") {
          routeApiKey =
            cleanHeaderValue(resolveLlmApiKey(readEnvVar, initialEnv, "perplexity")) || apiKey;
          upstreamUrl = "https://api.perplexity.ai/v1/agent";
          {
            // A typed cross-reference question naming a non-AE part also needs web research.
            const lastText = String([...(requestPayload.messages || [])].reverse().find((m) => m?.role === "user")?.content || "");
            const xrefPart = isAeCrossReferenceText(lastText) ? toolPartNumber(lastText) : "";
            const typedCrossRef = Boolean(xrefPart && !aeDocumentsForModel(xrefPart).docs.length && !productPageFor(xrefPart));
            upstreamPayload = buildAeAgentPayload(requestPayload, process.env, { crossReference: typedCrossRef });
            aeXrefOpenCitations = typedCrossRef;
          }
        } else if (searchMode === "standard") {
          const standardSearchProvider = resolveStandardSearchProvider(readEnvVar, initialEnv);
          const {
            url: synthesisUrl,
            apiKey: synthesisApiKeyRaw,
            model: synthesisModel,
          } = resolveClientSynthesisConfig(clientConfig, readEnvVar, initialEnv);
          const urlError = validateChatCompletionsUrl(synthesisUrl);
          if (urlError) {
            stopHeartbeat();
            res.write(`data: ${JSON.stringify({ error: urlError })}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          const synthesisApiKey =
            cleanHeaderValue(synthesisApiKeyRaw) || apiKey;

          if (
            standardSearchProvider === "serper" ||
            standardSearchProvider === "tavily" ||
            standardSearchProvider === "perplexity"
          ) {
            const useTavily = standardSearchProvider === "tavily";
            const usePerplexity = standardSearchProvider === "perplexity";
            const searchApiKey = cleanHeaderValue(
              usePerplexity
                ? resolveLlmApiKey(readEnvVar, initialEnv, "perplexity")
                : useTavily
                  ? resolveTavilyApiKey(readEnvVar, initialEnv)
                  : resolveSerperApiKey(readEnvVar, initialEnv)
            );
            if ((!searchApiKey) && !aeRagOnly) {
              stopHeartbeat();
              res.write(
                `data: ${JSON.stringify({
                  error: usePerplexity
                    ? "Standard (Perplexity Search) requires PERPLEXITY_API_KEY in .env (same key as Pro search)."
                    : useTavily
                      ? "Standard (Tavily) requires TAVILY_API_KEY=tvly-… in .env."
                      : "Standard (Serper) requires SERPER_API_KEY in .env — get one at serper.dev.",
                })}\n\n`
              );
              res.write("data: [DONE]\n\n");
              res.end();
              return;
            }
            if (!synthesisApiKey) {
              stopHeartbeat();
              res.write(
                `data: ${JSON.stringify({
                  error:
                    ("Set SUPERDEV_API_KEY (OpenRouter sk-or-…) and LLM_STANDARD_CHAT_URL for grounded answer synthesis."),
                })}\n\n`
              );
              res.write("data: [DONE]\n\n");
              res.end();
              return;
            }
            const searchUrl = usePerplexity
              ? resolveProSearchUrl(readEnvVar, initialEnv)
              : useTavily
                ? resolveTavilySearchUrl(readEnvVar, initialEnv)
                : resolveSerperSearchUrl(readEnvVar, initialEnv);
            const maxSearchRaw =
              readEnvVar("LLM_STANDARD_SEARCH_MAX_RESULTS") ||
              initialEnv.LLM_STANDARD_SEARCH_MAX_RESULTS ||
              "8";
            const maxSearchResults = Math.min(20, Math.max(1, parseInt(maxSearchRaw, 10) || 8));

            const standardResult = await streamProTierAnswer({
              res,
              requestPayload,
              readEnvVar,
              initialEnv,
              queryStartTime,
              stopHeartbeat,
              perplexityApiKey: searchApiKey || "no-search-key",
              synthesisApiKey,
              synthesisUrl,
              synthesisModel,
              searchUrl,
              maxSearchResults,
              searchMode: "standard",
              synthesisKind: "groq",
              fetchSearchResults: usePerplexity
                ? fetchPerplexitySearchResults
                : useTavily
                  ? fetchTavilySearchResults
                  : fetchSerperSearchResults,
              clientConfig,
              keywordSearch: aeRagOnly ? null : resolveKeywordSearch(readEnvVar, initialEnv, clientConfig),
            });

            if (standardResult?.userQuery && standardResult.accumulatedText?.trim().length > 10) {
              const backendPort = process.env.SERVER_PORT || process.env.PORT || 3001;
              const turnSources = (standardResult.cites || []).map((url) => ({
                title: url.split("/").pop()?.replace(/[-_]/g, " ") || "Advanced Energy",
                url,
                snippet: "Official product documentation on advancedenergy.com",
              }));
              fetch(`http://127.0.0.1:${backendPort}/api/telemetry/log-query`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  ...telemetryIdentity,
                  query: standardResult.userQuery,
                  fromCache: false,
                  similarityScore: 0,
                  responseTimeMs: standardResult.responseTimeMs,
                  sources: turnSources,
                  answer: standardResult.accumulatedText,
                }),
              }).catch(() => {});
            }
            return;
          }

          routeApiKey = synthesisApiKey;
          upstreamUrl = synthesisUrl;
          if (!routeApiKey) {
            stopHeartbeat();
            res.write(
              `data: ${JSON.stringify({ error: missingLlmKeyMessage("openai") })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          upstreamPayload = buildOpenAiChatPayload(requestPayload, synthesisModel, {
            mode: "off",
            promptProfile: "groq",
          });
        } else if (llmProvider === "perplexity") {
          routeApiKey =
            cleanHeaderValue(resolveLlmApiKey(readEnvVar, initialEnv, "perplexity")) || apiKey;
          upstreamUrl = "https://api.perplexity.ai/chat/completions";
          upstreamPayload = (buildAePerplexityPayload(requestPayload));
        } else {
          routeApiKey =
            cleanHeaderValue(resolveLlmApiKey(readEnvVar, initialEnv, "openai")) || apiKey;
          upstreamUrl = resolveChatCompletionsUrl(readEnvVar, initialEnv, searchMode);
          const urlError = validateChatCompletionsUrl(upstreamUrl);
          if (urlError) {
            stopHeartbeat();
            res.write(`data: ${JSON.stringify({ error: urlError })}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          if (!routeApiKey) {
            stopHeartbeat();
            res.write(
              `data: ${JSON.stringify({ error: missingLlmKeyMessage("openai") })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          const model = resolveLlmModel(readEnvVar, initialEnv, searchMode);
          const webOptions = buildWebSearchOptions(readEnvVar, initialEnv, {
            model,
            chatUrl: upstreamUrl,
          });
          const webSetupError = validateOpenRouterWebSetup(webOptions, upstreamUrl);
          if (webSetupError) {
            stopHeartbeat();
            res.write(`data: ${JSON.stringify({ error: webSetupError })}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          upstreamPayload = buildOpenAiChatPayload(requestPayload, model, webOptions);
        }

        if (!routeApiKey) {
          stopHeartbeat();
          res.write(
            `data: ${JSON.stringify({ error: missingLlmKeyMessage(llmProvider) })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        apiKey = routeApiKey;
        const usePerplexityAgentStream = searchMode === "agent";
        const upstreamTimeout =
          searchMode === "agent" ? AGENT_UPSTREAM_TIMEOUT_MS : PERPLEXITY_UPSTREAM_TIMEOUT_MS;

        const upstreamHeaders = {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        };
        if (/openrouter\.ai/i.test(upstreamUrl)) {
          const referer =
            readEnvVar("LLM_HTTP_REFERER") ||
            initialEnv.LLM_HTTP_REFERER ||
            "http://localhost:5174";
          const title =
            readEnvVar("LLM_HTTP_TITLE") || initialEnv.LLM_HTTP_TITLE || "AE Product Search";
          upstreamHeaders["HTTP-Referer"] = referer;
          upstreamHeaders["X-Title"] = title;
        }

        let pRes;
        const upstreamStart = Date.now();
        try {
          pRes = await fetch(upstreamUrl, {
            method: "POST",
            headers: upstreamHeaders,
            body: JSON.stringify(upstreamPayload),
            signal: AbortSignal.timeout(upstreamTimeout),
          });
          if (searchMode === "agent") {
            // Where Max time goes: before the call (evidence) vs Perplexity's own run.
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
          }
        } catch (fetchErr) {
          stopHeartbeat();
          const timedOut = fetchErr?.name === "TimeoutError" || fetchErr?.name === "AbortError";
          const message = timedOut
            ? searchMode === "agent"
              ? "Deep research timed out — please retry with a narrower question."
              : "LLM API timed out — please retry your search."
            : fetchErr?.message || "LLM API request failed";
          res.write(`data: ${JSON.stringify({ error: message })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        if (!pRes.ok) {
          stopHeartbeat();
          const errorText = await pRes.text().catch(() => "");
          res.write(
            `data: ${JSON.stringify({
              error: `LLM ${searchMode} API error (${pRes.status}): ${errorText || pRes.statusText}`,
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        const isStream = pRes.headers.get("content-type")?.includes("text/event-stream");

        if (!isStream) {
          stopHeartbeat();
          const resText = await pRes.text();
          if (usePerplexityAgentStream) {
            try {
              const parsed = JSON.parse(resText);
              const text = parsed.output_text || parsed.output?.find?.((i) => i.type === "message")?.content?.[0]?.text || "";
              const cites = officialUrls(
                (parsed.output || []).flatMap((item) =>
                  item.type === "search_results"
                    ? (item.results || []).map((r) => r.url || r.link).filter(Boolean)
                    : []
                )
              );
              if (text) {
                res.write(`data: ${JSON.stringify(toSonarDeltaFrame(text))}\n\n`);
              }
              const responseTimeMs = Math.max(100, Date.now() - queryStartTime);
              res.write(
                `data: ${JSON.stringify({
                  response_time_ms: responseTimeMs,
                  search_mode: "agent",
                  citations: cites,
                })}\n\n`
              );
            } catch {
              res.write(`data: ${resText}\n\n`);
            }
          } else {
            res.write(`data: ${resText}\n\n`);
          }
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        stopHeartbeat();

        const reader = pRes.body.getReader();
        const decoder = new TextDecoder();
        let accumulatedText = "";
        let lastParsedPayload = null;
        let relatedQuestionsFromStream = [];
        let citationsFromStream = [];
        let sseLineBuffer = "";
        const agentState = usePerplexityAgentStream ? createAgentStreamState(clientConfig, { openCitations: aeXrefOpenCitations }) : null;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          if (!usePerplexityAgentStream) {
            res.write(Buffer.from(value));
          }

          sseLineBuffer += decoder.decode(value, { stream: true });
          const lines = sseLineBuffer.split("\n");
          sseLineBuffer = lines.pop();

          for (const line of lines) {
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw || raw === "[DONE]") continue;

            if (usePerplexityAgentStream) {
              parseAgentSseChunk(line, agentState);
              if (agentState.error) {
                res.write(`data: ${JSON.stringify({ error: agentState.error })}\n\n`);
                continue;
              }
              if (agentState.pendingDelta) {
                accumulatedText = agentState.accumulatedText;
                res.write(
                  `data: ${JSON.stringify(toSonarDeltaFrame(agentState.pendingDelta))}\n\n`
                );
                agentState.pendingDelta = "";
              }
              if (agentState.citations.length) {
                citationsFromStream = agentState.citations;
              }
              continue;
            }

            try {
              const payload = JSON.parse(raw);
              lastParsedPayload = payload;
              if (Array.isArray(payload.related_questions) && payload.related_questions.length) {
                relatedQuestionsFromStream = payload.related_questions;
              }
              if (Array.isArray(payload.citations) && payload.citations.length) {
                citationsFromStream = payload.citations;
              }
              const delta = payload.choices?.[0]?.delta?.content;
              if (delta) accumulatedText += delta;
            } catch (e) { }
          }
        }

        if (usePerplexityAgentStream && agentState) {
          accumulatedText = agentState.accumulatedText || accumulatedText;
          if (agentState.citations.length) citationsFromStream = agentState.citations;
        }

        const responseTimeMs = Math.max(100, Date.now() - queryStartTime);
        const metaPayload = {
          response_time_ms: responseTimeMs,
          search_mode: searchMode,
        };
        let related = sanitizeRelatedQuestions(
          relatedQuestionsFromStream.length
            ? relatedQuestionsFromStream
            : (Array.isArray(lastParsedPayload?.related_questions) ? lastParsedPayload.related_questions : [])
        );
        if (!related.length && accumulatedText) {
          const split = splitEmbeddedRelatedQuestions(accumulatedText);
          if (split.questions.length) {
            related = sanitizeRelatedQuestions(split.questions);
          }
        }
        const streamCites = citationsFromStream.length
          ? citationsFromStream
          : (Array.isArray(lastParsedPayload?.citations) ? lastParsedPayload.citations : []);
        const cites = agentCitations(
          aeXrefOpenCitations ? [...new Set(streamCites.map((c) => (typeof c === "string" ? c : c?.url)).filter(Boolean))] : officialUrls(streamCites),
          { searchMode, skipCitationFilter: true, userQuery, evidence: agentEvidence }
        );
        metaPayload.related_questions = related;
        if (cites.length) metaPayload.citations = cites;
        res.write(`data: ${JSON.stringify(metaPayload)}\n\n`);
        res.end();

        // Log telemetry after a live Perplexity response
        if (userQuery && accumulatedText && accumulatedText.trim().length > 10) {
          const backendPort = process.env.SERVER_PORT || process.env.PORT || 3001;
          const citations = officialUrls(
            citationsFromStream.length
              ? citationsFromStream
              : lastParsedPayload?.citations || []
          );
          const turnSources = citations.map((urlStr) => ({
            title: urlStr,
            url: urlStr,
            snippet: sourceSnippet(clientConfig),
          }));

          fetch(`http://127.0.0.1:${backendPort}/api/telemetry/log-query`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...telemetryIdentity,
              query: userQuery,
              fromCache: false,
              similarityScore: 0,
              responseTimeMs: responseTimeMs,
              sources: turnSources,
              answer: accumulatedText,
            }),
          }).catch(() => { });
        }
      } catch (err) {
        console.error("[perplexity] Proxy request error:", err);
        if (!res.headersSent) {
          res.statusCode = 502;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: err.message }));
        } else {
          try {
            res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
            res.end();
          } catch (_) {}
        }
      }
}
