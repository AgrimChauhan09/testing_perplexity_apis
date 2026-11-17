/**
 * Advanced Energy turn understanding — ONE short LLM call per non-trivial turn.
 *
 * Reads the latest message WITH the recent conversation and returns:
 *   intent            product_discovery | specification | datasheet | pinout |
 *                     comparison | troubleshooting | clarification_needed |
 *                     out_of_scope | conversational | other
 *   products          AE models / series this turn is about (named now OR referenced:
 *                     "it", "its", "that model", "the second one")
 *   is_follow_up      the message depends on earlier turns
 *   standalone_query  the question rewritten with references resolved (replaces the
 *                     old follow-up contextualizer call — no extra LLM round trip)
 *   clarification_question  when the request cannot be answered without one detail
 *   answer_depth      short | detailed
 *
 * Greetings / thanks / goodbyes never get here (aeConversation.js answers them
 * with zero LLM calls). On timeout / bad JSON this returns null and the caller
 * keeps the previous rule-based behaviour.
 *
 * Config: AE_INTENT_CLASSIFIER (default on; "0" disables), AE_INTENT_TIMEOUT_MS.
 */
import { createHash } from "node:crypto";

export const AE_INTENTS = [
  "product_discovery",
  "specification",
  "datasheet",
  "pinout",
  "comparison",
  "troubleshooting",
  "clarification_needed",
  "out_of_scope",
  "conversational",
  "other",
];

export function aeIntentClassifierEnabled(env = process.env) {
  return !/^(0|false|off|no)$/i.test(String(env.AE_INTENT_CLASSIFIER ?? "1").trim());
}

const SYSTEM_PROMPT = `You route messages for the Advanced Energy (advancedenergy.com) technical product-support assistant. Advanced Energy makes AC-DC and DC-DC power supplies (e.g. LCM, LPP, NCF, MINT, CSV, CSU, CoolX, iMP, NeoPower), medical power, high-voltage modules and amplifiers (UltraVolt, Trek), RF / plasma power, SCR power controllers (Thyro), pyrometers and thermal imaging (Impac, Mikron, Luxtron) and test / measurement instruments.

Classify the LATEST user message, using the conversation to resolve references ("it", "its", "that one", "the second model", "same for the 48 V version").

Return ONLY a JSON object:
{"intent": "<product_discovery | specification | datasheet | pinout | comparison | troubleshooting | clarification_needed | out_of_scope | conversational | other>",
 "products": ["<AE model / series names this turn is about, exactly as written in the conversation, most relevant first; [] if none>"],
 "is_follow_up": <true | false>,
 "standalone_query": "<the latest message rewritten as one self-contained question with every reference replaced by the product name; keep the user's exact ask; do not answer it>",
 "clarification_question": "<only for clarification_needed: one short question asking for the missing detail; else empty>",
 "answer_depth": "<short | detailed>"}

Intent definitions:
- product_discovery: find / recommend / list AE products for requirements or an application ("a 300 W medical supply", "what do you have for plasma etch").
- specification: a spec / rating / feature / compliance / mechanical question about identified product(s).
- datasheet: the user wants the datasheet, manual, technical reference or another document itself (a link / file / "as evidence"), not a value from it.
- pinout: pin assignment, connector, signal or wiring question.
- comparison: compare two or more products, or "difference between X and Y", or "which is better for ...".
- troubleshooting: something is not working, a fault / alarm / LED / shutdown / unexpected behaviour, or how to diagnose / fix / configure.
- clarification_needed: a technical question that cannot be answered because the product is not named and cannot be resolved from the conversation, e.g. "what is the efficiency?" as the first message. Do NOT use it when the conversation already identifies the product.
- out_of_scope: not about Advanced Energy products or power / thermal / RF engineering support (weather, sports, general chit-chat questions, coding help, other companies' products, personal advice).
- conversational: greetings, thanks, goodbyes, declining further help ("no I don't want anything", "leave it"), acknowledgements.
- other: anything else about Advanced Energy (company, support contacts, general engineering concepts related to AE products).

answer_depth is "short" for a single value or yes/no question, "detailed" for explanations, comparisons, discovery and troubleshooting.`;

