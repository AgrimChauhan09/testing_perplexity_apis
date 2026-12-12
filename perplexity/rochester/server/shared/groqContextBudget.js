/** Keep grounded synthesis requests (GPT-4.1 mini) under the input budget. Env names keep the historic GROQ_ prefix. */

import { stripRelatedQuestionsSection } from "./conversationContext.js";

const DEFAULT_MAX_INPUT_CHARS = 26_000;
const DEFAULT_MAX_ASSISTANT_CHARS = 1_200;
const DEFAULT_MAX_USER_HISTORY_CHARS = 600;
const DEFAULT_MAX_HISTORY_MESSAGES = 6;
const DEFAULT_MAX_SEARCH_BLOCK_CHARS = 5_500;
const DEFAULT_SNIPPET_CHARS = 320;

export function truncateText(text = "", maxChars = 0) {
  const source = String(text);
  if (!maxChars || source.length <= maxChars) return source;
  if (maxChars <= 1) return "…";
  return `${source.slice(0, maxChars - 1)}…`;
}

export function parseBudgetFromEnv(readEnvVar, initialEnv = {}) {
  const read = (key, fallback) => {
    const raw = readEnvVar?.(key) || initialEnv[key] || process.env[key];
    const n = parseInt(String(raw ?? ""), 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    maxInputChars: read("GROQ_MAX_INPUT_CHARS", DEFAULT_MAX_INPUT_CHARS),
    maxAssistantChars: read("GROQ_MAX_ASSISTANT_CHARS", DEFAULT_MAX_ASSISTANT_CHARS),
    maxUserHistoryChars: read("GROQ_MAX_USER_HISTORY_CHARS", DEFAULT_MAX_USER_HISTORY_CHARS),
    maxHistoryMessages: read("GROQ_MAX_HISTORY_MESSAGES", DEFAULT_MAX_HISTORY_MESSAGES),
    maxSearchBlockChars: read("GROQ_MAX_SEARCH_BLOCK_CHARS", DEFAULT_MAX_SEARCH_BLOCK_CHARS),
    snippetChars: read("GROQ_SEARCH_SNIPPET_CHARS", DEFAULT_SNIPPET_CHARS),
    maxOutputTokens: read("GROQ_MAX_OUTPUT_TOKENS", 4096),
  };
}

export function trimHistoryForGroq(history = [], budget = {}) {
  const maxAssistant = budget.maxAssistantChars ?? DEFAULT_MAX_ASSISTANT_CHARS;
  const maxUser = budget.maxUserHistoryChars ?? DEFAULT_MAX_USER_HISTORY_CHARS;
  const maxMsgs = budget.maxHistoryMessages ?? DEFAULT_MAX_HISTORY_MESSAGES;

  let list = (Array.isArray(history) ? history : []).filter(
    (m) => m && (m.role === "user" || m.role === "assistant")
  );

  if (list.length > maxMsgs) {
    list = list.slice(-maxMsgs);
  }

  return list.map((m) => {
    const cap = m.role === "assistant" ? maxAssistant : maxUser;
    let content = String(m.content || "");
    content = stripRelatedQuestionsSection(content);
    return { role: m.role, content: truncateText(content, cap) };
  });
}

export function estimatePayloadChars(payload = {}) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  return messages.reduce((sum, m) => sum + String(m?.content || "").length, 0);
}

function shrinkSearchInUserContent(content, maxSearchChars) {
  const text = String(content);
  const marker = "\n\nQuestion: ";
  const idx = text.indexOf(marker);
  if (idx === -1) return truncateText(text, maxSearchChars + 500);
  const prefix = text.slice(0, idx);
  const question = text.slice(idx + marker.length);
  const trimmedPrefix = truncateText(prefix, maxSearchChars);
  return `${trimmedPrefix}${marker}${question}`;
}

/**
 * Drop oldest turns and shrink search block until the payload fits Groq input limits.
 */
