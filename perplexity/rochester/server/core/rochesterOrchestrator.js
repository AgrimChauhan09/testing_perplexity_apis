import {
  buildSynthesisRequestHeaders,
  normalizeOpenAiChatCompletionsPayload,
  resolveRochesterSynthesisConfig,
} from "../shared/llmProviderConfig.js";
import {
  sliceMessagesForActiveTopicWindow,
  resolveActiveTopicPart,
} from "../shared/conversationContext.js";
import { extractRequestedCatalogPart } from "../shared/partNumbers.js";
import { resolveActivePartForFollowUp } from "../shared/conversationEntityResolve.js";
import { formatProductMemoryForSynthesis, buildRochesterProductMemory } from "../intent/rochesterProductMemory.js";
import { rochesterQueryRequestsCommerce, isRochesterParametricEngineeringQuery } from "../prompts/rochesterPrompt.js";
import {
  isCompletePricingBreakRequest,
  isCommercePricingTableFollowUp,
  isStockPriceTableRequest,
} from "../intent/rochesterProductMemory.js";
import { transformInlinePriceTierContent } from "../commerce/rochesterPricingPresentation.js";
import {
  ROCHESTER_COMMERCE_TOOL_SPECS,
  executeRochesterCommerceTool,
  applyAuthoritativeCommercePricingFromTools,
} from "../commerce/rochesterCommerceTools.js";
import { resolveRochesterTurnCommerceIntent } from "../commerce/rochesterTurnCommerceIntent.js";
import { tryDeterministicCommerceAnswer } from "../commerce/rochesterCommerceQuote.js";

const MAX_TOOL_ROUNDS = Number(process.env.ROCHESTER_ORCHESTRATOR_MAX_TOOL_ROUNDS) || 5;

/** Default: GPT conversation intelligence + tool loop (diagram). Set ROCHESTER_COMMERCE_DETERMINISTIC=1 for regex-only fast path. */
export function rochesterCommerceLlmFirstEnabled(readEnvVar = () => process.env) {
  return String(readEnvVar("ROCHESTER_COMMERCE_DETERMINISTIC") ?? "0").trim() !== "1";
}

const ORCHESTRATOR_SYSTEM = `You are the Rochester commerce conversation-intelligence layer (GPT-5 nano).

Phase 1 — understand and act:
- Read the full conversation (not only the latest message) to resolve part numbers, quantities, and follow-ups such as "what about 500?", "are you sure?", price verification, or "show a table".
- Infer intent: unit/total price, quantity change, verify price, inventory, price breaks, new part (ask for MPN only).
- Choose Rochester commerce tools via function calling; call verify_product_quote when the user doubts a price.
- Never invent prices, stock counts, or tier breaks. Tool JSON is the source of truth.
- When tier data is missing, say Rochester's API did not return complete breaks — do not estimate tiers.
- Distinguish catalogue inventory from confirmed sellable availability when tools return both signals.
- When the user requests a table, include a markdown table with Quantity, Unit price, and Extended columns using only tool data.
- Show unit prices with the same decimal precision as tool JSON (up to 4 places, e.g. $0.9785 — never round catalogue tiers to $0.98).
- When quoting a quantity, always state unit price AND line total (quantity × unit price from tools) when tool JSON includes extendedPriceUsd.
- Keep answers concise and conversational; use **bold** for part numbers and key quantities when helpful.
- When AUTHORITATIVE ACTIVE MPN is provided, every tool must use that part_number unless the latest user message explicitly names a different orderable MPN.
- Never answer about a different MPN than the active one when the user only changed quantity or asked for a table.

Phase 2 is handled in a separate answer-generation pass after tool JSON returns — do not invent prices before tools run.`;

const ANSWER_FROM_TOOLS_SYSTEM = `You format the final Rochester commerce answer from tool JSON only.

- Use structured API numbers for unit price, tier, quantity, extended total, and stock (preserve fractional digits from JSON — up to 4 decimal places on unit prices).
- For price verification: state whether the live price matches the earlier quote; show previous vs verified unit price when tool data allows.
- Never calculate prices yourself — multiply quantity × unit price only if extendedPriceUsd is present in tool JSON.
- Be concise and natural; use **bold** for MPN and key numbers.`;

export function rochesterOrchestratorEnabled() {
  return String(process.env.ROCHESTER_ORCHESTRATOR ?? "1").trim() !== "0";
}

