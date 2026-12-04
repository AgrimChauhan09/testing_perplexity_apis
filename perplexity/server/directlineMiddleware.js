import { competitorProfile, competitorSummaryText } from "./aeCompetitorXref.js";
import { TOOL_MODES, buildCompanyToolPerplexityPayload, companyToolQuery, companyToolRoute, crossReferenceRagQuery, sourcePartFacts, toolPartNumber } from "./companyTools.js";
import { enterRagProfile, ragProfileForClient } from "./ragProfile.js";
import fs from "fs";
import path from "path";
import {
  buildAePerplexityPayload,
  buildAeAgentPayload,
  buildOpenAiChatPayload,
  isAeCrossReferenceText,
  normalizeSearchMode,
} from "./aeSearchConfig.js";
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
  resolveRochesterSynthesisConfig,
} from "./llmProviderConfig.js";
import {
  isRochesterPipelineDebug,
  logRochesterPipeline,
  summarizeUiMessages,
} from "../rochester/server/core/rochesterPipelineDebug.js";
import { getUserById } from "./userStore.js";
import { resolveAeRetrievalMode } from "./aeMilvusRag.js";
import {
  agentAccessError,
  proAccessError,
  resolveRequestUserPlanForRequest,
} from "./planAccess.js";
import {
  collectPartEvidence,
  fetchPerplexitySearchResults,
  formatEvidenceForAgent,
  groundedPromptForClient,
  streamProTierAnswer,
} from "./proSearchTier.js";
import {
  fetchRochesterCommerceSearchResults,
  usesRochesterCatalog,
} from "../rochester/server/catalog/rochesterCatalog.js";
import { resolveGroundedSearchQuery } from "./conversationContext.js";
import { rankSearchResultsForQuery } from "./groundedAnswerFinalize.js";
import { fetchSerperSearchResults } from "./serperSearch.js";
import { fetchTavilySearchResults } from "./tavilySearch.js";
import {
  sanitizeRelatedQuestions,
  splitEmbeddedRelatedQuestions,
} from "./answerRelatedQuestions.js";
import {
  createAgentStreamState,
  parseAgentSseChunk,
  toSonarDeltaFrame,
} from "./aeAgentStream.js";
import {
  buildAgentPayload,
  buildPerplexityPayload,
  filterOfficialCitations,
  getClientConfig,
  sourceSnippet,
} from "./clientConfig.js";
import { handleRochesterChat, isRochesterClient } from "../rochester/server/chat/rochesterChatHandler.js";
export const CACHE_ENABLED = false;

function withClientPrompt(payload, clientConfig, options = {}) {
  const prompt = groundedPromptForClient(clientConfig, options);
  if (Array.isArray(payload.messages)) {
    payload.messages = payload.messages.map((message, index) =>
      index === 0 && message?.role === "system" ? { ...message, content: prompt } : message
    );
  }
  if (payload.instructions) payload.instructions = prompt;
  return payload;
}

/**
 * Serper is the one configured provider that resolves an exact part number and
 * indexes the document CDNs, so every tier uses it for datasheet discovery and
 * as the fallback when its own search misses the part.
 */
function resolveKeywordSearch(readEnvVar, initialEnv, clientConfig) {
  if (clientConfig && usesRochesterCatalog(clientConfig)) {
    return {
      fetchSearchResults: (opts) =>
        fetchRochesterCommerceSearchResults({
          query: opts.query,
          maxResults: opts.maxResults,
          clientConfig,
        }),
      apiKey: "rochester-commerce",
      searchUrl: clientConfig.catalog?.origin || "https://www.rocelec.com",
    };
  }
  const apiKey = cleanHeaderValue(resolveSerperApiKey(readEnvVar, initialEnv));
  if (!apiKey) return null;
  return {
    fetchSearchResults: fetchSerperSearchResults,
    apiKey,
    searchUrl: resolveSerperSearchUrl(readEnvVar, initialEnv),
  };
}