const CACHE_TTL_MS = 120_000;
const cache = new Map();

function threadTail(messages = []) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .slice(-9, -1)
    .map((m) => ({
      role: m.role,
      // Assistant answers carry the product names; their source lists do not help.
      content: String(typeof m.content === "string" ? m.content : "")
        .replace(/\n(?:#{1,3}\s*)?(?:Official sources|Related questions|Sources)\s*\n[\s\S]*$/i, "")
        .slice(0, m.role === "assistant" ? 700 : 400),
    }));
}

function cacheKey(userQuery, tail) {
  return createHash("sha1").update(`${String(userQuery).trim().toLowerCase()}\n${JSON.stringify(tail)}`).digest("hex");
}

export function parseAeIntentJson(text = "") {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  if (!m) return null;
  let obj;
  try {
    obj = JSON.parse(m[0]);
  } catch {
    return null;
  }
  const intent = String(obj.intent || "").trim().toLowerCase();
  if (!AE_INTENTS.includes(intent)) return null;
  const products = (Array.isArray(obj.products) ? obj.products : [obj.products])
    .map((p) => String(p || "").trim())
    .filter((p) => p && p.length <= 64)
    .slice(0, 4);
  const standalone = String(obj.standalone_query || "").replace(/\s+/g, " ").trim().slice(0, 400);
  return {
    intent,
    products,
    isFollowUp: obj.is_follow_up === true || String(obj.is_follow_up).toLowerCase() === "true",
    standaloneQuery: standalone,
    clarificationQuestion: intent === "clarification_needed" ? String(obj.clarification_question || "").trim().slice(0, 300) : "",
    answerDepth: String(obj.answer_depth || "").toLowerCase() === "short" ? "short" : "detailed",
  };
}

/**
 * @param {{ userQuery: string, messages?: object[], callChat: (payload: object) => Promise<string> }} args
 * @returns {Promise<null | { intent, products, isFollowUp, standaloneQuery, clarificationQuestion, answerDepth, source: "llm", ms }>}
 */
export async function classifyAeTurnWithLlm({ userQuery, messages = [], callChat }) {
  const q = String(userQuery || "").trim();
  if (!q || typeof callChat !== "function") return null;
  const tail = threadTail(messages);
  const key = cacheKey(q, tail);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  const t0 = Date.now();
  try {
    const text = await callChat({
      temperature: 0,
      max_tokens: 260,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: JSON.stringify({ conversation: tail, latest_message: q }) },
      ],
    });
    const parsed = parseAeIntentJson(text);
    if (!parsed) return null;
    const value = { ...parsed, source: "llm", ms: Date.now() - t0 };
    const now = Date.now();
    for (const [k, v] of cache) if (now - v.at > CACHE_TTL_MS) cache.delete(k);
    cache.set(key, { at: now, value });
    return value;
  } catch {
    return null;
  }
}

/**
 * Writer instructions for this turn (added to the AE synthesis prompt). They
 * override the generic "write a long answer" default where the turn needs it.
 */
