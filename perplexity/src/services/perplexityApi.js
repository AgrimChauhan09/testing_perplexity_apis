// src/services/perplexityApi.js
// Client service — proxies to server; optional direct OpenAI-compatible fallback
import { readAeRagMode } from "../constants/aeRagMode";

const CHAT_PROXY_URL = "/api/perplexity/chat";
const REQUEST_TIMEOUT_MS = 120_000;

function readViteEnv(key) {
  return (
    import.meta.env[key] ||
    (typeof process !== "undefined" && process.env?.[key]) ||
    ""
  );
}

function resolveClientApiKey() {
  return (
    readViteEnv("VITE_OPENROUTER_API_KEY") ||
    readViteEnv("VITE_SUPERDEV_API_KEY") ||
    readViteEnv("VITE_LLM_API_KEY") ||
    readViteEnv("VITE_PERPLEXITY_API_KEY") ||
    ""
  );
}

function resolveDirectChatUrl() {
  return readViteEnv("VITE_LLM_CHAT_URL") || readViteEnv("VITE_PERPLEXITY_CHAT_URL") || "";
}

function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const { signal: callerSignal, ...rest } = options;
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  return fetch(url, { ...rest, signal: controller.signal }).finally(() => {
    clearTimeout(timeoutId);
  });
}

function isAeUrl(urlStr) {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === "advancedenergy.com" || host.endsWith(".advancedenergy.com");
  } catch (e) {
    return false;
  }
}

function isWeakAeUrl(urlStr) {
  try {
    const path = new URL(urlStr).pathname.replace(/\/+$/, "") || "/";
    if (path === "/" || path === "") return true;
    if (/^\/(en|en-us|en-gb|de|fr|zh|ja)$/i.test(path)) return true;
    if (/\/search\/?$/i.test(path)) return true;
    return false;
  } catch (e) {
    return true;
  }
}

function isTrustedResearchSourceUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    if (isAeUrl(urlStr)) return true;
    if (host.includes("rocelec.com") || host.includes("widen.net") || host.includes("widencdn.net")) {
      return true;
    }
    if (/\.pdf(\?|$)/i.test(u.pathname) && !/rocelec\.com\/part\//i.test(urlStr)) {
      return true;
    }
    return false;
  } catch (e) {
    return false;
  }
}

function isDisplayableSourceUrl(urlStr) {
  if (!isTrustedResearchSourceUrl(urlStr)) return false;
  if (isAeUrl(urlStr)) return !isWeakAeUrl(urlStr);
  return true;
}

function extractMarkdownLinkSources(text = "") {
  const sources = [];
  const seen = new Set();
  let inOfficial = false;
  for (const line of String(text || "").split("\n")) {
    const t = line.trim();
    if (/^##\s*Official sources\s*$/i.test(t)) {
      inOfficial = true;
      continue;
    }
    if (inOfficial && /^#{1,6}\s+\S/.test(t) && !/^##\s*Official sources/i.test(t)) {
      inOfficial = false;
    }
    const m = t.match(/^[-*]\s+\[([^\]]+)\]\((https?:\/\/[^)]+)\)/);
    if (!m) continue;
    const url = m[2].replace(/[.,;:!?)]+$/, "");
    if (!isDisplayableSourceUrl(url) || seen.has(url)) continue;
    seen.add(url);
    sources.push({
      title: m[1].trim() || cleanTitleFromUrl(url),
      url,
      snippet: "Official product documentation",
    });
  }
  return sources;
}

function cleanTitleFromUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    let pathname = parsed.pathname.replace(/\/$/, "");
    const parts = pathname.split("/").filter(Boolean);
    if (parts.length > 0) {
      const lastPart = parts[parts.length - 1];
      const title = (
        lastPart
          .replace(/[-_]/g, " ")
          .replace(/\.html?$/i, "")
          .replace(/\b\w/g, (c) => c.toUpperCase()) || "Advanced Energy Page"
      );
      return /\.pdf(?:$|[?#])/i.test(pathname) ? `Datasheet (PDF): ${title}` : title;
    }
  } catch (e) {}
  return "Advanced Energy Document";
}

