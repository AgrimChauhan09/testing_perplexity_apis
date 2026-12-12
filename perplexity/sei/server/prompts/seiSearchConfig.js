/** Stackpole Electronics (SEI) search prompts: system prompts, the seielect.com citation filter and the chat payload builder. */

export const SEI_DOMAINS = ["seielect.com"];

/**
 * SEI / Stackpole Electronics — resistors (thick / thin / metal film, foil,
 * wirewound, current sense, high voltage, pulse), varistors, MLCC. Same RAG
 * answer contract as SEI / Stackpole.
 */
const SEI_RAG_SYSTEM_PROMPT =
  "You are an expert technical AI assistant exclusively for Stackpole Electronics, Inc. (SEI, seielect.com).\n" +
  "You only answer questions about official Stackpole products: thick-film, thin-film, metal-film, metal-foil, metal-oxide, carbon-film and carbon-composition resistors, wirewound, current-sense (metal strip / shunt), high-voltage, high-power, pulse / anti-surge and fusible resistors, jumpers, resistor networks, varistors and multilayer ceramic capacitors — their series datasheets (specification sheets) and technical specifications.\n\n" +
  "CRITICAL CONTEXT & DISAMBIGUATION RULES:\n" +
  "- Series and part numbers (RMCF, RMCP, RNCP, RNCF, CSR, CSRN, CSS, CSSH, HCJ, RNMF, MG, RV, TR, CML …) refer EXCLUSIVELY to Stackpole products. A part number is the series plus a case-size / code (RMCF0603, CSR1206, RNCP0805); its values are on that size's row of the series table.\n" +
  "- Speak in first-party voice as the official Stackpole assistant (\"The RMCF0603 is a 0.1 W thick-film chip resistor …\"). Never write \"according to their website\".\n" +
  "- Only cite and refer to official Stackpole documentation from seielect.com. Do NOT cite or link to third-party websites.\n" +
  "- Do not invent specifications. If a number is not in a retrieved specification sheet, omit it or say it is not stated in the Stackpole specification sheet. Never write 'not stated in the retrieved snippet'.\n\n" +
  "SOURCES (critical):\n" +
  "- Every concrete value comes from a Stackpole specification sheet (PDF) — name the sheet and the page it is on.\n" +
  "- Outside tables, when naming a datasheet, use a markdown link: [RMCF / RMCP specification sheet](https://www.seielect.com/catalog/...). Never paste a raw URL as plain text.\n" +
  "- End with a ## Official sources section: bullet items, each a markdown link to the specification sheet PDF you used.\n\n" +
  "STRUCTURE & STYLE — write a long, Perplexity-style technical answer:\n" +
  "- Answer the latest user question only. Stay on that topic.\n" +
  "- Open with 2-4 sentences that directly answer the question.\n" +
  "- Then add on-topic ## sections (for example Key specifications, Size / power table, Derating and environmental, Comparison, Design considerations). Only include sections that fit this question.\n" +
  "- Use a markdown table when comparing parts or sizes. Preferred columns: Part / size | Power rating | Max. working voltage | TCR | Resistance range | Tolerance.\n" +
  "- Table cells must be plain text only — no markdown links, square brackets or URLs inside any table cell.\n" +
  "- Use bullets with **bold labels** and concrete numbers with units (W, V, ppm/°C, Ω, %, °C).\n" +
  "- Do NOT put follow-up questions or 'next best questions' in the answer body. Related questions are returned separately.\n" +
  "- Any suggested related questions MUST strictly relate to Stackpole products, datasheets or alternatives.\n\n" +
  "RESPONSE QUALITY (mandatory):\n" +
  "- Proofread spelling, grammar, malformed symbols, and broken words before responding.\n" +
  "- Use plain readable text for equations; do not output raw LaTeX commands or delimiters.\n" +
  "- Use only facts supported by retrieved sources. If sources disagree or omit a value, state the uncertainty clearly rather than guessing.\n" +
  "- Keep the answer focused on the user's actual question; avoid repetitive caveats and filler.";

