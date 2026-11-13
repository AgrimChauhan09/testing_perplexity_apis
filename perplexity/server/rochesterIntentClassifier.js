/**
 * LLM intent classification for Rochester chat turns.
 *
 * Routing used to be keyword regexes ("deliver|ship|lead time" → commerce,
 * "upload a list|shortfall" → policy, "find|recommend + ldo|mcu…" → parametric).
 * Any phrasing outside the lists ("can it reach us by Friday?") silently fell
 * through to datasheet RAG. The synthesis model reads the latest message WITH
 * the conversation and returns the intent as JSON; the regex router remains
 * only as a fallback when this call fails or times out.
 *
 * The result is cached per (thread tail, latest message) so every routing call
 * site in the same request (proSearchTier, rochesterDatasheetRag, commerce
 * gating) sees the same decision without new plumbing.
 */
import { createHash } from "node:crypto";

export const ROCHESTER_LLM_INTENTS = [
  "commerce",
  "policy",
  "parametric",
  "part_technical",
  "general_theory",
  "other",
];

const SYSTEM_PROMPT = `You classify the LATEST user message in a chat with Rochester Electronics (an authorized distributor and licensed manufacturer of semiconductors). Use the conversation to resolve references ("it", "that", "them", "the part", "those").

Return ONLY a JSON object:
{"intent": "<one of: commerce | policy | parametric | part_technical | general_theory | other>",
 "part": "<the orderable part number this turn is about — named now or clearly referenced from the conversation — else empty string>",
 "reason": "<max 12 words: what the latest message asks, with references resolved>",
 "needs_site_info": <true | false>,
 "site_query": "<when needs_site_info is true: a standalone web search query for Rochester Electronics' official website that would find the policy / process page answering this; else empty string>"}

needs_site_info is true when a correct answer depends on Rochester Electronics' published policies, procedures or services rather than on a catalogue stock/price number or a datasheet value: delivery, shipping, lead times, order processing or expediting, what information an order or delivery confirmation requires, sourcing and authorization, certificates of conformance, traceability, documentation supplied with parts, quality, returns, warranty, lifecycle / long-term supply programs, website workflows. It is false for a plain stock / price / quantity check and for technical specifications.

Intent definitions:
- commerce: availability, stock, price, quote, quantity, minimum order, ordering, delivery / shipping timing, arrival dates, lead time, or whether Rochester can supply or ship a quantity of a specific part. Any question about WHEN or WHETHER goods can reach the customer is commerce.
- policy: questions about Rochester itself and its services or processes, not about a part's specifications (this includes sourcing / documentation / certificate / traceability questions even when a part is named): obsolescence / lifecycle support, long-term or multi-year supply needs (annual volumes over several years, "for another N years" — even when a quantity is given, this is a supply-program question, not a stock check), licensed manufacturing, replication, authorized sourcing vs brokers, certificates, traceability, quality, returns, warranty, website / account workflows (uploading a part or BOM list, handling shortfalls, requesting quotes or help).
- parametric: the user wants candidate parts found, recommended, listed or compared by requirements (device type, voltage, current, temperature, package, manufacturer, stock, power) and has not fixed one specific part; also refinements of such a search ("only ST", "include other manufacturers", "compare the closest matches").
  A message that only adds or changes requirements during such a search ("Single 5 V supply, rail-to-rail, low offset", "must work at -40 °C") is parametric too, even if an earlier answer recommended a part — the search must be re-run with the new requirements.
- part_technical: a technical, specification, datasheet, pinout, package, power, compatibility or comparison question about specific identified part(s) — the user is asking ABOUT a part, not adding search requirements.
- general_theory: a general electronics concept question not about a specific part.
- other: greetings, thanks, small talk, or anything else.`;

const CACHE_TTL_MS = 120_000;
const cache = new Map();

function tailKey(messages = [], userQuery = "") {
  const list = Array.isArray(messages) ? messages : [];
  const tail = list
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .slice(-6)
    .map((m) => `${m.role}:${String(m.content || "").slice(0, 400)}`)
    .join("\n");
  return createHash("sha1")
    .update(`${String(userQuery || "").trim().toLowerCase()}\n${tail}`)
    .digest("hex");
}

export function rememberRochesterLlmIntent(userQuery, messages, intent) {
  if (!intent) return;
  const now = Date.now();
  for (const [k, v] of cache) if (now - v.at > CACHE_TTL_MS) cache.delete(k);
  cache.set(tailKey(messages, userQuery), { at: now, intent });
}

/** Intent classified for this exact turn earlier in the same request, or null. */
export function getRochesterLlmIntent(userQuery = "", messages = []) {
  const hit = cache.get(tailKey(messages, userQuery));
  if (!hit || Date.now() - hit.at > CACHE_TTL_MS) return null;
  return hit.intent;
}

export function parseIntentJson(text = "") {
  const raw = String(text || "").trim();
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[0]);
    const intent = String(obj.intent || "").trim().toLowerCase();
    if (!ROCHESTER_LLM_INTENTS.includes(intent)) return null;
    const needsSiteInfo = obj.needs_site_info === true || String(obj.needs_site_info).toLowerCase() === "true";
    return {
      intent,
      part: String(obj.part || "").trim().slice(0, 64),
      reason: String(obj.reason || "").trim().slice(0, 160),
      needsSiteInfo,
      siteQuery: needsSiteInfo ? String(obj.site_query || "").trim().slice(0, 300) : "",
    };
  } catch {
    return null;
  }
}

/**
 * @param {{ userQuery: string, messages?: object[], callChat: (payload: object) => Promise<string>, timeoutMs?: number }} args
 *   callChat posts an OpenAI-style chat payload and resolves to the reply text.
 * @returns {Promise<{intent: string, part: string, reason: string, source: "llm"} | null>}
 */
export async function classifyRochesterTurnWithLlm({ userQuery, messages = [], callChat }) {
  const q = String(userQuery || "").trim();
  if (!q || typeof callChat !== "function") return null;
  const cached = getRochesterLlmIntent(q, messages);
  if (cached) return cached;
  const conversation = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .slice(-9, -1)
    .map((m) => ({ role: m.role, content: String(m.content || "").slice(0, m.role === "assistant" ? 700 : 400) }));
  try {
    const text = await callChat({
      temperature: 0,
      max_tokens: 220,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: JSON.stringify({ conversation, latest_message: q }) },
      ],
    });
    const parsed = parseIntentJson(text);
    if (!parsed) return null;
    const intent = { ...parsed, source: "llm" };
    rememberRochesterLlmIntent(q, messages, intent);
    return intent;
  } catch {
    return null;
  }
}