function resolveClientSynthesisConfig(clientConfig, readEnvVar, initialEnv, { tier = "standard" } = {}) {
  if (clientConfig?.clientId === "rochester-electronics") {
    return resolveRochesterSynthesisConfig(readEnvVar, initialEnv);
  }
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
function agentCitations(urls, { searchMode, isAdvancedEnergy, userQuery, evidence = [] }) {
  if (searchMode !== "agent" || isAdvancedEnergy) return urls;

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

export { sanitizeRelatedQuestions } from "./answerRelatedQuestions.js";

import { installLlmUsageTracker } from "./usage/llmUsageTracker.js";
import { appForClient, getUsageContext } from "./usage/usageContext.js";
import { runUsageTurn } from "./usage/usageTurn.js";
import { mentionsEolModel } from "./aeEolLookup.js";
import { productPageFor } from "./aeProductPages.js";
import { aeDocumentsForModel } from "./aeConversation.js";

// Also installed here so the Vite dev middleware process records usage too.
installLlmUsageTracker();

export function createDirectLineMiddleware(initialEnv = {}) {
  return async function directLineMiddleware(req, res, next) {
    const url = req.originalUrl || req.url || "";

    // One usage context per chat turn: every LLM call below is billed to it.
    if (
      req.method === "POST" &&
      (url === "/api/perplexity/chat" || url.startsWith("/api/perplexity/chat?")) &&
      !getUsageContext()
    ) {
      return runUsageTurn(req, res, () => directLineMiddleware(req, res, next), { route: "/api/perplexity/chat" });
    }

    if (url === "/api/directline/token" || url.startsWith("/api/directline/token?")) {
      if (req.method !== "POST") {
        res.statusCode = 405;
        res.end("Method Not Allowed");
        return;
      }

      const secret = cleanHeaderValue(
        readEnvVar("DIRECT_LINE_SECRET") || initialEnv.DIRECT_LINE_SECRET
      );
      const tokenEndpoint =
        cleanHeaderValue(
          readEnvVar("DIRECT_LINE_TOKEN_ENDPOINT") ||
          initialEnv.DIRECT_LINE_TOKEN_ENDPOINT
        ) ||
        "https://directline.botframework.com/v3/directline/tokens/generate";

      if (!secret) {
        console.error("[directline] DIRECT_LINE_SECRET is missing/empty after cleaning — check .env");
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            error: "Missing DIRECT_LINE_SECRET in .env",
          })
        );
        return;
      }

      try {
        const tokenRes = await fetch(tokenEndpoint, {
          method: "POST",
          headers: { Authorization: `Bearer ${secret}` },
        });

        const body = await tokenRes.text();

        if (!tokenRes.ok) {
          // Surface the real reason (bad/expired secret, wrong endpoint, etc.)
          // instead of letting the client guess from a bare 401/403.
          console.error(
            `[directline] /tokens/generate failed with ${tokenRes.status}: ${body}`
          );
        }

        res.statusCode = tokenRes.status;
        res.setHeader("Content-Type", "application/json");
        res.end(body);
      } catch (err) {
        console.error("[directline] token fetch threw:", err);
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (url.startsWith("/api/directline-api/")) {
      const targetPath = url.replace("/api/directline-api", "/v3/directline");
      const targetUrl = `https://directline.botframework.com${targetPath}`;

      try {
        const headers = {};
        if (req.headers.authorization) {
          headers.Authorization = req.headers.authorization;
        } else {
          console.warn(`[directline] proxying ${req.method} ${targetPath} without an Authorization header`);
        }
        if (req.headers["content-type"]) {
          headers["Content-Type"] = req.headers["content-type"];
        }

        let body;
        if (req.method !== "GET" && req.method !== "HEAD") {
          body = await readRequestBody(req);
        }

        const proxyRes = await fetch(targetUrl, {
          method: req.method,
          headers,
          body: body && body.length ? body : undefined,
        });

        if (!proxyRes.ok) {
          const cloned = proxyRes.clone();
          const detail = await cloned.text().catch(() => "");
          console.error(
            `[directline] ${req.method} ${targetPath} -> ${proxyRes.status}: ${detail}`
          );
        }

        res.statusCode = proxyRes.status;
        proxyRes.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (
            lower !== "transfer-encoding" &&
            lower !== "content-encoding" &&
            lower !== "content-length"
          ) {
            res.setHeader(key, value);
          }
        });

        const proxyBody = await proxyRes.arrayBuffer();
        res.setHeader("Content-Length", Buffer.byteLength(proxyBody));
        res.end(Buffer.from(proxyBody));
      } catch (err) {
        console.error(`[directline] proxy to ${targetUrl} threw:`, err);
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (url === "/api/perplexity/chat" || url.startsWith("/api/perplexity/chat?")) {
      if (req.method !== "POST") {
        res.statusCode = 405;
        res.end("Method Not Allowed");
        return;
      }

      const llmProvider = resolveLlmProvider(readEnvVar, initialEnv);
      let apiKey = cleanHeaderValue(resolveLlmApiKey(readEnvVar, initialEnv, llmProvider));

      if (req.headers.authorization) {
        const clientAuth = cleanHeaderValue(
          req.headers.authorization.replace(/^Bearer\s+/i, "")
        );
        if (clientAuth) apiKey = clientAuth;
      }

      try {
        const bodyBuffer = await readRequestBody(req);
        let requestPayload = {};
        try {
          requestPayload = JSON.parse(bodyBuffer.toString("utf-8"));
        } catch (e) { }
        const clientConfig = getClientConfig(requestPayload.client_id || requestPayload.clientId);
        // Rochester Electronics has its own chat pipeline (perplexity/rochester/server).
        if (isRochesterClient(clientConfig)) {
          const usageCtx = getUsageContext();
          if (usageCtx) {
            usageCtx.clientId = clientConfig.clientId;
            usageCtx.app = appForClient(clientConfig.clientId);
            if (requestPayload.session_id) usageCtx.sessionId = String(requestPayload.session_id).slice(0, 120);
            const uid = requestPayload.user_id ? String(requestPayload.user_id).slice(0, 200) : "";
            if ((!usageCtx.userId || usageCtx.userId === "guest") && uid) {
              usageCtx.userId = uid;
              if (uid.includes("@")) usageCtx.userEmail = uid.toLowerCase();
            }
          }
          await handleRochesterChat({ req, res, requestPayload, clientConfig, initialEnv, apiKey, usageCtx });
          return;
        }
        const isAdvancedEnergy = clientConfig.clientId === "advanced-energy";
        // Datasheet-RAG clients (Advanced Energy, Miller MMIC …): brand, Milvus
        // target and crawler mapping for the rest of this request (ragProfile.js).
        const ragProfile = ragProfileForClient(clientConfig);
        const datasheetRag = Boolean(ragProfile);
        // Company sites (Rochester / Miller / SEI / Littelfuse) get AE's three tool modes.
        // "rag" route: the client's Pro pipeline with the request rephrased for the tool;
        // "perplexity" route: brand-only cross-reference prompt (see companyTools.js).
        const companyToolRouteName =
          !isAdvancedEnergy && TOOL_MODES.includes(requestPayload.tool_mode)
            ? companyToolRoute(requestPayload.tool_mode, clientConfig)
            : null;
        if (companyToolRouteName === "rag" && Array.isArray(requestPayload.messages)) {
          const last = [...requestPayload.messages].reverse().find((m) => m?.role === "user");
          if (last) last.content = companyToolQuery(requestPayload.tool_mode, last.content, clientConfig);
          // A cross reference / pricing lookup is self-contained. With the thread history the
          // previous turn's part leaked in (R5F104FDAFP10 answered as "closest match
          // AM29F400BB-55EF" — the part asked one turn earlier) and the near-miss template
          // replaced the cross-reference finder. Only this turn's request is sent.
          if (last && requestPayload.tool_mode !== "product_recommendation") requestPayload.messages = [last];
          requestPayload.search_mode = "pro";
          console.info(`[Company tool] ${clientConfig.clientId} ${requestPayload.tool_mode} → RAG: ${String(last?.content || "").slice(0, 160)}`);
        } else if (companyToolRouteName === "rag_facts" && Array.isArray(requestPayload.messages)) {
          const last = [...requestPayload.messages].reverse().find((m) => m?.role === "user");
          const part = toolPartNumber(last?.content || "") || String(last?.content || "").trim();
          const facts = await sourcePartFacts(part, cleanHeaderValue(resolveLlmApiKey(readEnvVar, initialEnv, "perplexity")));
          if (last) last.content = crossReferenceRagQuery(part, facts, clientConfig);
          if (last) requestPayload.messages = [last];
          requestPayload.search_mode = "pro";
          console.info(`[Company tool] ${clientConfig.clientId} ${requestPayload.tool_mode} → web specs (${facts.length} chars) → RAG for ${part}`);
        } else if (companyToolRouteName === "perplexity") {
          // The Pro branch runs before the tool branch: send the turn to the tool route.
          requestPayload.search_mode = "standard";
          console.info(`[Company tool] ${clientConfig.clientId} ${requestPayload.tool_mode} → Perplexity tool prompt`);
        }
        // Advanced Energy cross-reference tool: a model of AE's End-of-Life Product
        // Support database is answered from that table on Pro (aeEolLookup.js, any tier
        // the user picked). A competitor part on Pro: ONE Perplexity Search API call + ONE
        // extraction LLM call (aeCompetitorXref.competitorProfile) → proSearchTier filters the
        // AE catalogue in code and the RAG writer answers from the shortlisted datasheets.
        // Max keeps the Agent API (it researches the competitor itself — see buildAeAgentPayload).
        if (isAdvancedEnergy && requestPayload.tool_mode === "cross_reference" && Array.isArray(requestPayload.messages)) {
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
        // "RAG Milvus" mode works like Rochester: evidence comes only from our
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
          TOOL_MODES.includes(requestPayload.tool_mode) && (isAdvancedEnergy || companyToolRouteName === "perplexity")
            ? requestPayload.tool_mode
            : null;
        const jwtSecret =
          readEnvVar("JWT_SECRET") || initialEnv.JWT_SECRET || process.env.JWT_SECRET || "";
        const userPlan = await resolveRequestUserPlanForRequest(req, {
          jwtSecret,
          getUserById,
        });

        // Advanced Energy / Miller MMIC have no paid plans: Pro and Max (Deep
        // Research) are open to everyone, guests included. Other clients keep their plan checks.
        // OPEN_PLAN_CLIENTS (comma list, default rochester-electronics): no paid plans either —
        // the site shows no plan cards / locks (rocelec.html data-plans="off").
        const openPlanClients = String(process.env.OPEN_PLAN_CLIENTS ?? "rochester-electronics")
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

          const rochesterCommerceSearch = usesRochesterCatalog(clientConfig);
          if (!perplexityApiKey && !rochesterCommerceSearch && !aeRagOnly) {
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
                  clientConfig.clientId === "rochester-electronics"
                    ? "Set OPENAI_API_KEY and LLM_STANDARD_CHAT_URL=https://api.openai.com/v1/chat/completions (LLM_STANDARD_MODEL, e.g. gpt-4.1-mini) for Pro synthesis."
                    : "Set SUPERDEV_API_KEY and LLM_STANDARD_CHAT_URL for OpenRouter synthesis on Pro",
              })}\n\n`
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }

          if (isRochesterPipelineDebug() && clientConfig.clientId === "rochester-electronics") {
            logRochesterPipeline("DIRECTLINE_UI", {
              tier: "pro",
              userQuery,
              messageCount: messages.length,
              uiThread: summarizeUiMessages(messages, 12),
              synthesisModel,
              synthesisUrl,
            });
          }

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

        const aeAgentCrossRef = isAdvancedEnergy && searchMode === "agent" && toolMode === "cross_reference";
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
          upstreamPayload = isAdvancedEnergy
            ? buildAePerplexityPayload(requestPayload)
            : buildCompanyToolPerplexityPayload(requestPayload, clientConfig);
        } else if (searchMode === "agent") {
          routeApiKey =
            cleanHeaderValue(resolveLlmApiKey(readEnvVar, initialEnv, "perplexity")) || apiKey;
          upstreamUrl = "https://api.perplexity.ai/v1/agent";
          if (isAdvancedEnergy) {
            // A typed cross-reference question naming a non-AE part also needs web research.
            const lastText = String([...(requestPayload.messages || [])].reverse().find((m) => m?.role === "user")?.content || "");
            const xrefPart = isAeCrossReferenceText(lastText) ? toolPartNumber(lastText) : "";
            const typedCrossRef = Boolean(xrefPart && !aeDocumentsForModel(xrefPart).docs.length && !productPageFor(xrefPart));
            upstreamPayload = buildAeAgentPayload(requestPayload, process.env, { crossReference: typedCrossRef });
            aeXrefOpenCitations = typedCrossRef;
          } else {
            upstreamPayload = withClientPrompt(
              buildAgentPayload(requestPayload, clientConfig),
              clientConfig,
              { agent: true }
            );
            const { searchQuery, topicHint } = resolveGroundedSearchQuery(messages, {
              advancedEnergy: false,
            });
            if (topicHint) {
              // Verified-URL hints for the agent: optional, so a slow search /
              // datasheet lookup must not hold the Max answer (AGENT_EVIDENCE_MS).
              const evidenceStart = Date.now();
              const evidenceMs = Math.max(1000, Number(process.env.AGENT_EVIDENCE_MS) || 8000);
              let evidenceTimer;
              agentEvidence = await Promise.race([
                collectPartEvidence({
                  query: searchQuery,
                  clientConfig,
                  keywordSearch: resolveKeywordSearch(readEnvVar, initialEnv, clientConfig),
                }).catch(() => []),
                new Promise((resolve) => {
                  evidenceTimer = setTimeout(() => resolve([]), evidenceMs);
                }),
              ]).finally(() => clearTimeout(evidenceTimer));
              console.info(
                "[Agent timing] evidence " +
                  JSON.stringify({ clientId: clientConfig.clientId, ms: Date.now() - evidenceStart, rows: agentEvidence.length, capMs: evidenceMs })
              );
              const block = formatEvidenceForAgent(
                agentEvidence,
                clientConfig.defaultSource?.title || clientConfig.clientId
              );
              if (block) upstreamPayload.input = `${upstreamPayload.input}\n${block}`;
            }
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
            const rochesterCommerceSearch = usesRochesterCatalog(clientConfig);
            if (!searchApiKey && !rochesterCommerceSearch && !aeRagOnly) {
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
                    clientConfig.clientId === "rochester-electronics"
                      ? "Set OPENAI_API_KEY and LLM_STANDARD_CHAT_URL for GPT-5 nano grounded answer synthesis."
                      : "Set SUPERDEV_API_KEY (OpenRouter sk-or-…) and LLM_STANDARD_CHAT_URL for grounded answer synthesis.",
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

            if (isRochesterPipelineDebug() && clientConfig.clientId === "rochester-electronics") {
              logRochesterPipeline("DIRECTLINE_UI", {
                tier: "standard",
                userQuery,
                messageCount: messages.length,
                uiThread: summarizeUiMessages(messages, 12),
                synthesisModel,
                synthesisUrl: resolveStandardChatUrl(readEnvVar, initialEnv),
              });
            }

            const standardResult = await streamProTierAnswer({
              res,
              requestPayload,
              readEnvVar,
              initialEnv,
              queryStartTime,
              stopHeartbeat,
              perplexityApiKey: searchApiKey || "rochester-commerce",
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

            if (standardResult?.userQuery && !isAdvancedEnergy) {
              const backendPort = process.env.SERVER_PORT || process.env.PORT || 3001;
              fetch(`http://127.0.0.1:${backendPort}/api/telemetry/log-query`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  ...telemetryIdentity,
                  query: standardResult.userQuery,
                  fromCache: false,
                  similarityScore: 0,
                  responseTimeMs: standardResult.responseTimeMs,
                  sources: (standardResult.cites || []).map((url) => ({ title: url, url })),
                  answer: standardResult.accumulatedText,
                }),
              }).catch(() => {});
            } else if (standardResult?.userQuery) {
              const turnSources = (standardResult.cites || []).map((url) => ({
                title: url.split("/").pop()?.replace(/[-_]/g, " ") || "Advanced Energy",
                url,
                snippet: "Official product documentation on advancedenergy.com",
              }));
              fetch("http://127.0.0.1:8000/api/semantic/store", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  query: standardResult.userQuery,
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
          upstreamPayload = isAdvancedEnergy
            ? buildAePerplexityPayload(requestPayload)
            : withClientPrompt(buildPerplexityPayload(requestPayload, clientConfig), clientConfig);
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
          { searchMode, isAdvancedEnergy, userQuery, evidence: agentEvidence }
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
      return;
    }

    next();
  };
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    if (req.body && typeof req.body === "object") {
      if (Buffer.isBuffer(req.body)) {
        return resolve(req.body);
      }
      return resolve(Buffer.from(JSON.stringify(req.body)));
    }
    if (typeof req.body === "string") {
      return resolve(Buffer.from(req.body));
    }
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function attachDirectLineMiddleware(server, env) {
  const middleware = createDirectLineMiddleware(env);
  server.middlewares.use(middleware);
}