export function fitGroqSynthesisPayload(payload = {}, budget = {}) {
  const maxInput = budget.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS;
  const maxSearch = budget.maxSearchBlockChars ?? DEFAULT_MAX_SEARCH_BLOCK_CHARS;

  if (!Array.isArray(payload.messages) || payload.messages.length < 2) {
    return payload;
  }

  const system = payload.messages[0];
  let middle = payload.messages.slice(1, -1);
  let last = payload.messages[payload.messages.length - 1];

  middle = trimHistoryForGroq(middle, budget);

  const build = () => ({
    ...payload,
    messages: [system, ...middle, last],
  });

  let current = build();
  let chars = estimatePayloadChars(current);

  // Drop the oldest turns first, but keep the latest exchange: it is what
  // follow-ups ("its", "that one", "what about the price?") refer to.
  const KEEP_RECENT = 2;
  while (chars > maxInput && middle.length > KEEP_RECENT) {
    middle = middle.slice(middle.length - KEEP_RECENT >= 2 ? 2 : 1);
    current = build();
    chars = estimatePayloadChars(current);
  }

  if (chars > maxInput && last?.role === "user") {
    // Cut only the overflow. Cutting straight to maxSearch made a payload 1 k over the
    // cap lose ~70 % of its evidence (Rochester hard-20 eval: 2 of 13 datasheet
    // sources left, and the writer invented the missing K(SET), VOS and IGND values).
    const content = String(last.content || "");
    const qAt = content.indexOf("\n\nQuestion: ");
    const searchLen = qAt === -1 ? content.length : qAt;
    const target = Math.max(1200, Math.min(searchLen, searchLen - (chars - maxInput) - 200));
    last = {
      ...last,
      content: shrinkSearchInUserContent(last.content, Math.max(target, Math.min(searchLen, maxSearch - 800))),
    };
    current = { ...payload, messages: [system, ...middle, last] };
    chars = estimatePayloadChars(current);
  }

  // Still over: shorten (not delete) the latest exchange before giving it up.
  if (chars > maxInput && middle.length) {
    middle = middle.map((m) => ({ ...m, content: truncateText(String(m.content || ""), 500) }));
    current = build();
    chars = estimatePayloadChars(current);
  }
  while (chars > maxInput && middle.length) {
    middle = middle.slice(1);
    current = build();
    chars = estimatePayloadChars(current);
  }

  if (chars > maxInput && last?.role === "user") {
    last = {
      role: "user",
      content: truncateText(String(last.content), Math.floor(maxInput * 0.45)),
    };
    current = { ...payload, messages: [system, ...middle, last] };
  }

  return current;
}

export function snippetLimitFromBudget(budget = {}) {
  return budget.snippetChars ?? DEFAULT_SNIPPET_CHARS;
}

/** Groq 413 / TPM responses. "Requested" is this call; "Used" is the current minute. */
export function parseGroqCapacityError(errText = "") {
  const text = String(errText);
  const number = (label) => {
    const match = new RegExp(`${label}\\s+(\\d+)`, "i").exec(text);
    return match ? Number(match[1]) : null;
  };
  const wait = /try again in\s+([0-9.]+)\s*s/i.exec(text);
  const limit = number("Limit");
  const used = number("Used");
  let waitMs = wait ? Math.ceil(Number(wait[1]) * 1000) : 0;
  // When the minute bucket is almost full, an immediate tiny retry still fails
  // (input+output both count toward TPM). Pause until the window rolls.
  if (!waitMs && limit && used && used / limit >= 0.88) {
    waitMs = 18_000;
  }
  waitMs = Math.min(45_000, Math.max(0, waitMs));
  return {
    limit,
    requested: number("Requested"),
    used,
    waitMs,
  };
}

/** One smaller retry so a long company chat does not die on a TPM burst. */
export function shrinkGroqPayloadForCapacity(payload = {}, info = {}) {
  const fitted = fitGroqSynthesisPayload(payload, {
    maxInputChars: 10_000,
    maxAssistantChars: 400,
    maxUserHistoryChars: 300,
    maxHistoryMessages: 2,
    maxSearchBlockChars: 1_200,
  });
  const limit = info.limit || 200_000;
  const used = info.used || 0;
  const room = Math.max(256, limit - used);
  // Output cap must leave headroom for prompt tokens in the same TPM minute.
  const safeOut = Math.min(384, Math.max(128, Math.floor(room * 0.35)));
  fitted.max_tokens = Math.min(fitted.max_tokens || safeOut, safeOut);
  return fitted;
}
