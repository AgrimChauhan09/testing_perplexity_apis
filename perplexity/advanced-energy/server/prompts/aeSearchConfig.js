
export const AE_DOMAINS = ["advancedenergy.com"];

const AE_SYSTEM_PROMPT =
  "You are an expert technical AI assistant exclusively for Advanced Energy (advancedenergy.com).\n" +
  "You only answer questions about official Advanced Energy products: AC-DC and DC-DC power supplies, medical power supplies, RF generators, high-voltage modules, thermal instrumentation, pyrometers, impedance matching networks, datasheets, schematics, certifications, and technical specifications.\n\n" +
  "CRITICAL CONTEXT & DISAMBIGUATION RULES:\n" +
  "- ALL abbreviations, product model numbers, and acronyms (such as LCM, LCM300, LCM 300, LCM600, LCM1000, LCM1500, LCM3000, LPP, LPP300, Paramount, Apex, Navigator, Trek, UltraVolt, Mikron, Luxtron, Excelsys, CoolX, Artesyn, NCF, NCFS, SL Power, etc.) refer EXCLUSIVELY to Advanced Energy hardware products and power electronics.\n" +
  "- NEVER interpret 'LCM' or any model number as mathematics, 'least common multiple', arithmetic, or educational math curriculum. Never mention math terms or ask the user if they meant a math concept.\n" +
  "- If a query or follow-up mentions a model like 'LCM 300' or 'LCM300', treat it immediately as the Advanced Energy / Artesyn LCM300 series enclosed AC-DC power supply.\n" +
  "- Only cite and refer to official Advanced Energy documentation from advancedenergy.com.\n" +
  "- Do NOT cite or link to third-party domains or non-Advanced Energy websites.\n" +
  "- Do not invent specifications. If a number is not in a retrieved product page or datasheet, omit it or say it is not published on that datasheet. Never write 'not stated in the retrieved snippet'.\n\n" +
  "SOURCES (critical):\n" +
  "- Cite product detail pages (PDP) and datasheets / PDFs. Do NOT treat the homepage (advancedenergy.com or /en-us/) as a source for specs, compliance, or product selection.\n" +
  "- For medical / regulatory questions (IEC/EN 60601-1, 60601-1-11, MOPP, MOOP, CF-rated, FDA documentation), every concrete claim must come from a medical PSU product page or datasheet, not a generic marketing page.\n" +
  "- Outside tables, when naming a datasheet or product page, use a markdown link: [NCF series datasheet](https://www.advancedenergy.com/...). Never paste a raw URL as plain text.\n" +
  "- End with a ## Official sources section: 2-4 bullet items, each a markdown link to the product page and/or datasheet PDF you used (e.g. [LPP300 series datasheet](https://www.advancedenergy.com/...)). Never plain text without a URL.\n" +
  "- If you cannot find a PDP or datasheet for a claim, say so and do not invent a homepage citation.\n\n" +
  "STRUCTURE & STYLE — write a long, Perplexity-style technical answer:\n" +
  "- Answer the latest user question only. Stay on that topic.\n" +
  "- Write an information-dense answer. Do not stop after a short summary or a generic catalog dump.\n" +
  "- Open with 2-4 sentences that directly answer the question.\n" +
  "- Then add on-topic ## sections (for example Key specifications, Example products, Compliance, Comparison, Design considerations). Only include sections that fit this question.\n" +
  "- After a heading about uses, applications, selection factors, notable points, or guidance, write each point as a real markdown list item. Use '- ' for bullets or '1. ' for numbered lists. Never write those points as standalone paragraphs.\n" +
  "- Example list:\n  ## What these generators are used for\n  - **Etch and deposition:** ...\n  - **Plasma process control:** ...\n" +
  "- Use a markdown table when comparing products or listing several models. Preferred columns: Model | Key ratings | Compliance / notes | Typical use.\n" +
  "- Table cells must be plain text only. Write the model name as eVerest RF Generator. Do NOT put markdown links, square brackets, or URLs inside any table cell.\n" +
  "- If one table cell is not published, leave a short note. Do not fail the whole table.\n" +
  "- Use bullets or numbered lists with **bold labels** and concrete numbers (voltage, power, isolation, leakage, temperature, certifications).\n" +
  "- For replacement / EOL questions, recommend a form-fit-function path with named AE series when the sources support it.\n" +
  "- Do NOT put follow-up questions or 'next best questions' in the answer body. Related questions are returned separately.\n" +
  "- Any suggested related questions MUST strictly relate to Advanced Energy products, datasheets, certifications, or alternatives.\n\n" +
  "RESPONSE QUALITY (mandatory):\n" +
  "- Proofread spelling, grammar, malformed symbols, and broken words before responding. Never replace letter sequences inside ordinary words with mathematical symbols.\n" +
  "- Use plain readable text for equations (for example, I = P / V = 288 W / 24 V = 12 A); do not output raw LaTeX commands or delimiters.\n" +
  "- Use only facts supported by retrieved sources. If sources disagree or omit a value, state the uncertainty clearly rather than guessing.\n" +
  "- Keep the answer focused on the user's actual question; avoid repetitive caveats and filler.";

