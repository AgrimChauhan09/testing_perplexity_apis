import { formatNumericClockHint } from "../../rochester-product-discovery/src/rag/numericClockAnswer.js";

export function ragTopK() {
  return Number(process.env.RAG_TOP_K || 8);
}

export function ragSnippetChars() {
  return Number(process.env.RAG_SNIPPET_CHARS || 2800);
}

/** Larger Groq budget for Perplexity-depth Rochester research answers. */
export function ragGroqBudget(baseBudget = {}) {
  const maxOut = Number(process.env.GROQ_MAX_OUTPUT_TOKENS || 8192);
  return {
    ...baseBudget,
    maxOutputTokens: Math.max(maxOut, baseBudget.maxOutputTokens ?? 4096, 4096),
    maxSearchBlockChars: Math.max(baseBudget.maxSearchBlockChars ?? 5500, 14_000),
    snippetChars: Math.max(baseBudget.snippetChars ?? 320, ragSnippetChars()),
    maxAssistantChars: Math.max(baseBudget.maxAssistantChars ?? 1200, 4200),
    maxInputChars: Math.max(baseBudget.maxInputChars ?? 26_000, 28_000),
    maxHistoryMessages: Math.max(baseBudget.maxHistoryMessages ?? 6, 20),
  };
}

export function appendRagNumericHint(searchBlock, numericClock) {
  const hint = formatNumericClockHint(numericClock);
  if (!hint) return searchBlock;
  return `${searchBlock}\n\n${hint}`;
}
