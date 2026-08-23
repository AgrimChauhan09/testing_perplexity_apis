// src/services/perplexityApi.js
// Client service for querying Perplexity API with Advanced Energy domain filtering

const PERPLEXITY_DIRECT_URL = "https://api.perplexity.ai/chat/completions";
const PERPLEXITY_PROXY_URL = "/api/perplexity/chat";

function isAeUrl(urlStr) {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === "advancedenergy.com" || host.endsWith(".advancedenergy.com");
  } catch (e) {
    return false;
  }
}

function cleanTitleFromUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    let pathname = parsed.pathname.replace(/\/$/, "");
    const parts = pathname.split("/").filter(Boolean);
    if (parts.length > 0) {
      const lastPart = parts[parts.length - 1];
      return (
        lastPart
          .replace(/[-_]/g, " ")
          .replace(/\.html?$/i, "")
          .replace(/\b\w/g, (c) => c.toUpperCase()) || "Advanced Energy Page"
      );
    }
  } catch (e) {}
  return "Advanced Energy Document";
}

function stripRawUrlsFromText(text) {
  if (!text) return "";
  let cleaned = text.replace(/\(\s*https?:\/\/[^\s)]+\s*\)/g, "");
  cleaned = cleaned.replace(/(?<!\]\()\bhttps?:\/\/[^\s<)]+/g, "");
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

      lastPayload = lastPayload ? { ...lastPayload, ...payload } : payload;
      const delta = payload.choices?.[0]?.delta?.content;
      if (delta) {
        accumulated += delta;
        onChunk?.(accumulated);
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
    if (valid.length >= 4) break;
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
export async function askPerplexityApi(messagesHistory = [], newQuery = "", onChunk) {
  const apiKey =
    import.meta.env.VITE_PERPLEXITY_API_KEY ||
    (typeof process !== "undefined" && process.env?.VITE_PERPLEXITY_API_KEY) ||
    "";

  // System message forcing Advanced Energy domain scoping & context
  const systemMessage = {
    role: "system",
    content:
      "You are an expert technical AI assistant exclusively for Advanced Energy (advancedenergy.com).\n" +
      "You only answer questions about official Advanced Energy products, power supplies, RF generators, high-voltage modules, thermal instrumentation, pyrometers, impedance matching networks, datasheets, schematics, and technical specifications.\n\n" +
      "CRITICAL CONTEXT & DISAMBIGUATION RULES:\n" +
      "- ALL abbreviations, product model numbers, and acronyms (such as LCM, LCM300, LCM 300, LCM600, LCM1000, LCM1500, LCM3000, LPP, LPP300, Paramount, Apex, Navigator, Trek, UltraVolt, Mikron, Luxtron, Excelsys, CoolX, Artesyn, etc.) refer EXCLUSIVELY to Advanced Energy hardware products and power electronics.\n" +
      "- NEVER interpret 'LCM' or any model number as mathematics, 'least common multiple', arithmetic, or educational math curriculum. Never mention math terms or ask the user if they meant a math concept.\n" +
      "- If a query or follow-up mentions a model like 'LCM 300' or 'LCM300', treat it immediately as the Advanced Energy / Artesyn LCM300 series enclosed AC-DC power supply.\n" +
      "- Only cite and refer to official Advanced Energy documentation from advancedenergy.com.\n" +
      "- Do NOT cite or link to third-party domains or non-Advanced Energy websites.\n\n" +
      "STRUCTURE & STYLE:\n" +
      "- Open with a 1-3 sentence direct summary answering the question for the specific Advanced Energy product.\n" +
      "- Follow with a '## Key specifications' or '## Technical features' section.\n" +
      "- Present specs as a bulleted list with bold labels (e.g. '- **Input Voltage Range:** ...', '- **Output Power:** ...', '- **Efficiency:** ...'), one fact per bullet, citing sources inline.\n" +
      "- If comparing two products or answering a broad question, add a short closing paragraph with the key distinction or takeaway.\n" +
      "- Prefer concrete numbers (ranges, tolerances, dimensions, temperatures) over vague statements whenever the sources contain them.\n" +
      "- Keep it factual and only use information found in the retrieved advancedenergy.com sources — do not invent specs.\n" +
      "- Any suggested related questions MUST strictly relate to Advanced Energy product capabilities, datasheets, pinouts, certifications, or alternatives.",
  };

  // Convert previous turns into standard OpenAI/Perplexity role messages
  // Sliding window optimization: Keep recent 10 turns (20 messages) for API context efficiency
  const historyMessages = [];
  if (Array.isArray(messagesHistory)) {
    const recentHistory = messagesHistory.slice(-10);
    recentHistory.forEach((turn) => {
      if (turn.query) {
        historyMessages.push({ role: "user", content: turn.query });
      }
      if (turn.answer) {
        historyMessages.push({ role: "assistant", content: turn.answer });
      }
    });
  }

  const userMessage = { role: "user", content: newQuery };
  const fullMessages = [systemMessage, ...historyMessages, userMessage];

  const payload = {
    model: "sonar",
    messages: fullMessages,
    search_domain_filter: ["advancedenergy.com"],
    return_citations: true,
    return_related_questions: true,
    temperature: 0.2,
    stream: true,
  };

  let response = null;
  let errorDetail = "";

  // Try proxy first (server-side proxy avoids CORS and hides key if server has key),
  // fallback to direct Perplexity API endpoint if proxy returns 404
  try {
    response = await fetch(PERPLEXITY_PROXY_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(payload),
    });

    if (response.status === 404) {
      response = null; // Fallback to direct fetch below
    }
  } catch (err) {
    response = null;
  }

  if (!response) {
    if (!apiKey) {
      throw new Error(
        "Perplexity API key missing. Please add VITE_PERPLEXITY_API_KEY or PERPLEXITY_API_KEY to your .env file."
      );
    }
    response = await fetch(PERPLEXITY_DIRECT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
    });
  }

  if (!response.ok) {
    errorDetail = await response.text().catch(() => "");
    throw new Error(
      `Perplexity API error (${response.status}): ${errorDetail || response.statusText}`
    );
  }

  const isStream = response.headers.get("content-type")?.includes("text/event-stream");

  let rawAnswer;
  let lastPayload;

  if (isStream) {
    const { accumulated, lastPayload: finalPayload } = await readPerplexitySSEStream(
      response,
      (partialText) => onChunk?.(stripRawUrlsFromText(partialText))
    );
    rawAnswer = accumulated || "No response received from Perplexity API.";
    lastPayload = finalPayload;
  } else {
    // Non-streaming fallback (e.g. an older proxy that buffers the response).
    const data = await response.json();
    const choice = data.choices?.[0];
    rawAnswer = choice?.message?.content || "No response received from Perplexity API.";
    lastPayload = data;
    onChunk?.(stripRawUrlsFromText(rawAnswer));
  }

  // Collect citations from API response citations field
  const turnSources = [];
  const existingUrls = new Set();

  const citations = lastPayload?.citations || lastPayload?.choices?.[0]?.citations || [];
  if (Array.isArray(citations)) {
    citations.forEach((urlStr) => {
      if (typeof urlStr === "string" && isAeUrl(urlStr) && !existingUrls.has(urlStr)) {
        turnSources.push({
          title: cleanTitleFromUrl(urlStr),
          url: urlStr,
          snippet: "Official product documentation on advancedenergy.com",
        });
        existingUrls.add(urlStr);
      }
    });
  }

  // Also scan text body for any raw advancedenergy.com URLs
  const rawUrlRegex = /https?:\/\/[^\s)]+/g;
  let match;
  while ((match = rawUrlRegex.exec(rawAnswer)) !== null) {
    const cleanUrl = match[0].replace(/[.,;:!?)]+$/, "");
    if (isAeUrl(cleanUrl) && !existingUrls.has(cleanUrl)) {
      turnSources.push({
        title: cleanTitleFromUrl(cleanUrl),
        url: cleanUrl,
        snippet: "Official product documentation on advancedenergy.com",
      });
      existingUrls.add(cleanUrl);
    }
  }

  // If no specific URL was cited, provide default advancedenergy.com source link
  if (turnSources.length === 0) {
    turnSources.push({
      title: "Advanced Energy Technical Resources",
      url: "https://www.advancedenergy.com",
      snippet: "Official product documentation on advancedenergy.com",
    });
  }

  // Filter sources to ONLY advancedenergy.com domain, and cap to the top 10 —
  // citations arrive in the order the model actually relied on them (most
  // relevant first), so a straight truncation keeps the best ones and drops
  // the long tail of lower-relevance / text-scraped duplicates.
  const MAX_SOURCES = 10;
  const cleanSources = turnSources.filter((s) => isAeUrl(s.url)).slice(0, MAX_SOURCES);

  const cleanAnswerText = stripRawUrlsFromText(rawAnswer);

  const rawRelated = Array.isArray(lastPayload?.related_questions)
    ? lastPayload.related_questions
    : [];
  const relatedQuestions = sanitizeRelatedQuestions(rawRelated);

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
  };
}