const TECHNICAL_QUESTION_RE =
  /\b(pins?|pinout|pin[- ]?count|package|packaging type|footprint|case|dimensions?|size|voltage|current|temperature|frequency|power|resistance|capacitance|inductance|gain|bandwidth|noise|tolerance|ratings?|specs?|specifications?|features?|functions?|characteristics?|datasheet|thermal|isolation|esd|interface|protocol|memory|speed|timing|channels?|bits?|efficiency|leakage|rds|vce|vgs|vds|vf)\b/i;

export function shouldDelegateToRochesterOrchestrator({
  userQuery = "",
  messages = [],
  topicHint = "",
  rochesterDatasheetRagMode = false,
  clientConfig = {},
} = {}) {
  if (!rochesterOrchestratorEnabled()) return false;
  if (clientConfig?.clientId !== "rochester-electronics") return false;
  const q = String(userQuery || "").trim();
  if (!q) return false;
  if (/^\s*(hi|hello|hey|thanks|thank you)\b/i.test(q) && q.length < 48) return false;
  if (
    isRochesterParametricEngineeringQuery(q) &&
    !extractRequestedCatalogPart(q) &&
    !topicHint
  ) {
    return false;
  }
  const part =
    extractRequestedCatalogPart(q) ||
    topicHint ||
    resolveActivePartForFollowUp(messages, q) ||
    "";
  const commerceTurn =
    Boolean(part) &&
    (rochesterQueryRequestsCommerce(q) ||
      isCompletePricingBreakRequest(q) ||
      isCommercePricingTableFollowUp(q) ||
      isStockPriceTableRequest(q));
  if (commerceTurn) return true;
  if (rochesterDatasheetRagMode) return false;
  // Standard tier: a technical question about a part (pins, package, ratings …) is
  // answered from web search, not from the stock / price tools.
  if (part && TECHNICAL_QUESTION_RE.test(q)) return false;
  // Cross reference / replacement asks for other parts, not this part's stock or price.
  if (part && /\b(?:cross[\s-]?ref\w*|replacements?|replace|equivalents?|alternatives?|substitut\w*|second[\s-]source|drop[\s-]?in)\b/i.test(q)) return false;
  if (part) return true;
  return rochesterQueryRequestsCommerce(q);
}

function formatThreadForOrchestrator(messages = []) {
  const windowed = sliceMessagesForActiveTopicWindow(messages);
  const lines = [];
  for (const msg of windowed) {
    const role = msg?.role === "assistant" ? "Assistant" : "User";
    const text = String(msg?.content || "").trim();
    if (!text) continue;
    lines.push(`${role}: ${text.slice(0, 4000)}`);
  }
  return lines.join("\n\n");
}

function buildOrchestratorUserPrompt({ userQuery, messages, topicHint, memoryText }) {
  const thread = formatThreadForOrchestrator(messages);
  const blocks = [
    "Conversation thread (most recent topic window):",
    thread || "(empty)",
    "",
    `Latest user message: ${String(userQuery || "").trim()}`,
  ];
  if (topicHint) {
    blocks.push(`AUTHORITATIVE ACTIVE MPN (use for all tools): ${topicHint}`);
  }
  const intentPack = resolveRochesterTurnCommerceIntent({
    userQuery: String(userQuery || "").trim(),
    messages,
    topicHint: topicHint || "",
  });
  if (intentPack?.intent) {
    blocks.push(
      "",
      "Resolved turn context (application):",
      JSON.stringify({
        intent: intentPack.intent,
        partNumber: intentPack.partNumber || topicHint || null,
        quantity: intentPack.quantity,
      })
    );
  }
  if (memoryText) {
    blocks.push("", "Structured product memory from earlier turns:", memoryText);
  }
  blocks.push(
    "",
    "Decide intent, call Rochester commerce tools as needed, then answer the user's latest message."
  );
  return blocks.join("\n");
}

async function postChat(url, apiKey, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: buildSynthesisRequestHeaders(apiKey, url),
    body: JSON.stringify(body),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(`Orchestrator HTTP ${res.status}: ${text.slice(0, 400)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Orchestrator returned non-JSON: ${text.slice(0, 200)}`);
  }
}

/**
 * GPT-5 nano: conversation intelligence (tools) + answer generation from API results.
 */
