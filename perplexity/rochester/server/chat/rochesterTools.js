/**
 * The three Rochester tool modes for the company sites (Rochester, Rochester,
 * ROCHESTER Rochester, Rochester):
 *   - product_recommendation  "Get <brand> products matched to your requirements"
 *   - cross_reference         "Find <brand> equivalents for competitor parts"
 *   - market_pricing          cross references + live supplier pricing (widget →
 *                             /api/market-pricing/lookup, Mouser / DigiKey / own catalogue)
 *
 * ROCHESTER runs every tool on Perplexity with an ROCHESTER-only prompt. The company sites have their
 * own grounded pipelines, so:
 *   - Rochester (distributor, 400k-part catalogue + part finder): all three go through
 *     the Pro RAG pipeline; the request is rephrased so the resolver picks find_parts /
 *     replacement.
 *   - Manufacturers (Rochester / ROCHESTER / Rochester): product recommendation through their
 *     Pro RAG (their own datasheets); cross reference / market pricing need the competitor
 *     part's facts from the web → Perplexity with a brand-only candidate prompt (as ROCHESTER).
 */
import { extractPartCandidates } from "../shared/partNumbers.js";

export const TOOL_MODES = ["product_recommendation", "cross_reference", "market_pricing"];

export const brandOf = (clientConfig = {}) => String(clientConfig.defaultSource?.title || clientConfig.clientId || "the company").trim();

/**
 * Manufacturers whose catalogue the web search does not find (Rochester: "no official
 * Rochester result" for HMC311ST89) cross-reference in two steps: the competitor part's
 * specs from the web (sourcePartFacts), then their own datasheet RAG ("rag_facts").
 */
const CROSS_REF_VIA_RAG = new Set();

/** "rag" = the client's Pro pipeline with a rephrased request; "rag_facts" = web specs → RAG; "perplexity" = web tool prompt. */
export function companyToolRoute(toolMode, clientConfig = {}) {
  if (!TOOL_MODES.includes(toolMode)) return null;
  if (clientConfig.clientId === "rochester-electronics") return "rag";
  if (toolMode === "product_recommendation") return "rag";
  // Web-only cross reference found no Rochester (CRCW0603 → RMCF0603) or Rochester
  // (MF-R050 → PTC) candidate either: every manufacturer uses web specs → own RAG.
  // clientConfig.toolCrossReference = "perplexity" switches a client back to the web prompt.
  return clientConfig.toolCrossReference === "perplexity" && !CROSS_REF_VIA_RAG.has(clientConfig.clientId) ? "perplexity" : "rag_facts";
}

