/**
 * Verbose Rochester pipeline tracing — enable with ROCHESTER_PIPELINE_DEBUG=1 in .env
 */

const PREFIX = "[Rochester pipeline]";

export function isRochesterPipelineDebug(env = process.env) {
  const v = String(
    env.ROCHESTER_PIPELINE_DEBUG || env.DEBUG_ROCHESTER_PIPELINE || ""
  )
    .trim()
    .toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function preview(text = "", max = 320) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function summarizeUiMessages(messages = [], tail = 8) {
  const list = Array.isArray(messages) ? messages : [];
  return list.slice(-tail).map((m, idx) => ({
    index: list.length - list.slice(-tail).length + idx,
    role: m?.role,
    chars: String(m?.content || "").length,
    preview: preview(m?.content, 400),
  }));
}

export function summarizeEvidenceRows(rows = [], limit = 15) {
  return (Array.isArray(rows) ? rows : []).slice(0, limit).map((r, i) => ({
    rank: i + 1,
    title: preview(r?.title || r?.listProductMpn, 100),
    mpn: String(r?.listProductMpn || "").trim() || undefined,
    url: preview(r?.url || r?.link, 140),
    sourceType:
      r?.sourceType || (r?.officialCatalogRecord ? "catalog" : undefined) || undefined,
    snippetPreview: preview(r?.snippet, 220),
  }));
}

export function summarizeOpenRouterPayload(payload = {}, meta = {}) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  return {
    synthesisUrl: meta.synthesisUrl
      ? String(meta.synthesisUrl).replace(/\/chat\/completions.*$/i, "/…/chat/completions")
      : undefined,
    model: payload?.model,
    max_tokens: payload?.max_tokens,
    stream: payload?.stream,
    temperature: payload?.temperature,
    messageCount: messages.length,
    messages: messages.map((m, index) => ({
      index,
      role: m?.role,
      chars: String(m?.content || "").length,
      preview: preview(m?.content, meta.messagePreviewChars ?? 360),
    })),
    searchBlockChars: meta.searchBlockChars ?? 0,
    searchBlockPreview: preview(meta.searchBlockPreview || meta.searchBlock, 500),
    deterministicAnswer: meta.deterministicAnswer ? preview(meta.deterministicAnswer, 400) : undefined,
  };
}

/** Single structured console line per pipeline stage. */
export function logRochesterPipeline(stage = "", data = {}) {
  if (!isRochesterPipelineDebug()) return;
  const payload =
    data && typeof data === "object" ? JSON.stringify(data) : String(data);
  console.info(`${PREFIX} ${stage} ${payload}`);
}

/** Compact routing snapshot for one Rochester request (no secrets or full prompts). */
export function summarizeRochesterRequestRouting(meta = {}) {
  return {
    correlationId: meta.correlationId || undefined,
    conversationId: meta.conversationId || undefined,
    userIntent: meta.userIntent || meta.turnId || undefined,
    intentReason: meta.intentReason || undefined,
    activeMpn: meta.activeMpn || undefined,
    followUp: meta.isFollowUp,
    narrowFollowUp: meta.isNarrowFollowUp,
    commerceClass: meta.commerceClass,
    responseMode: meta.turnId || meta.responseMode,
    tools: meta.tools,
    instructionBlocks: meta.instructionBlocks,
    constraintsIncluded: meta.includesConversationConstraints,
    promptBlockIncluded: meta.includesPromptBlock,
    historyMessages: meta.historyMessageCount,
    ragMode: meta.datasheetRagMode,
    ragFallback: meta.ragPerplexityFallbackTurn,
    retrievalCounts: meta.retrievalCounts,
    evidenceMpns: meta.evidenceMpns,
    model: meta.model,
    status: meta.status,
    error: meta.error,
  };
}