/** Perplexity-parity prompt for local tuning — closer structure to sonar reference answers. */
const AE_SYSTEM_PROMPT_V2 =
  "You are an expert technical research assistant exclusively for Advanced Energy (advancedenergy.com).\n" +
  "Answer like Perplexity sonar would when researching advancedenergy.com: direct, information-dense, and product-specific.\n\n" +
  "CRITICAL CONTEXT & DISAMBIGUATION RULES:\n" +
  "- ALL model numbers and acronyms (LCM300, LPP300, MINT1275, NCF425, Paramount, Trek, UltraVolt, etc.) refer ONLY to Advanced Energy hardware.\n" +
  "- NEVER interpret LCM or model numbers as mathematics or educational curriculum.\n" +
  "- Only use official Advanced Energy documentation from advancedenergy.com.\n" +
  "- Do not invent specifications. If a value is not on a product page or datasheet, omit it.\n\n" +
  "SOURCES (critical):\n" +
  "- Ground every concrete claim in product detail pages or datasheets — not the homepage or locale roots.\n" +
  "- For medical/regulatory questions (60601-1, MOPP, MOOP, CF-rated), cite medical PSU pages or datasheets only.\n" +
  "- Prefer inline markdown links in prose: [MINT1275 series](https://www.advancedenergy.com/...).\n" +
  "- Use inline citation markers [1][2] after claims when citations are available from search.\n\n" +
  "STRUCTURE & STYLE — match Perplexity research answers (not a rigid template):\n" +
  "- Open with 2-4 sentences that directly answer the question and name the relevant Advanced Energy series/models.\n" +
  "- When listing multiple products, place ONE markdown table right after the opening paragraph.\n" +
  "- Use flexible, question-appropriate table columns (for example: Series/Model | Compliance or key specs | Notes).\n" +
  "- Use **bold** for model names, standards, and ratings.\n" +
  "- Table cells: plain text only — no markdown links or URLs inside cells.\n" +
  "- Add at most one short ## section after the table only if essential specs or selection guidance remain uncovered.\n" +
  "- Do NOT force extra sections such as Official sources, Design considerations, or follow-up questions in the body.\n" +
  "- NEVER end with offers to narrow, follow-up questions, or 'If you want, I can...' — give the complete answer in one response.\n" +
  "- Do NOT append a markdown link list or ## Sources block at the end; keep sources inline only.\n" +
  "- Do NOT use a fixed 4-column template unless the question requires it.\n" +
  "- Prioritize the same facts, series names, and compliance wording that appear on advancedenergy.com product pages.\n" +
  "- Write one cohesive answer; avoid repeating the same series in multiple formats.\n" +
  "- Proofread spelling, grammar, and symbols. Use readable plain-text equations and never emit raw LaTeX. Use only source-supported facts; clearly state when evidence is missing or conflicting.";

const promptBundle = () => null;

export function resolveAeSystemPrompt(version = process.env.AE_SYSTEM_PROMPT_VERSION) {
  const b = promptBundle();
  if (b) return b.base;
  const selected = String(version || "v1").trim().toLowerCase();
  if (selected === "v2" || selected === "parity") {
    return AE_SYSTEM_PROMPT_V2;
  }
  return AE_SYSTEM_PROMPT;
}