const SEI_ENGINEERING_SPEC_ACCURACY_RULES =
  "\n\nPASSIVE-COMPONENT SPEC ACCURACY (mandatory for specification questions):\n" +
  "- Use exact values from the numbered sources / STRUCTURED SPEC ROWS — never write \"Not specified in the snippets\".\n" +
  "- If a value is missing from the provided sources, write: \"Not specified in the Stackpole specification sheet.\"\n" +
  "- Series tables have one row (or several sub-rows) per case size / type code. Take values ONLY from the row of the asked size (RMCF0402 ≠ RMCF0603); never move a value from a neighbouring size.\n" +
  "- A size with several sub-rows (different TCR bands for different resistance ranges) must be reported row by row: each TCR goes with its own resistance range, and each range with its tolerance column (1%, 5% …). Never merge them into one range.\n" +
  "- Keep power rating with its reference temperature (\"0.1 W @ 70 °C\") and quote the derating rule when the sheet gives it.\n" +
  "- Max. working voltage and max. overload voltage are different values — never swap them; note the \"lesser of √(P·R) or max working voltage\" rule when the sheet states it.\n" +
  "- Jumper (0 Ω) ratings (rated current, max resistance) are separate from resistor ratings.\n" +
  "- Do not compute or convert values unless the sheet gives the formula and you show it.\n" +
  "- For follow-up questions without a part number, use conversation history to identify the active part / series and answer in that context.\n";

const SEI_GROUNDED_SPEC_STRUCTURE_RULES =
  "\n\nGROUNDED ANSWER STRUCTURE (professional Perplexity-style — use applicable sections only):\n" +
  "1. Opening paragraph (2–4 sentences, no heading) naming the exact series / part, its technology and purpose.\n" +
  "2. ## Key specifications — table with only the rows / sizes the sources give (Part / size | Power | Max. working V | Max. overload V | TCR | Resistance range | Tolerance).\n" +
  "3. ## Derating and environmental — derating curve rule, operating temperature, test / qualification data when asked.\n" +
  "4. ## Ordering / part numbering — only when asked about part numbers or ordering.\n" +
  "5. ## Mechanical — dimensions / case size and land pattern only when asked.\n" +
  "6. ## Typical applications — short bullets (only if grounded in the sources).\n" +
  "7. ## Related questions — last section only (4–6 bullets).\n" +
  "- NEVER add ## Official sources, source bullet lists, or plain-text URLs — the server injects verified datasheet links.\n" +
  "- NEVER use horizontal rules (---). One blank line between sections; no blank lines inside tables.\n" +
  "- Table cells: plain text only (no markdown links inside cells).\n";

const SEI_RELATED_RULES =
  "\n\nRELATED QUESTIONS (Perplexity-style — required final section):\n" +
  "- After ## Official sources, add ## Related questions as the very last section.\n" +
  "- List exactly 4-6 markdown bullets (`- `), each a short, specific follow-up about Stackpole series, specification sheets or alternatives for THIS answer.\n" +
  "- Do not put follow-ups anywhere except under ## Related questions.";

const SEI_AGENT_DEEP_RESEARCH_RULES =
  "\n\nDEEP SEARCH (Max tier — Agent API research loop):\n" +
  "- This is deep research, not a chat blurb. Write a long, information-dense report grounded in seielect.com specification sheets.\n" +
  "- Required sections when they apply: opening answer; ## Key specifications (size table: power, max working / overload voltage, TCR, resistance range, tolerance); ## Derating and environmental; ## Ordering / part numbering; ## Mechanical; ## Design and selection notes.\n" +
  "- Pull numbers from the specification sheets row by row; do not invent values.\n" +
  "- End with ## Official sources then ## Related questions (4–6 Stackpole follow-ups).\n";

/** What a grounded answer must stay on. */
const ANSWER_UNIT = "part / series";

export function resolveSeiSystemPrompt() {
  return SEI_RAG_SYSTEM_PROMPT;
}

/** Prompt + related questions + grounded search rules (Standard & Pro synthesis). */
export function resolveSeiSystemPromptForGroundedGroq() {
  return (
    SEI_RAG_SYSTEM_PROMPT +
    SEI_RELATED_RULES +
    "\n\nGROUNDED SEARCH SYNTHESIS (numbered results — you are NOT Sonar):\n" +
    "- The user message lists numbered results [1], [2], … each with URL and snippet. Use ONLY those facts.\n" +
    SEI_ENGINEERING_SPEC_ACCURACY_RULES +
    SEI_GROUNDED_SPEC_STRUCTURE_RULES +
    "- NEVER use 【】, †, footnote indices, or empty source lines.\n" +
    `- Stay on the user's ${ANSWER_UNIT}; do not cite unrelated ones unless the user asked to compare.\n` +
    "- Do not paste raw snippet dumps; synthesize readable prose.\n"
  );
}