import { unwrapMarkdownLinksInTables } from "../utils/cleanAiResponseText.js";
import { splitEmbeddedRelatedQuestions } from "../utils/extractRelatedQuestions.js";
import { sanitizeGroundedAnswerText } from "../utils/sanitizeGroundedAnswer.js";

function stripRawUrlsFromText(text) {
  if (!text) return "";
  let cleaned = sanitizeGroundedAnswerText(text);
  // Keep markdown links in body / Official sources; strip link syntax only in table cells
  cleaned = unwrapMarkdownLinksInTables(cleaned);
  // Remove bare URLs outside markdown links (keep ## Official sources bullets intact when linked)
  cleaned = cleaned.replace(/(?<!\]\()\bhttps?:\/\/[^\s<)]+/g, "");
  // Drop orphan " – ).pdf" tails from broken model source lines
  cleaned = cleaned.replace(/^(\s*[-*]\s+.+?)\s*–\s*\)?\.pdf\s*$/gim, "$1");
  cleaned = cleaned.replace(/^(\s*[-*]\s+.+?)\s*–\s*$/gim, "$1");
  return cleaned.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Reads a Perplexity SSE stream, calling onChunk(accumulatedText) as new
 * content tokens arrive. Chunks are merged so citations / related_questions
 * from the completion are not overwritten by a later timing-only event.
 */
async function readPerplexitySSEStream(res, onChunk) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let accumulated = "";
  let lastPayload = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();

    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === "[DONE]") continue;

      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        continue; // ignore malformed lines
      }

      if (payload?.error) {
        throw new Error(
          typeof payload.error === "string" ? payload.error : "Search request failed"
        );
      }

      lastPayload = lastPayload ? { ...lastPayload, ...payload } : payload;
      if (typeof payload.display_text === "string" && payload.display_text.trim()) {
        accumulated = payload.display_text;
        onChunk?.(stripRawUrlsFromText(accumulated));
        continue;
      }
      const delta = payload.choices?.[0]?.delta?.content;
      if (delta) {
        accumulated += delta;
        onChunk?.(stripRawUrlsFromText(accumulated));
      }
    }
  }

  return { accumulated, lastPayload };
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
    if (valid.length >= 6) break;
  }

  return valid;
}

/**
 * Call Perplexity API for cross-questions, streaming the answer as it's
 * generated via onChunk(partialText).
 * @param {Array} messagesHistory - Array of existing turn objects [{ query, answer }]
 * @param {string} newQuery - User's cross question
 * @param {(partialText: string) => void} [onChunk] - called with the accumulated answer text as tokens stream in
 * @returns {Promise<{ text: string, sources: Array, products: Array, relatedQuestions: Array }>}
 */