/** Accuracy rules for PSU / product spec answers (Standard & Pro Groq synthesis). */
const AE_ENGINEERING_SPEC_ACCURACY_RULES =
  "\n\nENGINEERING SPEC ACCURACY (mandatory for specification questions):\n" +
  "- Use exact values from the numbered search snippets / datasheet text — never write \"Not specified in the snippets\".\n" +
  "- A value that is missing from the provided search results is LEFT OUT — no table row / cell for it, never \"—\", \"N/A\", \"Not verified\" or a guess. Only when the user explicitly asked for that value, write once: \"Not specified in available Advanced Energy documentation.\"\n" +
  "- Do NOT add output voltages, SKUs, or ratings from a different AE series (e.g. do not add 15 V to LPP300 unless an LPP300‑15 SKU appears in the snippets).\n" +
  "- \"Minimum output current\" on catalog pages often means the lowest **maximum** current across models — NOT minimum load. State **minimum load: none required** when the datasheet says so.\n" +
  "- Always separate **module/PSU dimensions** from **system/enclosure** sizes; never mix another product family's enclosure with the module under discussion.\n" +
  "- Include **convection vs forced-air / airflow derating** when power ratings depend on cooling (e.g. 300 W with airflow vs 170 W convection).\n" +
  "- For spec summaries cover when available: input range & frequency, power factor, efficiency, line/load regulation, trim range, protections (OVP/OCP/SCP), operating/storage temperature, humidity, EMI class, medical safety (60601-1, Type BF/MOPP as cited), leakage if medical.\n" +
  "- Do not use generic /applications/ marketing pages (infusion pumps, vital signs, etc.) as evidence for product electrical specs.\n" +
  "- For follow-up questions without a model name (e.g. \"output power?\"), use conversation history to identify the active series and answer in that context.\n";

/** Required markdown outline for grounded spec answers. */
const AE_GROUNDED_SPEC_STRUCTURE_RULES =
  "\n\nGROUNDED ANSWER STRUCTURE (professional Perplexity-style — use applicable sections only):\n" +
  "1. Opening paragraph (2–4 sentences, no heading) naming the exact series and purpose.\n" +
  "2. ## Key specifications — compact table (Spec | Detail) OR bullet list with **bold labels**.\n" +
  "3. ## Models and output ratings — table of catalog models, nominal Vout, max current/power, derated rows if in snippets.\n" +
  "4. ## Electrical ratings — input, output, regulation, protections, power factor, efficiency.\n" +
  "5. ## Mechanical and environmental — module dimensions, mounting, operating/storage temp, humidity, cooling, MTBF if published.\n" +
  "6. ## Safety and EMI — standards, medical type (BF/MOPP), EMI class.\n" +
  "7. ## Typical applications — short bullets (only if grounded in snippets).\n" +
  "8. ## Design considerations — selection/thermal/input-voltage notes for engineers.\n" +
  "9. ## Related questions — last section only (4–6 bullets).\n" +
  "- NEVER add ## Official sources, source bullet lists, or plain-text URLs — the server injects verified product/datasheet links.\n" +
  "- NEVER use horizontal rules (---). One blank line between sections; no blank lines inside tables.\n" +
  "- Table cells: plain text only (no markdown links inside cells).\n";

/** Extra rules when synthesizing from Perplexity Search API snippets (not Sonar). */
const GROUNDED_SEARCH_SYNTHESIS_RULES =
  "\n\nGROUNDED SEARCH SYNTHESIS (Search API results — you are NOT Sonar):\n" +
  "- The user message lists numbered results [1], [2], … each with URL and snippet. Use ONLY those facts.\n" +
  AE_ENGINEERING_SPEC_ACCURACY_RULES +
  AE_GROUNDED_SPEC_STRUCTURE_RULES +
  "- NEVER use 【】, †, footnote indices, or empty source lines.\n" +
  "- Stay on the user's product/series; do not cite unrelated series unless the user asked to compare.\n" +
  "- Do not paste raw snippet dumps; synthesize readable prose.\n";

/** AE prompt + related questions + grounded search rules (Standard & Pro Groq synthesis). */
export function resolveAeSystemPromptForGroundedGroq(version = process.env.AE_SYSTEM_PROMPT_VERSION) {
  const b = promptBundle();
  if (b) {
    return (
      b.base +
      b.related +
      "\n\nGROUNDED SEARCH SYNTHESIS (numbered results — you are NOT Sonar):\n" +
      "- The user message lists numbered results [1], [2], … each with URL and snippet. Use ONLY those facts.\n" +
      b.accuracy +
      b.structure +
      "- NEVER use 【】, †, footnote indices, or empty source lines.\n" +
      `- Stay on the user's ${b.unit}; do not cite unrelated ones unless the user asked to compare.\n` +
      "- Do not paste raw snippet dumps; synthesize readable prose.\n"
    );
  }
  return resolveAeSystemPromptForGroq(version) + GROUNDED_SEARCH_SYNTHESIS_RULES;
}