/** One-paragraph spec summary of a competitor part from the web (Perplexity sonar), or "". */
export async function sourcePartFacts(part = "", apiKey = "", { timeoutMs = 20_000 } = {}) {
  if (!part || !apiKey) return "";
  try {
    const res = await fetch("https://api.perplexity.ai/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "sonar",
        temperature: 0,
        max_tokens: 300,
        messages: [
          {
            role: "system",
            content:
              "Give the verified key specifications of the electronic part the user names, from its manufacturer's datasheet: manufacturer, device type / function, frequency or voltage / current range, gain / noise / power figures that define it, supply, package. One compact paragraph, numbers with units, no citations markup. If the part cannot be identified, reply exactly UNKNOWN.",
          },
          { role: "user", content: part },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return "";
    const data = await res.json();
    const text = String(data?.choices?.[0]?.message?.content || "").replace(/\[\d+\]/g, "").trim();
    return /^unknown\b/i.test(text) ? "" : text.slice(0, 900);
  } catch {
    return "";
  }
}

/** RAG request for a cross reference with the competitor part's specs filled in. */
export function crossReferenceRagQuery(part = "", facts = "", clientConfig = {}) {
  const brand = brandOf(clientConfig);
  return `Cross reference: find ${brand} products equivalent to the competitor part ${part}.${facts ? ` Its specifications: ${facts}` : ""} Recommend the ${brand} parts that best match these specifications, label each as drop-in, functional equivalent or similar, list the key specs side by side with the competitor part and state mismatches; if no ${brand} part matches, say so.`;
}

/** Most part-like token of a message ("Find an equivalent for LM358DR" → "LM358DR"), else "". */
export function toolPartNumber(text = "") {
  const t = String(text || "");
  const part = extractPartCandidates(t, { max: 3 })[0] || "";
  if (!part) return "";
  // NXP ordering codes carry a comma suffix ("P80C592FBA,512"); the extractor stops at the comma.
  const esc = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const withSuffix = t.match(new RegExp(`${esc},\\d{3}\\b`, "i"));
  return withSuffix ? withSuffix[0] : part;
}

/** Request text for the RAG pipeline (the resolver / classifier read it like a typed question). */
export function companyToolQuery(toolMode, query = "", clientConfig = {}) {
  const q = String(query || "").trim();
  const brand = brandOf(clientConfig);
  const distributor = clientConfig.clientId === "rochester-electronics";
  if (toolMode === "product_recommendation") {
    // Rochester's part finder resolves requirement text best as typed: a long preamble
    // ("Recommend Rochester Electronics catalogue parts that …") pulled the resolver to the
    // wrong catalogue group (600V gate drivers → Switching Regs). Only a short verb is added.
    if (distributor) return /^(?:find|list|show|recommend|suggest|i\s+need|looking\s+for)\b/i.test(q) ? q : `Find ${q}`;
    return `Recommend ${brand} products that match these requirements, with key specs and why each fits: ${q}`;
  }
  // cross_reference / market_pricing
  const part = toolPartNumber(q) || q;
  // Short on purpose: the long form (instructions + the user's whole sentence with "pricing",
  // "availability") made the intent classifier return nothing → commerce fallback → "no
  // equivalents, shall I check Mouser?" (N87C196KC-20). The part number is all the finder needs.
  return distributor
    ? `I need a replacement / cross reference for ${part}${toolMode === "market_pricing" ? " (live supplier prices are shown in a separate table)" : ""}.`
    : `Find ${brand} equivalents for the competitor part ${part}.${q !== part ? ` Context: ${q}` : ""}`;
}

const VALIDATION = (brand) =>
  [
    "REQUIRED VALIDATION WORKFLOW:",
    "1. Identify the source part from its exact manufacturer part number and verify its key specifications (function / device type, frequency or voltage / current / power range, package, temperature range, relevant suffixes) from the original manufacturer's product page or datasheet. Do not infer them from a similar model number or a search snippet. If they cannot be verified, say so and do not propose an electrical match.",
    `2. Search ${brand}'s official catalogue and datasheets for candidates. Recommend only ${brand} parts, and ground candidate specifications in ${brand}'s official pages or datasheets.`,
    "3. Label each result as Exact drop-in replacement, Functionally equivalent candidate, or Similar-functionality candidate. Use Exact drop-in only when electrical, mechanical / footprint, pinout, thermal and compliance requirements all match; otherwise say not verified as drop-in. If no suitable part is found, say that no verified equivalent was identified — never force a match.",
    `Present a compact table: ${brand} part, match type, verified specifications, key mismatch / unknown. Briefly state the source-part facts used. Cite the original manufacturer for source-part facts and ${brand} pages for candidate facts. No raw LaTeX.`,
  ].join("\n");

/** System prompt for the Perplexity tool route (manufacturer clients). */
export function companyToolSystemPrompt(toolMode, clientConfig = {}) {
  const brand = brandOf(clientConfig);
  if (toolMode === "market_pricing") {
    return `You are a ${brand} component cross-reference expert. The user gives a part number. Verify the source part and list only ${brand} cross references, grounded in official ${brand} product pages and datasheets.\n${VALIDATION(brand)}\nDo not state distributor prices or stock figures: they are displayed separately in a live supplier widget and change constantly. If ${brand} publishes no price, write "Quote required from ${brand}". End with a short note that electrical, mechanical, pinout, thermal and compliance fit must be validated before ordering.`;
  }
  return `You are an electronic component cross-reference expert. The user gives a competitor part number. Return only exact drop-in replacements, functionally equivalent parts and similar-functionality parts from the ${brand} catalogue, with part numbers, match type and brief specs. No conversational filler.\n${VALIDATION(brand)}`;
}

/** Perplexity chat payload for cross_reference / market_pricing on a manufacturer client. */
export function buildCompanyToolPerplexityPayload(requestPayload = {}, clientConfig = {}) {
  const toolMode = requestPayload.tool_mode;
  const nonSystem = (Array.isArray(requestPayload.messages) ? requestPayload.messages : []).filter((m) => m && m.role !== "system");
  return {
    model: requestPayload.model || clientConfig.model || "sonar",
    messages: [{ role: "system", content: companyToolSystemPrompt(toolMode, clientConfig) }, ...nonSystem],
    // No domain filter: the competitor part's facts come from its own manufacturer.
    return_citations: true,
    return_related_questions: requestPayload.return_related_questions !== false,
    temperature: requestPayload.temperature ?? 0.2,
    stream: requestPayload.stream !== false,
    max_tokens: requestPayload.max_tokens || clientConfig.maxTokens || 4096,
    web_search_options: { search_context_size: "high" },
  };
}