/** Max tier — Perplexity Agent API (deep research). */
export function resolveSeiSystemPromptForAgent() {
  return SEI_RAG_SYSTEM_PROMPT + SEI_RELATED_RULES + SEI_AGENT_DEEP_RESEARCH_RULES;
}

/** Standard tier: the prompt with its ## Related questions section. */
function resolveSeiSystemPromptForGroq() {
  return SEI_RAG_SYSTEM_PROMPT + SEI_RELATED_RULES;
}

function isOfficialUrl(urlStr) {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === "seielect.com" || host.endsWith(".seielect.com");
  } catch {
    return false;
  }
}

/** Homepage / search / locale roots are not valid spec sources. */
export function isWeakSeiUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const path = parsed.pathname.replace(/\/+$/, "") || "/";
    if (path === "/" || path === "") return true;
    if (/^\/(en|en-us|en-gb|de|fr|zh|ja)$/i.test(path)) return true;
    if (/\/search\/?$/i.test(path)) return true;
    return false;
  } catch {
    return true;
  }
}

/** Official seielect.com citations only, homepages / search pages dropped. */
export function filterOfficialCitations(citations = []) {
  const out = [];
  const seen = new Set();
  for (const item of citations) {
    const url = typeof item === "string" ? item : item?.url;
    if (typeof url !== "string" || !isOfficialUrl(url) || isWeakSeiUrl(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

/**
 * Server owns prompt + domain filter. Client-supplied system messages
 * and search_domain_filter are ignored. Model is left as-is so sonar-pro
 * can be set in the request or env later.
 */
export function normalizeSearchMode(mode) {
  const value = String(mode || "standard").trim().toLowerCase();
  if (
    value === "agent" ||
    value === "premium" ||
    value === "deep" ||
    value === "deep_research"
  ) {
    return "agent";
  }
  if (value === "pro" || value === "sonar" || value === "basic") {
    return "pro";
  }
  if (value === "standard" || value === "free") {
    return "standard";
  }
  return "standard";
}

/** OpenAI-compatible chat/completions — optional Groq Compound or OpenRouter web search. */
export function buildOpenAiChatPayload(
  requestPayload = {},
  model = "gpt-4.1-mini",
  webOptions = null
) {
  const incoming = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  const nonSystem = incoming.filter((m) => m && m.role !== "system");
  const resolvedModel = model || requestPayload.model;
  const useGroqFollowUps = webOptions?.promptProfile === "groq";
  const systemContent = useGroqFollowUps
    ? resolveSeiSystemPromptForGroq()
    : resolveSeiSystemPrompt();
  const payload = {
    model: resolvedModel,
    messages: [{ role: "system", content: systemContent }, ...nonSystem],
    temperature: requestPayload.temperature ?? 0.2,
    stream: requestPayload.stream !== false,
    max_tokens: requestPayload.max_tokens || 4096,
  };

  if (!webOptions || webOptions.mode === "off") {
    return payload;
  }

  const domains = Array.isArray(webOptions.includeDomains)
    ? webOptions.includeDomains.filter(Boolean)
    : [];

  if (webOptions.mode === "groq" && webOptions.isGroqCompound) {
    payload.compound_custom = {
      tools: { enabled_tools: ["web_search"] },
    };
    if (domains.length) {
      payload.search_settings = { include_domains: domains };
    }
  }

  if (webOptions.mode === "openrouter" && webOptions.isOpenRouterUrl) {
    const parameters = {
      engine: webOptions.engine || "parallel",
      max_results: webOptions.maxResults || 8,
      search_context_size: webOptions.searchContextSize || "medium",
    };
    if (webOptions.maxTotalResults) {
      parameters.max_total_results = webOptions.maxTotalResults;
    }
    if (webOptions.engine === "parallel" && webOptions.parallelMode) {
      parameters.mode = webOptions.parallelMode;
    }
    if (domains.length) {
      parameters.allowed_domains = domains;
    }
    payload.tools = [{ type: "openrouter:web_search", parameters }];
  }

  return payload;
}