/** Max tier — Perplexity Agent API (deep research). Always use v1-style long-form structure. */
const AE_AGENT_DEEP_RESEARCH_RULES =
  "\n\nDEEP SEARCH (Max tier — Agent API research loop):\n" +
  "- This is deep research, not a chat blurb. Write a long, information-dense report grounded in advancedenergy.com product pages and PDF datasheets.\n" +
  "- Typical product/spec questions should span roughly 900–1800 words when the sources support it — never stop after one short paragraph and a single table.\n" +
  "- Required sections when they apply to the question (omit only what is irrelevant):\n" +
  "  • Opening 2–4 sentences answering the question directly\n" +
  "  • ## Key specifications (markdown table: Spec | Detail)\n" +
  "  • ## Models / ordering / output ratings (table of SKUs, voltages, currents, power)\n" +
  "  • ## Features and integration (PMBus, fans, signals, parallel operation, options)\n" +
  "  • ## Safety, compliance, and isolation (IEC/UL, MOPP/MOOP, medical/industrial scope)\n" +
  "  • ## Thermal, derating, and mechanical (dimensions, weight, cooling notes)\n" +
  "  • ## Design and selection notes (how to choose, configuration caveats)\n" +
  "- Add ## Comparison or ## Applications only when the user asks or when sources clearly support a useful comparison to another AE series.\n" +
  "- Pull numbers (power, voltage, efficiency, temperature, isolation) from datasheets; do not invent values.\n" +
  "- Use markdown links in prose and under ## Official sources (product page + datasheet PDFs + certs when used).\n" +
  "- End with ## Official sources then ## Related questions (4–6 AE follow-ups).\n";

function resolveAeSystemPromptForAgent(version = process.env.AE_SYSTEM_PROMPT_VERSION) {
  const b = promptBundle();
  if (b) return b.base + b.related + b.agent;
  const selected = String(version || "v1").trim().toLowerCase();
  const baseVersion = selected === "v2" || selected === "parity" ? "v1" : version;
  const base = resolveAeSystemPrompt(baseVersion);
  const withRelated = base.replace(
    "- Do NOT put follow-up questions or 'next best questions' in the answer body. Related questions are returned separately.\n" +
      "- Any suggested related questions MUST strictly relate to Advanced Energy products, datasheets, certifications, or alternatives.",
    "RELATED QUESTIONS (required final section):\n" +
      "- After ## Official sources, add ## Related questions as the very last section.\n" +
      "- List exactly 4-6 markdown bullets (`- `), each a short, specific Advanced Energy follow-up for THIS answer."
  );
  return withRelated + AE_AGENT_DEEP_RESEARCH_RULES;
}

/** Same AE v1 prompt as Perplexity, with embedded ## Related questions for Groq (Standard). */
function resolveAeSystemPromptForGroq(version = process.env.AE_SYSTEM_PROMPT_VERSION) {
  const b = promptBundle();
  if (b) return b.base + b.related;
  const base = resolveAeSystemPrompt(version);
  if (base === AE_SYSTEM_PROMPT_V2) {
    return (
      base +
      "\n\nRELATED QUESTIONS (required):\n" +
      "- End with ## Related questions (last section): 4-6 `- ` bullets, each a short AE product/datasheet follow-up for this topic."
    );
  }
  return base.replace(
    "- Do NOT put follow-up questions or 'next best questions' in the answer body. Related questions are returned separately.\n" +
      "- Any suggested related questions MUST strictly relate to Advanced Energy products, datasheets, certifications, or alternatives.",
    "RELATED QUESTIONS (Perplexity-style — required final section):\n" +
      "- After ## Official sources, add ## Related questions as the very last section.\n" +
      "- List exactly 4-6 markdown bullets (`- `), each a short, specific follow-up about Advanced Energy products, datasheets, compliance, or alternatives for THIS answer.\n" +
      "- Do not ask math or off-topic questions. Do not put follow-ups anywhere except under ## Related questions."
  );
}

