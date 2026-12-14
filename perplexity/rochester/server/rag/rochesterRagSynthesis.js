import { formatNumericClockHint } from "../../pipeline/src/rag/numericClockAnswer.js";

export function ragTopK() {
  return Number(process.env.RAG_TOP_K || 8);
}

export function ragSnippetChars() {
  return Number(process.env.RAG_SNIPPET_CHARS || 2800);
}

/** Larger Groq budget for Perplexity-depth Rochester research answers. */
export function ragGroqBudget(baseBudget = {}) {
  // Eight thousand output tokens are excessive for an interactive product turn.
  const configured = Number(
    process.env.RAG_GROQ_MAX_OUTPUT_TOKENS || 2048
  );
  const maxOut = Math.min(4096, Math.max(768, Number.isFinite(configured) ? configured : 2048));
  return {
    ...baseBudget,
    maxOutputTokens: maxOut,
    maxSearchBlockChars: Math.min(10_000, Math.max(baseBudget.maxSearchBlockChars ?? 5_500, 7_500)),
    snippetChars: Math.min(1_800, Math.max(baseBudget.snippetChars ?? 320, ragSnippetChars())),
    maxAssistantChars: Math.min(2_400, Math.max(baseBudget.maxAssistantChars ?? 1_200, 1_600)),
    // The Rochester system prompt alone is ~20k chars. A 20k cap made
    // fitGroqSynthesisPayload drop EVERY prior turn on datasheet-RAG turns, so
    // the model never saw the conversation ("give me its datasheet" lost "it").
    // gpt-4.1-mini has ample context; ~48k chars ≈ 12k tokens.
    // 64k: labelled table rows + the datasheet checklist pushed 15 of 80 eval turns past 48k.
    maxInputChars: Math.min(80_000, Math.max(baseBudget.maxInputChars ?? 26_000, 64_000)),
    maxHistoryMessages: Math.min(10, Math.max(baseBudget.maxHistoryMessages ?? 6, 8)),
  };
}

export function appendRagNumericHint(searchBlock, numericClock) {
  const hint = formatNumericClockHint(numericClock);
  if (!hint) return searchBlock;
  return `${searchBlock}\n\n${hint}`;
}