export function aeTurnStyleInstructions(intent) {
  if (!intent) return "";
  const lines = [];
  const products = intent.products?.length ? intent.products.join(", ") : "";
  if (intent.standaloneQuery && intent.isFollowUp) {
    lines.push(`LATEST MESSAGE, RESOLVED AGAINST THE CONVERSATION: "${intent.standaloneQuery}". Answer exactly that.`);
  }
  if (products) lines.push(`Product(s) this turn is about: ${products}. Only report facts the sources attribute to them.`);
  switch (intent.intent) {
    case "comparison":
      lines.push(
        "COMPARISON TURN: open with 1-2 sentences naming the key difference, then ONE markdown table: first column Parameter, then exactly one column per product with the product name as the column header, one row per spec that the sources give for at least one product (write \"not stated\" for the other). Then at most 3 bullets on when to choose which. Do not pad with unrelated sections.\n" +
          "PRODUCT ISOLATION: fill each product's column ONLY from the STRUCTURED SPEC ROWS listed under that product and from numbered sources whose title names that product. Never copy a value from one product's rows into another product's column, even when the products look alike. When a value differs by model variant (e.g. a suffix letter or output voltage), name the variant in the cell."
      );
      break;
    case "troubleshooting":
      lines.push(
        "TROUBLESHOOTING TURN: give the likely causes and a numbered list of checks / steps taken from the sources (protection behaviour, LED / alarm meaning, signal levels, PMBus status bits, derating). Say clearly when the documentation does not cover the symptom and suggest contacting Advanced Energy support. No marketing sections."
      );
      break;
    case "pinout":
      lines.push("PINOUT TURN: answer with ONE table with columns Pin | Signal | Function for the asked connector only — the Pin column must hold the pin number exactly as the sources give it (e.g. PIN 6). Then one line naming the mating connector if the sources give it. No other sections.");
      break;
    case "product_discovery":
      lines.push(
        "DISCOVERY TURN: recommend only AE series that the sources show meeting the stated requirements, in one table (Series | Key ratings | Why it fits). Do not list generic examples that do not match the requirements."
      );
      break;
    case "specification":
    case "other":
      lines.push(
        "SPECIFICATION TURN (research-grade answer): open with the direct answer — exact value(s) with units — in 1-2 sentences and say which document, section and page it comes from (use the source titles, e.g. \"CSV datasheet — Ordering Information, p. 3\"). " +
          "Then ## Key details: 3-8 bullets with values from the SAME parameter family as the question (for an output-voltage question: other outputs, currents, set-point tolerance, adjustment range, regulation, ripple; for an efficiency question: efficiency at other loads / lines, power factor). " +
          "Do NOT list environmental, MTBF, altitude, humidity or compliance data unless the question asks about them. " +
          "Add ## Notes only when the sources state a condition that changes the asked value; otherwise omit it. No marketing filler, no unrelated sections."
      );
      break;
    default:
      break;
  }
  if (intent.answerDepth === "short" && intent.intent === "specification") {
    lines.push("The user asked a single value: keep the opening answer tight, but still include ## Key details and the source references.");
  }
  lines.push(
    "EVIDENCE: every number must come from the numbered sources / STRUCTURED SPEC ROWS above and name its document + page. If the sources do not contain the asked value, say so plainly — never infer a value from the model number, a similar product or general knowledge. Copy values exactly as written (same units); do not compute differences, ratios, totals or unit conversions. Values not found in the documents are removed automatically after you write."
  );
  lines.push(
    "CONDITIONS: a value is only valid under the condition the document states. If the user asks for a specific condition (load %, input voltage, temperature, variant) and the documents give only a general / typical / other-condition value, say the asked condition is not stated and quote the general value WITH its own condition — never present it as the value at the asked condition. " +
      "ABSENCE: if the documents do not mention a feature, say \"the documentation does not state …\" — do not turn absence into \"does not support\" or \"supports\"."
  );
  lines.push(
    "CONFLICTS: if two documents of the same product state different values for the same parameter (e.g. datasheet vs technical reference, or a ⚠ CONFLICT line), show both values with their documents and say they differ — do not silently pick one."
  );
  lines.push(
    "USER CLAIMS: if the user's message asserts a value or feature (\"it gives 500 W, right?\", \"it has PMBus\"), check it against the sources first: confirm it with the source, correct it with the documented value, or say the documents do not state it. Never agree with an unsupported claim."
  );
  lines.push("Do not repeat generic product example lists.");
  return lines.join("\n");
}