export async function runRochesterOrchestrator({
  userQuery = "",
  messages = [],
  topicHint = "",
  clientConfig = {},
  readEnvVar = () => "",
  initialEnv = {},
  fetchImpl = fetch,
  timeoutMs,
} = {}) {
  const { url, apiKey, model } = resolveRochesterSynthesisConfig(readEnvVar, initialEnv);
  if (!url || !apiKey) {
    return { ok: false, error: "Missing OpenAI API key for Rochester orchestrator." };
  }

  const memory = buildRochesterProductMemory(sliceMessagesForActiveTopicWindow(messages));
  const memoryText = formatProductMemoryForSynthesis(memory, {
    activePart: topicHint,
    userQuery,
  });

  const userPrompt = buildOrchestratorUserPrompt({
    userQuery,
    messages,
    topicHint,
    memoryText,
  });

  const activePart =
    resolveActiveTopicPart(messages, userQuery) ||
    topicHint ||
    extractRequestedCatalogPart(userQuery) ||
    resolveActivePartForFollowUp(messages, userQuery) ||
    "";

  const intentPack = resolveRochesterTurnCommerceIntent({
    userQuery,
    messages,
    topicHint: activePart || topicHint,
  });
  const llmFirst = rochesterCommerceLlmFirstEnabled((k) => readEnvVar(k) || initialEnv[k]);
  if (!llmFirst) {
    const deterministic = await tryDeterministicCommerceAnswer({
      intentPack,
      userQuery,
      messages,
      topicHint: activePart || topicHint,
      clientConfig,
      fetchImpl,
      timeoutMs,
    });
    if (deterministic) {
      return { ok: true, text: deterministic, toolTrace: [], intent: intentPack.intent };
    }
  }

  const chatMessages = [
    { role: "system", content: ORCHESTRATOR_SYSTEM },
    { role: "user", content: userPrompt },
  ];
  if (activePart) {
    chatMessages.push({
      role: "system",
      content: `AUTHORITATIVE ACTIVE MPN for tool calls: **${activePart}**. Do not use other MPNs from earlier unrelated turns.`,
    });
  }

  const toolCtx = {
    clientConfig,
    fetchImpl,
    timeoutMs,
    userQuery,
    topicHint: activePart,
    activePart,
  };
  const toolTrace = [];
  const pricingToolResults = [];

  let response;
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const payload = normalizeOpenAiChatCompletionsPayload(
      {
        model,
        messages: chatMessages,
        tools: ROCHESTER_COMMERCE_TOOL_SPECS,
        tool_choice: "auto",
        temperature: 0.2,
        max_completion_tokens: 1200,
      },
      { chatUrl: url, model }
    );
    response = await postChat(url, apiKey, payload);
    const message = response?.choices?.[0]?.message;
    if (!message) break;

    const toolCalls = message.tool_calls || [];
    if (!toolCalls.length) {
      const text = String(message.content || "").trim();
      if (text) {
        const grounded = applyAuthoritativeCommercePricingFromTools(text, pricingToolResults);
        return {
          ok: true,
          text: transformInlinePriceTierContent(grounded),
          toolTrace,
        };
      }
      break;
    }

    chatMessages.push(message);
    for (const call of toolCalls) {
      const name = call?.function?.name;
      const args = call?.function?.arguments;
      const toolResult = await executeRochesterCommerceTool(name, args, toolCtx);
      toolTrace.push({ name, args, resultPreview: toolResult.slice(0, 500) });
      if (
        name === "get_all_price_breaks" ||
        name === "compare_quantity_prices" ||
        name === "get_product_price"
      ) {
        pricingToolResults.push({ name, result: toolResult });
      }
      chatMessages.push({
        role: "tool",
        tool_call_id: call.id,
        content: toolResult,
      });
    }
  }

  // Final answer pass without tools (grounded on tool outputs already in thread).
  const finalPayload = normalizeOpenAiChatCompletionsPayload(
    {
      model,
      messages: [
        ...chatMessages,
        { role: "system", content: ANSWER_FROM_TOOLS_SYSTEM },
        {
          role: "user",
          content:
            "Using only tool results above, write the final user-facing answer. Include unit + line total when quantity is known. Include a markdown pricing table if the user asked for one or compared quantities.",
        },
      ],
      temperature: 0.25,
      max_completion_tokens: 1600,
    },
    { chatUrl: url, model }
  );
  response = await postChat(url, apiKey, finalPayload);
  const finalText = String(response?.choices?.[0]?.message?.content || "").trim();
  if (!finalText) {
    return { ok: false, error: "Orchestrator produced no final text.", toolTrace };
  }
  const grounded = applyAuthoritativeCommercePricingFromTools(finalText, pricingToolResults);
  return {
    ok: true,
    text: transformInlinePriceTierContent(grounded),
    toolTrace,
  };
}
