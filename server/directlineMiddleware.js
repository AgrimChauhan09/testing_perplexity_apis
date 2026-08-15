/**
 * Vite dev/preview middleware — keeps the Direct Line secret server-side.
 * Client calls POST /api/directline/token; Direct Line REST calls go via /api/directline-api.
 */

import fs from "fs";
import path from "path";

function cleanHeaderValue(val) {
  if (!val) return "";
  // Keep only printable ASCII characters (32..126) — strips stray arrow
  // symbols / smart quotes that sneak in from copy-paste.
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

export function sanitizeRelatedQuestions(questions = []) {
  if (!Array.isArray(questions)) return [];

  const MATH_AND_OFFTOPIC_REGEX =
    /\b(lcm of|least common multiple|in math|stand for in math|math term|math\b|mathematics|arithmetic|prime factor|greatest common|gcd\b|gcf\b|hcf\b|algebra|calculus|geometry|polynomial|divisible by|divided by|fraction|subtraction|multiplication|square root|logarithm)\b/i;

  const valid = [];
  const seen = new Set();

  for (const item of questions) {
    if (typeof item !== "string") continue;
    const q = item.trim();
    if (!q || q.length < 5) continue;
    if (MATH_AND_OFFTOPIC_REGEX.test(q)) continue;

    const normalized = q.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    valid.push(q);
    if (valid.length >= 4) break;
  }

  return valid;
}

export function createDirectLineMiddleware(initialEnv = {}) {
  return async function directLineMiddleware(req, res, next) {
    const url = req.originalUrl || req.url || "";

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

      let apiKey =
        cleanHeaderValue(readEnvVar("VITE_PERPLEXITY_API_KEY")) ||
        cleanHeaderValue(readEnvVar("PERPLEXITY_API_KEY")) ||
        cleanHeaderValue(initialEnv.VITE_PERPLEXITY_API_KEY) ||
        cleanHeaderValue(initialEnv.PERPLEXITY_API_KEY);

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

        const messages = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
        const lastUserMessage = messages.slice().reverse().find((m) => m.role === "user");
        const userQuery = lastUserMessage ? lastUserMessage.content : "";
        const historyMessages = messages.filter((m) => m !== lastUserMessage);

        // --- STEP 1: Context Mining / Semantic Context Retrieval Check ---
        const queryStartTime = Date.now();
        if (userQuery) {
          const backendPort = process.env.SERVER_PORT || process.env.PORT || 3001;
          try {
            const contextRes = await fetch(`http://127.0.0.1:${backendPort}/api/context/semantic-search`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                query: userQuery,
                userId: "guest",
                history: historyMessages,
              }),
            });

            if (contextRes.ok) {
              const { match } = await contextRes.json();
              if (match && match.answer) {
                const responseTimeMs = Math.max(15, Date.now() - queryStartTime);
                const similarityScore = match.similarity || 0.95;
                const isFollowUp = Array.isArray(historyMessages) && historyMessages.length > 0;

                // For follow-up questions within the active session, extract a focused answer from cached context
                if (isFollowUp && apiKey) {
                  try {
                    const focusedPayload = JSON.stringify({
                      model: requestPayload.model || "sonar",
                      messages: [
                        {
                          role: "system",
                          content: `You are an AI assistant exclusively for Advanced Energy (advancedenergy.com). You only answer questions about official Advanced Energy products, datasheets, specifications, power supplies, and documentation.

CRITICAL DISAMBIGUATION RULES:
- ALL abbreviations, product model numbers, and acronyms (such as LCM, LCM300, LCM 300, LCM600, LCM1000, LCM1500, LCM3000, LPP, LPP300, Artesyn, Excelsys, UltraVolt, Trek, Mikron, Luxtron, Paramount, Apex, Navigator, etc.) refer EXCLUSIVELY to Advanced Energy hardware and power electronics.
- NEVER interpret 'LCM' or any model number as mathematics ('least common multiple'), arithmetic, or school math curriculum. Never mention math terms or ask if the user meant a math concept.
- If a query asks about 'LCM 300' or 'LCM300', treat it immediately as the Advanced Energy / Artesyn LCM300 series enclosed AC-DC power supply.
- If a product or topic is not from Advanced Energy, respond with: "I can only provide information about Advanced Energy products. Please refine your query."

Here is previously retrieved context:
${match.answer}

Answer the user's question concisely using only the relevant information from this context.`,
                        },
                        {
                          role: "user",
                          content: userQuery,
                        },
                      ],
                      search_domain_filter: ["advancedenergy.com"],
                      stream: true,
                    });

                    console.log(`[Semantic Retrieval] Extracting focused follow-up answer from cached context for: "${userQuery}"`);

                    const pRes = await fetch("https://api.perplexity.ai/chat/completions", {
                      method: "POST",
                      headers: {
                        Authorization: `Bearer ${apiKey}`,
                        "Content-Type": "application/json",
                      },
                      body: focusedPayload,
                    });

                    if (pRes.ok && pRes.headers.get("content-type")?.includes("text/event-stream")) {
                      res.statusCode = 200;
                      res.setHeader("Content-Type", "text/event-stream");
                      res.setHeader("Cache-Control", "no-cache");
                      res.setHeader("Connection", "keep-alive");

                      const reader = pRes.body.getReader();
                      const decoder = new TextDecoder();
                      let focusedAnswer = "";

                      while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;

                        const chunkStr = decoder.decode(value, { stream: true });
                        const lines = chunkStr.split("\n");
                        for (const line of lines) {
                          if (line.startsWith("data:")) {
                            const raw = line.slice(5).trim();
                            if (raw && raw !== "[DONE]") {
                              try {
                                const payload = JSON.parse(raw);
                                const delta = payload.choices?.[0]?.delta?.content;
                                if (delta) focusedAnswer += delta;
                              } catch (e) { }
                            }
                          }
                        }
                        res.write(Buffer.from(value));
                      }

                      const totalTimeMs = Math.max(20, Date.now() - queryStartTime);
                      const metaPayload = {
                        response_time_ms: totalTimeMs,
                        from_cache: true,
                        similarity_score: similarityScore,
                        citations: (match.sources || []).map((s) => s.url || s),
                        related_questions: sanitizeRelatedQuestions(match.relatedQuestions || []),
                      };
                      res.write(`data: ${JSON.stringify(metaPayload)}\n\n`);
                      res.write("data: [DONE]\n\n");
                      res.end();

                      // Telemetry logging for focused follow-up cache hit
                      fetch(`http://127.0.0.1:${backendPort}/api/telemetry/log-query`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                          query: userQuery,
                          fromCache: true,
                          similarityScore: similarityScore,
                          responseTimeMs: totalTimeMs,
                          sources: match.sources || [],
                          answer: focusedAnswer || match.answer,
                        }),
                      }).catch(() => { });

                      return;
                    }
                  } catch (err) {
                    console.warn("[Semantic Retrieval] Focused extraction warning, falling back to cached answer:", err.message);
                  }
                }

                // Default direct cache serving for standalone new queries
                console.log(`[Semantic Retrieval] Serving cached response for query: "${userQuery}" (${responseTimeMs}ms)`);

                const cachedPayload = {
                  id: `chatcmpl-cache-${Date.now()}`,
                  object: "chat.completion",
                  created: Math.floor(Date.now() / 1000),
                  model: requestPayload.model || "sonar",
                  choices: [
                    {
                      index: 0,
                      message: { role: "assistant", content: match.answer },
                      delta: { content: match.answer },
                      finish_reason: "stop",
                    },
                  ],
                  citations: (match.sources || []).map((s) => s.url || s),
                  related_questions: sanitizeRelatedQuestions(match.relatedQuestions || []),
                  from_cache: true,
                  similarity_score: similarityScore,
                  response_time_ms: responseTimeMs,
                };

                res.statusCode = 200;
                res.setHeader("Content-Type", "text/event-stream");
                res.setHeader("Cache-Control", "no-cache");
                res.setHeader("Connection", "keep-alive");
                res.write(`data: ${JSON.stringify(cachedPayload)}\n\n`);
                res.write("data: [DONE]\n\n");
                res.end();

                // Telemetry logging for cache hit
                fetch(`http://127.0.0.1:${backendPort}/api/telemetry/log-query`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    query: userQuery,
                    fromCache: true,
                    similarityScore: similarityScore,
                    responseTimeMs: responseTimeMs,
                    sources: match.sources || [],
                    answer: match.answer,
                  }),
                }).catch(() => { });

                return;
              }
            }
          } catch (e) {
            console.warn("[Semantic Retrieval] Semantic search query warning:", e.message);
          }
        }

        // --- STEP 2: Fallback to Live Perplexity API ---
        if (!apiKey) {
          res.statusCode = 401;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: "Missing VITE_PERPLEXITY_API_KEY or PERPLEXITY_API_KEY in .env file",
            })
          );
          return;
        }

        const pRes = await fetch("https://api.perplexity.ai/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: bodyBuffer,
        });

        const isStream = pRes.headers.get("content-type")?.includes("text/event-stream");

        if (!isStream) {
          const resText = await pRes.text();
          res.statusCode = pRes.status;
          res.setHeader("Content-Type", "application/json");
          res.end(resText);
          return;
        }

        // Stream response back to client and capture text for ChromaDB indexing
        res.statusCode = pRes.status;
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");

        const reader = pRes.body.getReader();
        const decoder = new TextDecoder();
        let accumulatedText = "";
        let lastParsedPayload = null;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          res.write(Buffer.from(value));

          // Extract text tokens from SSE data lines
          const chunkStr = decoder.decode(value, { stream: true });
          const lines = chunkStr.split("\n");
          for (const line of lines) {
            if (line.startsWith("data:")) {
              const raw = line.slice(5).trim();
              if (raw && raw !== "[DONE]") {
                try {
                  const payload = JSON.parse(raw);
                  lastParsedPayload = payload;
                  const delta = payload.choices?.[0]?.delta?.content;
                  if (delta) accumulatedText += delta;
                } catch (e) { }
              }
            }
          }
        }

        const responseTimeMs = Math.max(100, Date.now() - queryStartTime);
        const metaPayload = {
          response_time_ms: responseTimeMs,
          from_cache: false,
          similarity_score: 0,
        };
        res.write(`data: ${JSON.stringify(metaPayload)}\n\n`);
        res.end();

        // --- STEP 3: Index New Turn into ChromaDB & Log Telemetry ---
        if (userQuery && accumulatedText && accumulatedText.trim().length > 10) {
          const backendPort = process.env.SERVER_PORT || process.env.PORT || 3001;
          const citations = lastParsedPayload?.citations || [];
          const turnSources = citations.map((urlStr) => ({
            title: urlStr,
            url: urlStr,
            snippet: "Official product documentation on advancedenergy.com",
          }));
          const rawRelated = lastParsedPayload?.related_questions || [];
          const relatedQuestions = sanitizeRelatedQuestions(rawRelated);

          fetch(`http://127.0.0.1:${backendPort}/api/context/index-turn`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              query: userQuery,
              answer: accumulatedText,
              sources: turnSources,
              relatedQuestions,
              userId: "guest",
            }),
          }).catch((err) => console.warn("[Semantic Indexing] Error indexing turn:", err.message));

          // Telemetry logging for API call
          fetch(`http://127.0.0.1:${backendPort}/api/telemetry/log-query`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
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
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: err.message }));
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