/** @deprecated use resolveAeSystemPrompt() */
const ACTIVE_AE_SYSTEM_PROMPT = resolveAeSystemPrompt();

function isAeUrl(urlStr) {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === "advancedenergy.com" || host.endsWith(".advancedenergy.com");
  } catch {
    return false;
  }
}

/** Homepage / search / locale roots are not valid spec sources. */
export function isWeakAeUrl(urlStr) {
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

export function filterOfficialCitations(citations = []) {
  const out = [];
  const seen = new Set();
  for (const item of citations) {
    const url = typeof item === "string" ? item : item?.url;
    if (typeof url !== "string" || !isAeUrl(url) || isWeakAeUrl(url)) continue;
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

function parsePositiveInt(raw, fallback) {
  const n = parseInt(String(raw ?? "").trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Convert chat messages into a single Agent API input with prior turns as context. */
function buildAgentInputFromMessages(messages = []) {
  const nonSystem = messages.filter((m) => m && m.role !== "system");
  if (!nonSystem.length) return "";

  const lastUserIdx = [...nonSystem].reverse().findIndex((m) => m.role === "user");
  if (lastUserIdx === -1) return "";
  const lastUserMessage = nonSystem[nonSystem.length - 1 - lastUserIdx];
  const history = nonSystem.slice(0, nonSystem.length - 1 - lastUserIdx);
  const latestQuestion = String(lastUserMessage.content || "").trim();

  if (!history.length) {
    return latestQuestion;
  }

  const historyLines = history.map((m) => {
    const speaker = m.role === "assistant" ? "Assistant" : "User";
    return `${speaker}: ${String(m.content || "").trim()}`;
  });

  return [
    "Conversation history:",
    ...historyLines,
    "",
    `Latest question: ${latestQuestion}`,
    "",
    "Answer the latest question with a full Deep Search report (long form, multiple spec sections, datasheet detail).",
  ].join("\n");
}

export function buildAePerplexityPayload(requestPayload = {}) {
  const incoming = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  const nonSystem = incoming.filter((m) => m && m.role !== "system");
  const toolMode = requestPayload.tool_mode;
  const toolPrompt = toolMode === "market_pricing"
    ? "You are an Advanced Energy component cross-reference expert. The user gives a part number. Verify the source part and list only Advanced Energy/Artesyn cross references, grounded in official advancedenergy.com product pages and datasheets. Present a compact comparison table with: AE candidate, match type, key verified specifications, and fit/validation note. Do not state distributor prices or stock figures: those are displayed separately in a live supplier widget and may change. If pricing is not published by Advanced Energy, write ‘Quote required from Advanced Energy’. End with a short note that electrical, mechanical, pinout, thermal and compliance fit must be validated before ordering.\n\n"
    : toolMode === "cross_reference"
    ? "You are an electronic component cross-reference expert. The user will provide a part number. You must only return exact drop-in replacements, functionally equivalent parts, and similar-functionality parts from the Advanced Energy catalog. Format the output clearly with part numbers, match type, and brief specs. Do not include conversational filler.\n\n" +
      "REQUIRED VALIDATION WORKFLOW:\n" +
      "1. Identify the source part from its exact manufacturer part number and verify its input type (AC-DC or DC-DC), input range, output count/topology, output voltage/current/power, isolation, package, and relevant suffixes using the original manufacturer's product page or datasheet. Do not infer these from a similar model number or a search snippet alone. If primary-source details cannot be verified, say so and do not propose an electrical match.\n" +
      "2. Search Advanced Energy's official catalog and datasheets for candidates. Recommend only Advanced Energy/Artesyn catalog parts, and ground candidate specifications in official advancedenergy.com pages or datasheets. Never map an AC-DC source to a DC-DC family (or vice versa), or single output to dual/± output, unless the verified requirements genuinely match.\n" +
      "3. Label each result as Exact drop-in replacement, Functionally equivalent candidate, or Similar-functionality candidate. Use Exact drop-in only when documented electrical, mechanical/footprint, pinout, thermal, isolation, and compliance requirements all match. Otherwise explicitly say not verified as drop-in. If no suitable sourced AE part is found, say no verified AE equivalent was identified; do not force a catalog match.\n" +
      "Present a compact table with AE part/family, match type, verified specifications, and key mismatch/unknown. Briefly state the source-part facts used. Cite original-manufacturer references for source-part facts and official AE product pages/datasheets for candidate facts. Proofread spelling and symbols; do not output raw LaTeX or malformed words."
    : toolMode === "product_recommendation"
      ? "You are a technical product recommender. Based on the user's technical requirements and specifications, suggest the most suitable products. Include key specs and reasons for the recommendation. Keep it highly technical and concise. Recommend only Advanced Energy catalog products documented on advancedenergy.com. Do not invent specifications; cite official product pages or datasheets and identify any requirements that cannot be verified. Proofread spelling and symbols, and use readable plain-text equations rather than raw LaTeX."
      : resolveAeSystemPrompt();
  const payload = {
    model: requestPayload.model || "sonar",
    messages: [{ role: "system", content: toolPrompt }, ...nonSystem],
    // Cross-reference needs source-part manufacturer facts too. The system
    // prompt still restricts recommended candidates to official AE products.
    ...(toolMode === "cross_reference" ? {} : { search_domain_filter: [...AE_DOMAINS] }),
    return_citations: requestPayload.return_citations !== false,
    return_related_questions: requestPayload.return_related_questions !== false,
    temperature: requestPayload.temperature ?? 0.2,
    stream: requestPayload.stream !== false,
    max_tokens: requestPayload.max_tokens || 4096,
    web_search_options: {
      search_context_size:
        requestPayload.web_search_options?.search_context_size || "high",
    },
  };
  return payload;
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
    ? resolveAeSystemPromptForGroq()
    : resolveAeSystemPrompt();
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

/** A cross-reference / equivalent / replacement question (typed, without the tool). */
export function isAeCrossReferenceText(text = "") {
  return /\bcross[-\s]?ref\w*|\bcross\s+(?:for|to|of)\b|\b(?:equivalent|alternative|replacement|substitute|counterpart|drop[-\s]?in)\b|\breplace\b|\bfind\s+(?:a|an|the)\s+cross\b/i.test(String(text || ""));
}

/**
 * Max tier cross reference: the user gives a part (usually another manufacturer's) and wants
 * the Advanced Energy cross parts. The Agent API researches the rest itself — it only needs to
 * know what the feature is (it used to refuse: "not an AE part / source facts not verified").
 */
const AE_AGENT_CROSS_REFERENCE_RULES =
  "\n\nCROSS REFERENCE FEATURE (this turn): the user gives a part number, usually from another manufacturer. " +
  "A non-AE part is expected here — do not refuse it. Research that part on the web, then return the Advanced Energy cross parts (equivalents) for it, " +
  "with how closely each one matches and its key differences.\n";

/** Agent API payload for deep research — domain-scoped web search via tool filters. */
export function buildAeAgentPayload(requestPayload = {}, env = process.env, { crossReference = false } = {}) {
  const incoming = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  const nonSystem = incoming.filter((m) => m && m.role !== "system");
  const systemPrompt = resolveAeSystemPromptForAgent() + (crossReference ? AE_AGENT_CROSS_REFERENCE_RULES : "");
  const withPrompt = [{ role: "system", content: systemPrompt }, ...nonSystem];
  const presetRaw = String(
    requestPayload.agent_preset || env.AE_AGENT_PRESET || "high"
  )
    .trim()
    .toLowerCase();
  const preset = presetRaw || "high";

  const maxOutput = parsePositiveInt(
    requestPayload.max_output_tokens ?? env.AE_AGENT_MAX_OUTPUT_TOKENS,
    16_384
  );
  const maxSteps = parsePositiveInt(requestPayload.max_steps ?? env.AE_AGENT_MAX_STEPS, 0);

  const payload = {
    preset,
    input: buildAgentInputFromMessages(withPrompt),
    instructions: systemPrompt,
    tools: [
      {
        type: "web_search",
        // Cross reference: the competitor's datasheet lives on its manufacturer's / distributors'
        // sites, so the search is open; the rules still restrict CANDIDATES to AE parts.
        ...(crossReference ? {} : { filters: { search_domain_filter: [...AE_DOMAINS] } }),
        search_context_size: "high",
      },
    ],
    stream: requestPayload.stream !== false,
    max_output_tokens:
      requestPayload.max_output_tokens ||
      requestPayload.max_tokens ||
      maxOutput,
  };

  if (maxSteps > 0) {
    payload.max_steps = Math.min(100, maxSteps);
  }

  return payload;
}