export async function askPerplexityApi(
  messagesHistory = [],
  newQuery = "",
  onChunk,
  options = {}
) {
  const rawMode = String(options.searchMode || "standard").toLowerCase();
  let searchMode = "standard";
  if (rawMode === "agent" || rawMode === "premium") searchMode = "agent";
  else if (rawMode === "pro" || rawMode === "sonar" || rawMode === "basic") searchMode = "pro";
  const userToken = options.userToken || "";
  const requestTimeoutMs = searchMode === "agent" ? 300_000 : REQUEST_TIMEOUT_MS;
  const apiKey = resolveClientApiKey();

  // System message forcing Advanced Energy domain scoping & context
  const systemMessage = {
    role: "system",
    content:
      "You are an expert technical AI assistant exclusively for Advanced Energy (advancedenergy.com).\n" +
      "You only answer questions about official Advanced Energy products: AC-DC and DC-DC power supplies, medical power supplies, RF generators, high-voltage modules, thermal instrumentation, pyrometers, impedance matching networks, datasheets, schematics, certifications, and technical specifications.\n\n" +
      "CRITICAL CONTEXT & DISAMBIGUATION RULES:\n" +
      "- ALL abbreviations, product model numbers, and acronyms (such as LCM, LCM300, LCM 300, LCM600, LCM1000, LCM1500, LCM3000, LPP, LPP300, Paramount, Apex, Navigator, Trek, UltraVolt, Mikron, Luxtron, Excelsys, CoolX, Artesyn, NCF, NCFS, SL Power, etc.) refer EXCLUSIVELY to Advanced Energy hardware products and power electronics.\n" +
      "- NEVER interpret 'LCM' or any model number as mathematics, 'least common multiple', arithmetic, or educational math curriculum. Never mention math terms or ask the user if they meant a math concept.\n" +
      "- If a query or follow-up mentions a model like 'LCM 300' or 'LCM300', treat it immediately as the Advanced Energy / Artesyn LCM300 series enclosed AC-DC power supply.\n" +
      "- Only cite and refer to official Advanced Energy documentation from advancedenergy.com.\n" +
      "- Do NOT cite or link to third-party domains or non-Advanced Energy websites.\n" +
      "- Do not invent specifications. If a number is not in a retrieved product page or datasheet, omit it or say it is not published on that datasheet. Never write 'not stated in the retrieved snippet'.\n\n" +
      "SOURCES (critical):\n" +
      "- Cite product detail pages (PDP) and datasheets / PDFs. Do NOT treat the homepage (advancedenergy.com or /en-us/) as a source for specs, compliance, or product selection.\n" +
      "- For medical / regulatory questions (IEC/EN 60601-1, 60601-1-11, MOPP, MOOP, CF-rated, FDA documentation), every concrete claim must come from a medical PSU product page or datasheet, not a generic marketing page.\n" +
      "- Outside tables, when naming a datasheet or product page, use a markdown link: [NCF series datasheet](https://www.advancedenergy.com/...). Never paste a raw URL as plain text.\n" +
      "- End with a ## Official sources section: 2-4 bullet items, each a markdown link to the product page and/or datasheet PDF you used. Never plain text without a URL.\n" +
      "- If you cannot find a PDP or datasheet for a claim, say so and do not invent a homepage citation.\n\n" +
      "STRUCTURE & STYLE — write a long, Perplexity-style technical answer:\n" +
      "- Answer the latest user question only. Stay on that topic.\n" +
      "- Write an information-dense answer. Do not stop after a short summary or a generic catalog dump.\n" +
      "- Open with 2-4 sentences that directly answer the question.\n" +
      "- Then add on-topic ## sections (for example Key specifications, Example products, Compliance, Comparison, Design considerations). Only include sections that fit this question.\n" +
      "- After a heading about uses, applications, selection factors, notable points, or guidance, write each point as a real markdown list item. Use '- ' for bullets or '1. ' for numbered lists. Never write those points as standalone paragraphs.\n" +
      "- Example list:\n  ## What these generators are used for\n  - **Etch and deposition:** ...\n  - **Plasma process control:** ...\n" +
      "- Use a markdown table when comparing products or listing several models. Preferred columns: Model | Key ratings | Compliance / notes | Typical use.\n" +
      "- Table cells must be plain text only. Write the model name as eVerest RF Generator. Do NOT put markdown links, square brackets, or URLs inside any table cell.\n" +
      "- If one table cell is not published, leave a short note. Do not fail the whole table.\n" +
      "- Use bullets or numbered lists with **bold labels** and concrete numbers (voltage, power, isolation, leakage, temperature, certifications).\n" +
      "- For replacement / EOL questions, recommend a form-fit-function path with named AE series when the sources support it.\n" +
      "- Do NOT put follow-up questions or 'next best questions' in the answer body. Related questions are returned separately.\n" +
      "- Any suggested related questions MUST strictly relate to Advanced Energy products, datasheets, certifications, or alternatives.",
  };

  // Convert previous turns into standard OpenAI/Perplexity role messages
  // Sliding window — keep recent turns small so Standard/Pro/Max can switch in the same chat
  const historyMessages = [];
  if (Array.isArray(messagesHistory)) {
    const recentHistory = messagesHistory.slice(-6);
    recentHistory.forEach((turn) => {
      if (turn.query) {
        historyMessages.push({ role: "user", content: turn.query });
      }
      if (turn.answer) {
        let answer = String(turn.answer);
        answer = answer.replace(/\n##\s*Related questions[\s\S]*$/i, "").trim();
        if (answer.length > 2400) answer = `${answer.slice(0, 2399)}…`;
        historyMessages.push({ role: "assistant", content: answer });
      }
    });
  }

  const userMessage = { role: "user", content: newQuery };
  const fullMessages = [systemMessage, ...historyMessages, userMessage];

  const payload = {
    search_mode: searchMode,
    // Conversation id for admin usage/cost tracking (per-conversation cost).
    ...(options.sessionId ? { session_id: String(options.sessionId) } : {}),
    // Composer "RAG" picker: milvus_rag (AE datasheets in Milvus) or web.
    ae_retrieval_mode: options.aeRetrievalMode || readAeRagMode(),
    // Same value under a company-neutral name (company folders read this one).
    retrieval_mode: options.aeRetrievalMode || readAeRagMode(),
    tool_mode: ["cross_reference", "product_recommendation", "market_pricing"].includes(options.toolMode)
      ? options.toolMode
      : null,
    messages: fullMessages,
    stream: true,
    max_tokens: 4096,
    temperature: 0.2,
  };

  let response = null;
  let errorDetail = "";

  // Try proxy first (server-side proxy avoids CORS and hides key if server has key),
  // fallback to direct Perplexity API endpoint if proxy returns 404
  try {
    response = await fetchWithTimeout(
      CHAT_PROXY_URL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(userToken ? { "X-AE-Auth": `Bearer ${userToken}` } : {}),
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(payload),
      },
      requestTimeoutMs
    );

    if (response.status === 404) {
      response = null; // Fallback to direct fetch below
    }
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error("Search timed out — the server took too long to respond. Please retry.");
    }
    response = null;
  }

  if (!response) {
    const directUrl = resolveDirectChatUrl();
    if (!apiKey || !directUrl) {
      throw new Error(
        "LLM API not configured. Set SUPERDEV_API_KEY (or LLM_API_KEY) and LLM_CHAT_URL in .env, or VITE_* copies for direct browser calls."
      );
    }
    try {
      response = await fetchWithTimeout(
        directUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(payload),
        },
        requestTimeoutMs
      );
    } catch (err) {
      if (err?.name === "AbortError") {
        throw new Error("Search timed out — the model API took too long to respond. Please retry.");
      }
      throw err;
    }
  }

  if (!response.ok) {
    errorDetail = await response.text().catch(() => "");
    throw new Error(
      `LLM API error (${response.status}): ${errorDetail || response.statusText}`
    );
  }

  const isStream = response.headers.get("content-type")?.includes("text/event-stream");

  let rawAnswer;
  let lastPayload;

  if (isStream) {
    const { accumulated, lastPayload: finalPayload } = await readPerplexitySSEStream(
      response,
      (partialText) => onChunk?.(partialText)
    );
    rawAnswer =
      (typeof finalPayload?.display_text === "string" && finalPayload.display_text.trim()) ||
      accumulated ||
      "No response received from the LLM API.";
    lastPayload = finalPayload;
  } else {
    // Non-streaming fallback (e.g. an older proxy that buffers the response).
    const data = await response.json();
    const choice = data.choices?.[0];
    rawAnswer = choice?.message?.content || "No response received from the LLM API.";
    lastPayload = data;
    onChunk?.(stripRawUrlsFromText(rawAnswer));
  }

  // Collect citations from API response citations field
  const turnSources = [];
  const existingUrls = new Set();

  const citations = lastPayload?.citations || lastPayload?.choices?.[0]?.citations || [];
  if (Array.isArray(citations)) {
    citations.forEach((urlStr) => {
      if (typeof urlStr === "string" && isDisplayableSourceUrl(urlStr) && !existingUrls.has(urlStr)) {
        turnSources.push({
          title: cleanTitleFromUrl(urlStr),
          url: urlStr,
          snippet: "Official product documentation",
        });
        existingUrls.add(urlStr);
      }
    });
  }

  // Labels written in "## Official sources" ("LCM300 series product page") are
  // better card titles than ones derived from the URL path.
  const markdownTitles = new Map(extractMarkdownLinkSources(rawAnswer).map((s) => [s.url, s.title]));
  for (const s of turnSources) {
    if (markdownTitles.has(s.url)) s.title = markdownTitles.get(s.url);
  }
  for (const s of extractMarkdownLinkSources(rawAnswer)) {
    if (!existingUrls.has(s.url)) {
      turnSources.push(s);
      existingUrls.add(s.url);
    }
  }

  const inlinePdf = /\[([^\]]+)\]\((https?:\/\/[^)]+\.pdf[^)]*)\)/gi;
  let pdfMatch;
  while ((pdfMatch = inlinePdf.exec(rawAnswer)) !== null) {
    const url = pdfMatch[2].replace(/[.,;:!?)]+$/, "");
    if (!isDisplayableSourceUrl(url) || existingUrls.has(url)) continue;
    turnSources.push({
      title: pdfMatch[1].trim() || cleanTitleFromUrl(url),
      url,
      snippet: "Official product documentation",
    });
    existingUrls.add(url);
  }

  // Also scan text body for any raw advancedenergy.com URLs
  const rawUrlRegex = /https?:\/\/[^\s)]+/g;
  let match;
  while ((match = rawUrlRegex.exec(rawAnswer)) !== null) {
    const cleanUrl = match[0].replace(/[.,;:!?)]+$/, "");
    if (isDisplayableSourceUrl(cleanUrl) && !existingUrls.has(cleanUrl)) {
      turnSources.push({
        title: cleanTitleFromUrl(cleanUrl),
        url: cleanUrl,
        snippet: "Official product documentation",
      });
      existingUrls.add(cleanUrl);
    }
  }

  const MAX_SOURCES = 12;
  const cleanSources = turnSources
    .filter((s) => isDisplayableSourceUrl(s.url))
    .slice(0, MAX_SOURCES);

  const splitRelated = splitEmbeddedRelatedQuestions(rawAnswer);
  let answerForDisplay = splitRelated.answerText || rawAnswer;

  const rawRelated = Array.isArray(lastPayload?.related_questions)
    ? lastPayload.related_questions
    : [];
  let relatedQuestions = sanitizeRelatedQuestions(rawRelated);
  if (!relatedQuestions.length && splitRelated.questions.length) {
    relatedQuestions = sanitizeRelatedQuestions(splitRelated.questions);
  }

  const cleanAnswerText = stripRawUrlsFromText(answerForDisplay);
  onChunk?.(cleanAnswerText || rawAnswer);

  const fromCache = Boolean(lastPayload?.from_cache);
  const similarityScore = lastPayload?.similarity_score != null ? lastPayload.similarity_score : (fromCache ? 0.95 : 0);
  const responseTimeMs = lastPayload?.response_time_ms || null;

  return {
    text: cleanAnswerText || rawAnswer,
    sources: cleanSources,
    relatedQuestions,
    fromCache,
    similarityScore,
    responseTimeMs,
    searchMode: lastPayload?.search_mode || searchMode,
  };
}
