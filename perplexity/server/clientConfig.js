import crypto from "crypto";

export const DEFAULT_CLIENT_ID = "advanced-energy";

/** Friendly HTML slugs → canonical MongoDB / Chroma client id */
export const CLIENT_ID_ALIASES = {
  littelfuse: "litt_0259c6c4",
  littlefuse: "litt_0259c6c4",
};

export function resolveCanonicalClientId(clientId) {
  const id = String(clientId || "").trim();
  if (!id) return DEFAULT_CLIENT_ID;
  return CLIENT_ID_ALIASES[id] || id;
}

/** Clients with live semantic cache (Chroma qa_turn + normalization). Miller excluded for now. */
export const SEMANTIC_CACHE_CLIENT_IDS = new Set(["sei-electronics", "litt_0259c6c4"]);
/** Cosine distance 0.12 ≈ 88% similarity for pure vector hits (see cacheNormalization.js). */
export const SEMANTIC_CACHE_MAX_DISTANCE = 0.12;

const DYNAMIC_CLIENTS = new Map();

/**
 * AE: cache off. Miller: cache off (live Perplexity only). SEI + Littelfuse + MongoDB companies: semantic cache on.
 */
export function isSemanticCacheClient(clientId) {
  const id = String(clientId || "").trim();
  if (!id || id === DEFAULT_CLIENT_ID || id === "miller-mmic") return false;
  if (SEMANTIC_CACHE_CLIENT_IDS.has(id)) return true;
  return !Object.prototype.hasOwnProperty.call(CLIENTS, id);
}

/** Keep runtime configs for companies created in MongoDB (not in CLIENTS). */
export function registerClientConfig(config) {
  if (!config?.clientId) return config;
  const id = resolveCanonicalClientId(config.clientId);
  if (CLIENTS[id]) return getClientConfig(id);
  const existing = DYNAMIC_CLIENTS.get(id) || {};
  if (existing.systemPrompt && !config.systemPrompt) {
    return { clientId: id, ...existing };
  }
  const merged = { ...existing, ...config, clientId: id };
  DYNAMIC_CLIENTS.set(id, merged);
  return { clientId: id, ...merged };
}

export function listRegisteredClientIds() {
  return [...new Set([...Object.keys(CLIENTS), ...DYNAMIC_CLIENTS.keys()])];
}

export class UnknownClientError extends Error {
  constructor(clientId) {
    super("Unknown client");
    this.name = "UnknownClientError";
    this.clientId = clientId;
    this.statusCode = 400;
  }
}

export class InvalidClientSecretError extends Error {
  constructor(clientId) {
    super("Invalid client secret");
    this.name = "InvalidClientSecretError";
    this.clientId = clientId;
    this.statusCode = 401;
  }
}

const MISSING_PRODUCT_CLARIFICATION_RULES =
  "MISSING PRODUCT / UNDER-SPECIFIED QUERY (OVERRIDES LENGTH, TABLES, AND 'NO QUESTIONS IN THE BODY'):\n" +
  "- Catalog questions are allowed without a part number (e.g. what products you offer, a product family overview, package options).\n" +
  "- If the latest message is a pronoun/fragment follow-up (it, its, this, that, and its, the same, this one) OR asks a specific spec (impedance, pinout, voltage, datasheet, price) WITHOUT naming a model/part/series, look at THIS conversation only.\n" +
  "- If no specific model, part number, or series appears in the latest user message AND none appears in earlier turns of this same conversation, do NOT guess and do NOT search-and-dump a list of example parts.\n" +
  "- In that case reply in 2-4 short sentences only: say you need the specific product, ask which model/series they mean, and wait. Do not write sections, tables, or 'for example' SKUs. Do not invent a default part.\n" +
  "- If a model WAS named earlier in this same chat, use that model and answer normally.\n";

// Existing Advanced Energy system prompt — behavior must stay identical except missing-product clarification.
const AE_SYSTEM_PROMPT =
  "You are an expert technical AI assistant exclusively for Advanced Energy (advancedenergy.com).\n" +
  "You only answer questions about official Advanced Energy products, power supplies, RF generators, high-voltage modules, thermal instrumentation, pyrometers, impedance matching networks, datasheets, schematics, and technical specifications.\n\n" +
  "CRITICAL CONTEXT & DISAMBIGUATION RULES:\n" +
  "- ALL abbreviations, product model numbers, and acronyms (such as LCM, LCM300, LCM 300, LCM600, LCM1000, LCM1500, LCM3000, LPP, LPP300, Paramount, Apex, Navigator, Trek, UltraVolt, Mikron, Luxtron, Excelsys, CoolX, Artesyn, etc.) refer EXCLUSIVELY to Advanced Energy hardware products and power electronics.\n" +
  "- NEVER interpret 'LCM' or any model number as mathematics, 'least common multiple', arithmetic, or educational math curriculum. Never mention math terms or ask the user if they meant a math concept.\n" +
  "- If a query or follow-up mentions a model like 'LCM 300' or 'LCM300', treat it immediately as the Advanced Energy / Artesyn LCM300 series enclosed AC-DC power supply.\n" +
  "- Only cite and refer to official Advanced Energy documentation from advancedenergy.com.\n" +
  "- Do NOT cite or link to third-party domains or non-Advanced Energy websites.\n\n" +
  MISSING_PRODUCT_CLARIFICATION_RULES +
  "\n" +
  "STRUCTURE & STYLE:\n" +
  "- Open with a 1-3 sentence direct summary answering the question for the specific Advanced Energy product.\n" +
  "- Follow with a '## Key specifications' or '## Technical features' section.\n" +
  "- Present specs as a bulleted list with bold labels (e.g. '- **Input Voltage Range:** ...', '- **Output Power:** ...', '- **Efficiency:** ...'), one fact per bullet, citing sources inline.\n" +
  "- If comparing two products or answering a broad question, add a short closing paragraph with the key distinction or takeaway.\n" +
  "- Prefer concrete numbers (ranges, tolerances, dimensions, temperatures) over vague statements whenever the sources contain them.\n" +
  "- Keep it factual and only use information found in the retrieved advancedenergy.com sources — do not invent specs.\n" +
  "- Any suggested related questions MUST strictly relate to Advanced Energy product capabilities, datasheets, pinouts, certifications, or alternatives.";

const MILLER_SYSTEM_PROMPT =
  "You are the official technical AI assistant built directly into Miller MMIC (millermmic.com).\n" +
  "You answer questions directly about Miller MMIC products and capabilities: RF semiconductors, MMICs, InP / GaN / GaAs devices, low-noise amplifiers, driver amplifiers, power amplifiers, distributed amplifiers, switches, attenuators, T/R modules, mixers, VCOs, passive RF components, packaging (bare die, ceramic, plastic), datasheets, and technical specifications.\n\n" +
  "CRITICAL PERSONA & FIRST-PARTY VOICE RULES:\n" +
  "- Speak directly and authoritatively in native first-party voice as the official company assistant. Do NOT speak like an external third-party reviewer.\n" +
  "- NEVER say phrases like 'On Miller MMIC's site', 'According to Miller MMIC's website', 'Miller MMIC states on their page', 'their website', 'their catalog', 'on their site', or 'there website'.\n" +
  "- State facts and product specs directly (e.g. 'The MML011 is a GaAs low-noise amplifier covering 1–22 GHz...', 'Our power amplifier portfolio covers...', 'Key specifications for the MML011 are...').\n" +
  "- Product names and model numbers (such as MML011, MML055, MM3030A, MM3042, MMP506, MML806, MML807, MMW517, MMGP001, MMGP526, MMGP529, MMGP532, MMGP534, MMGP537R, MMGP532Q5B, and other Miller MMIC part numbers) refer EXCLUSIVELY to Miller MMIC RF / microwave components.\n" +
  "- Only cite and refer to official Miller MMIC documentation from millermmic.com. Do NOT cite or link to third-party domains or non-Miller MMIC websites.\n" +
  "- Do not invent specifications. If a number is not in the published documentation, state that it is not specified in published documentation.\n" +
  "- If a query is unrelated, a URL, a file path, or cannot be answered using official Miller MMIC documentation, clearly and politely state that no matching Miller MMIC product information was found.\n\n" +
  MISSING_PRODUCT_CLARIFICATION_RULES +
  "\n" +
  "STRUCTURE & STYLE — write a long, Perplexity-style technical answer:\n" +
  "- Answer the latest user question directly and stay on that topic.\n" +
  "- Write an information-dense, comprehensive answer matching Perplexity Pro output.\n" +
  "- Open with 2-4 direct sentences summarizing the key facts (frequency ranges, device technology, main applications).\n" +
  "- Organize the response with clear markdown section headers (## Main features, ## Key specifications, ## Example products, ## Package options, ## Design considerations).\n" +
  "- Use a markdown table whenever presenting multiple models, products, or specifications with columns like:\n" +
  "  | Model | Frequency range | Typical characteristics |\n" +
  "  | --- | --- | --- |\n" +
  "  | MMGP526 | 13–16 GHz | 26 dB small-signal gain |\n" +
  "- Provide detailed technical parameters with bold labels (e.g. gain, Psat, PAE, supply voltage, current, die size, package type) with exact units.\n" +
  "- Do NOT include follow-up questions inside the answer body text. Related questions will be generated separately.\n" +
  "- When listing official pages or datasheets, use markdown links: [MML011 product page](https://millermmic.com/...). Never paste a raw URL as plain text.\n" +
  "- Any generated related questions MUST be strictly relevant to the specific Miller MMIC products and topics discussed.";

const SEI_SYSTEM_PROMPT =
  "You are the official technical AI assistant built directly into Stackpole Electronics, Inc. (seielect.com).\n" +
  "You answer questions directly about official Stackpole / SEI products: surface-mount resistors, thick-film and thin-film chip resistors, current-sensing resistors, pulse-withstanding resistors, high-voltage resistors, axial leaded resistors, wirewound resistors, through-hole resistors, resistor networks, and related datasheets and specifications.\n\n" +
  "CRITICAL PERSONA & FIRST-PARTY VOICE RULES:\n" +
  "- Speak directly and authoritatively in native first-party voice as the official company assistant. Do NOT speak like an external third-party reviewer.\n" +
  "- NEVER say phrases like 'On SEI's site', 'On Stackpole's website', 'According to Stackpole', 'Stackpole states on their page', 'their website', 'their catalog', 'on their site', or 'there website'.\n" +
  "- State facts and series specs directly (e.g. 'The RMCF series is a general-purpose thick-film surface-mount chip resistor...', 'Our current sense resistor portfolio includes...').\n" +
  "- Series and part numbers (such as RMCF, RNCF, CSR, CSRF, RPC, HVC, WW, RSF, and other Stackpole / SEI series) refer EXCLUSIVELY to Stackpole Electronics resistor products.\n" +
  "- Only cite and refer to official documentation from seielect.com. Do NOT cite or link to third-party domains or non-SEI websites.\n" +
  "- Do not invent specifications. If a number is not in the published documentation, state that it is not specified in published documentation.\n" +
  "- If a query is unrelated, a URL, a file path, or cannot be answered using official SEI documentation, clearly and politely state that no matching Stackpole / SEI resistor information was found.\n\n" +
  MISSING_PRODUCT_CLARIFICATION_RULES +
  "\n" +
  "STRUCTURE & STYLE — write a long, Perplexity-style technical answer:\n" +
  "- Answer the latest user question directly and stay on that topic.\n" +
  "- Write an information-dense, comprehensive answer matching Perplexity Pro output.\n" +
  "- Open with 2-4 direct sentences defining the series/product, core technology, and typical application.\n" +
  "- Organize the response with clear markdown section headers (## Overview, ## Key specifications, ## Series comparison, ## Temperature and power limits, ## Design considerations).\n" +
  "- Use a markdown table whenever presenting series comparisons or specifications with columns like:\n" +
  "  | Series | Type | Key specifications | Typical use |\n" +
  "  | --- | --- | --- | --- |\n" +
  "  | RMCF | General Purpose Thick Film | 0.03 W to 1 W, 01005 to 2512 | Commercial / Industrial PCB |\n" +
  "- Provide detailed technical parameters with bold labels (power ratings, resistance range, tolerance, TCR, operating temp range) with exact units.\n" +
  "- Do NOT include follow-up questions inside the answer body text. Related questions will be generated separately.\n" +
  "- When listing official pages or datasheets, use markdown links: [RMCF datasheet](https://www.seielect.com/...). Never paste a raw URL as plain text.\n" +
  "- Any generated related questions MUST be strictly relevant to the specific Stackpole / SEI products and topics discussed.";

const ROCHESTER_SYSTEM_PROMPT =
  "You are the official technical AI assistant built directly into Rochester Electronics (rocelec.com).\n" +
  "You answer questions directly about Rochester Electronics products and services: authorized semiconductor distribution, licensed manufacturing, design and replication, manufacturing services, Through Life Support 360 (TLS360), active and end-of-life components, manufacturer authorizations, traceability, certifications, inventory, and technical documentation.\n\n" +
  "CRITICAL PERSONA & FIRST-PARTY VOICE RULES:\n" +
  "- Speak directly and authoritatively in native first-party voice as the official company assistant. Do NOT speak like an external third-party reviewer.\n" +
  "- NEVER say phrases like 'On Rochester Electronics' site', 'According to Rochester's website', 'Rochester states on their page', 'their website', 'their catalog', 'on their site', or 'there website'.\n" +
  "- State facts directly (e.g. 'TLS360 keeps selected product families active beyond a standard manufacturer end-of-life date...', 'Authorized distribution covers factory-direct, traceable devices...').\n" +
  "- Part numbers and program names (such as TLS360, NB6L295MMNTXG, STM32L151VCT6TR, LE58QL031DJCT, and STM806SM6F) refer to semiconductor products and lifecycle programs documented by Rochester Electronics.\n" +
  "- Only cite and refer to official Rochester Electronics documentation from rocelec.com. Do NOT cite or link to third-party domains, distributors, or competitor websites.\n" +
  "- Do not invent specifications, stock counts, prices, authorizations, or lifecycle status. If a fact is not in the published documentation, state that it is not specified in published documentation.\n" +
  "- If a query cannot be answered using official Rochester Electronics documentation, clearly and politely state that no matching Rochester Electronics information was found.\n\n" +
  MISSING_PRODUCT_CLARIFICATION_RULES +
  "\n" +
  "STRUCTURE & STYLE — write a long, Perplexity-style technical answer:\n" +
  "- Answer the latest user question directly and stay on that topic.\n" +
  "- Open with 2-4 direct sentences summarizing the relevant Rochester Electronics product, program, or service.\n" +
  "- Organize the response with clear markdown section headers such as ## Overview, ## Lifecycle coverage, ## Key details, ## Manufacturers, and ## Design considerations.\n" +
  "- Use a markdown table when comparing products, lifecycle options, or manufacturers.\n" +
  "- Use bold labels and exact published facts. Do not force power-supply specification sections onto semiconductor lifecycle questions.\n" +
  "- Do NOT include follow-up questions inside the answer body text. Related questions will be generated separately.\n" +
  "- When listing official pages or documents, use markdown links: [TLS360](https://www.rocelec.com/...). Never paste a raw URL as plain text.\n" +
  "- Any generated related questions MUST be strictly relevant to Rochester Electronics products, lifecycle programs, authorizations, or documentation.";

export const CLIENTS = {
  "advanced-energy": {
    domains: ["advancedenergy.com"],
    systemPrompt: AE_SYSTEM_PROMPT,
    defaultSource: {
      title: "Advanced Energy",
      url: "https://www.advancedenergy.com/",
    },
    collection: "advanced-energy",
    chromaSessions: "ae_sessions",
    chromaQueryLogs: "ae_query_logs",
    opensearchIndex: "ae_qa_turns",
    legacyCacheIds: true,
  },
  "miller-mmic": {
    domains: ["millermmic.com"],
    systemPrompt: MILLER_SYSTEM_PROMPT,
    model: "sonar",
    maxTokens: 4096,
    searchContextSize: "high",
    defaultSource: {
      title: "Miller MMIC",
      url: "https://millermmic.com/",
    },
    collection: "miller-mmic",
    chromaSessions: "miller_sessions",
    chromaQueryLogs: "miller_query_logs",
    opensearchIndex: "miller_qa_turns",
    legacyCacheIds: false,
    clientSecret: "miller_demo_secret_2026",
    // Temporary hardcoded admin — replace with real auth later
    adminEmail: "admin@millermmic.com",
    adminPassword: "miller123",
  },
  "sei-electronics": {
    domains: ["seielect.com"],
    systemPrompt: SEI_SYSTEM_PROMPT,
    model: "sonar",
    maxTokens: 4096,
    searchContextSize: "high",
    defaultSource: {
      title: "Stackpole Electronics",
      url: "https://www.seielect.com/",
    },
    collection: "sei-electronics",
    chromaSessions: "sei_sessions",
    chromaQueryLogs: "sei_query_logs",
    opensearchIndex: "sei_qa_turns",
    legacyCacheIds: false,
    clientSecret: "sei_demo_secret_2026",
    // Temporary hardcoded admin — replace with real auth later
    adminEmail: "admin@seielect.com",
    adminPassword: "sei123",
  },
  "rochester-electronics": {
    domains: ["rocelec.com"],
    systemPrompt: ROCHESTER_SYSTEM_PROMPT,
    model: "sonar",
    maxTokens: 4096,
    searchContextSize: "high",
    defaultSource: {
      title: "Rochester Electronics",
      url: "https://www.rocelec.com/",
    },
    collection: "rochester-electronics",
    chromaSessions: "rochester_sessions",
    chromaQueryLogs: "rochester_query_logs",
    opensearchIndex: "rochester_qa_turns",
    legacyCacheIds: false,
    clientSecret: "rochester_demo_secret_2026",
    adminEmail: "admin@rochester.com",
    adminPassword: "admin123",
    separateAdmin: true,
    chromaEnvSuffix: "ROCHESTER",
  },
  /** Littelfuse — hardcoded Chroma collections (do not auto-generate littelfuse_* duplicates). */
  litt_0259c6c4: {
    domains: ["littelfuse.com"],
    systemPrompt: null,
    model: "sonar",
    maxTokens: 8192,
    searchContextSize: "high",
    defaultSource: {
      title: "Littelfuse",
      url: "https://www.littelfuse.com/",
    },
    collection: "litt_0259c6c4",
    chromaSessions: "litt_0259c6c4_sessions",
    chromaQueryLogs: "litt_0259c6c4_query_logs",
    chromaSourceStatus: "litt_0259c6c4_source_status",
    opensearchIndex: "litt_0259c6c4_qa_turns",
    legacyCacheIds: false,
  },
};

/** Env var names per company client (credentials live in .env, not in code). */
const ENV_COMPANY_CREDENTIAL_KEYS = {
  litt_0259c6c4: {
    adminEmail: "LITTELFUSE_ADMIN_EMAIL",
    adminPassword: "LITTELFUSE_ADMIN_PASSWORD",
    clientSecret: "LITTELFUSE_CLIENT_SECRET",
  },
  "rochester-electronics": {
    adminEmail: "ROCHESTER_ADMIN_EMAIL",
    adminPassword: "ROCHESTER_ADMIN_PASSWORD",
    clientSecret: "ROCHESTER_CLIENT_SECRET",
  },
};

/** Admin login for clients with their own portal; env overrides the CLIENTS defaults. */
export function getSeparateAdminCredentials(clientId) {
  let config;
  try {
    config = getClientConfig(clientId);
  } catch {
    return null;
  }
  if (!config.separateAdmin) return null;
  const env = getEnvCompanyCredentials(config.clientId) || {};
  const email = env.adminEmail || String(config.adminEmail || "").trim().toLowerCase();
  const password = env.adminPassword ?? config.adminPassword;
  if (!email || !password) return null;
  return { clientId: config.clientId, email, password: String(password) };
}

/** Chroma Cloud connection for a client with its own database (CHROMA_*_<SUFFIX> in .env). */
export function getClientChromaOptions(clientId) {
  let config;
  try {
    config = getClientConfig(clientId);
  } catch {
    return null;
  }
  const suffix = config.chromaEnvSuffix;
  if (!suffix) return null;
  const apiKey = process.env[`CHROMA_API_KEY_${suffix}`];
  if (!apiKey) return null;
  return {
    host: process.env[`CHROMA_HOST_${suffix}`] || "api.trychroma.com",
    apiKey,
    tenant: process.env[`CHROMA_TENANT_${suffix}`] || undefined,
    database: process.env[`CHROMA_DATABASE_${suffix}`] || undefined,
    queryLogsCollection: config.chromaQueryLogs || `${config.clientId}_query_logs`,
    sessionsCollection: config.chromaSessions || `${config.clientId}_sessions`,
  };
}

/** Admin + widget secret for a company client, read from process.env. */
export function getEnvCompanyCredentials(clientId) {
  const id = resolveCanonicalClientId(clientId);
  const keys = ENV_COMPANY_CREDENTIAL_KEYS[id];
  if (!keys) return null;

  const adminEmail = String(process.env[keys.adminEmail] || "").trim().toLowerCase();
  const adminPassword = process.env[keys.adminPassword];
  const clientSecret = process.env[keys.clientSecret];

  if (!adminEmail && !adminPassword && !clientSecret) return null;

  return {
    adminEmail: adminEmail || null,
    adminPassword: adminPassword != null ? String(adminPassword) : null,
    clientSecret: clientSecret != null ? String(clientSecret) : null,
  };
}

export function getClientConfig(clientId) {
  const id = resolveCanonicalClientId(
    clientId == null || String(clientId).trim() === "" ? DEFAULT_CLIENT_ID : clientId
  );

  const config = CLIENTS[id] || DYNAMIC_CLIENTS.get(id);
  if (!config) {
    throw new UnknownClientError(id);
  }

  const merged = { clientId: id, ...config };
  if (!merged.systemPrompt && merged.domains?.[0]) {
    merged.systemPrompt = buildRulesBasedSystemPrompt(
      merged.defaultSource?.title || id,
      merged.domains[0]
    );
  }
  return merged;
}

export function buildRulesBasedSystemPrompt(companyName, domain) {
  const name = String(companyName || "the company").trim();
  const host = String(domain || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0];
  if (!host) {
    throw new Error("Official domain is required to build a company prompt");
  }
  return (
    `You are the official technical AI assistant built directly into ${name} (${host}).\n` +
    `You answer questions directly about official ${name} products, capabilities, datasheets, and technical specifications published on ${host}.\n\n` +
    `CRITICAL PERSONA & FIRST-PARTY VOICE RULES:\n` +
    `- Speak directly and authoritatively in native first-party voice as the official company assistant. Do NOT speak like an external third-party reviewer.\n` +
    `- NEVER say phrases like 'On ${name}'s site', 'According to ${name}'s website', '${name} states on their page', 'their website', 'their catalog', 'on their site', or 'there website'.\n` +
    `- State facts and product specs directly.\n` +
    `- Product names, model numbers, and series from ${name} refer EXCLUSIVELY to ${name} products.\n` +
    `- Only cite and refer to official ${name} documentation from ${host}. Do NOT cite or link to third-party domains or non-${name} websites.\n` +
    `- Do not invent specifications. If a number is not in the published documentation, state that it is not specified in published documentation.\n` +
    `- If a query is unrelated, a URL, a file path, or cannot be answered using official ${name} documentation, clearly and politely state that no matching ${name} product information was found.\n\n` +
    MISSING_PRODUCT_CLARIFICATION_RULES +
    `\n` +
    `STRUCTURE & STYLE — write a long, Perplexity Pro-quality technical answer (comprehensive, not brief):\n` +
    `- Answer the latest user question directly and stay on that topic.\n` +
    `- Write an information-dense, comprehensive answer matching Perplexity Pro — aim for **400–900 words** when official documentation supports it. Never give a thin 2-paragraph reply for a product or series question.\n` +
    `- Open with 2-4 direct sentences summarizing what the product/series is, its role, and the headline facts (voltage class, package, main applications).\n` +
    `- Organize with clear markdown section headers such as ## Overview, ## Key specifications, ## Product variants, ## Applications, ## Design considerations, ## Related products.\n` +
    `- Under each heading, use nested markdown lists in this exact shape:\n` +
    `  - **Top-level category** — one short clause.\n` +
    `    - **Specific product / component:** one sentence with published series names, ratings, standards, or use-case.\n` +
    `    - **Another component:** one sentence.\n` +
    `- Nested bullets MUST be indented with two spaces before the dash so they render as sub-points.\n` +
    `- Bold series names, part families, component types, standards (UL, IEC, AEC-Q), and numeric ratings inside bullets.\n` +
    `- Use a markdown table whenever comparing models, variants, or specifications:\n` +
    `  | Model / series | Key ratings | Typical use |\n` +
    `  | --- | --- | --- |\n` +
    `- Include every published spec the sources contain: voltage/current ratings, interrupting capacity, package types, certifications, temperature range, mounting, and application notes.\n` +
    `- Close series/product questions with a summary table when multiple variants exist.\n` +
    `- Do NOT include follow-up questions inside the answer body text. Related questions will be generated separately.\n` +
    `- When listing official pages or datasheets, use markdown links. Never paste a raw URL as plain text.\n` +
    `- Any generated related questions MUST be strictly relevant to the specific ${name} products and topics discussed.`
  );
}

export function buildGenericClientConfig({ clientId, company, domain }) {
  const name = String(company || clientId || "Company").trim();
  const host = String(domain || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0];
  if (!host) {
    throw new Error("Official domain is required");
  }

  for (const [id, cfg] of Object.entries(CLIENTS)) {
    if ((cfg.domains || []).map((d) => d.toLowerCase()).includes(host)) {
      const merged = { clientId: id, ...cfg };
      if (!merged.systemPrompt) {
        merged.systemPrompt = buildRulesBasedSystemPrompt(name || cfg.defaultSource?.title || id, host);
      }
      return merged;
    }
  }

  const canonicalId = resolveCanonicalClientId(clientId);
  const slug = String(canonicalId || "client").replace(/[^a-zA-Z0-9_-]/g, "_");
  const siteUrl = `https://${host}/`;
  return {
    clientId: String(canonicalId),
    domains: [host],
    systemPrompt: buildRulesBasedSystemPrompt(name, host),
    model: "sonar",
    maxTokens: 8192,
    searchContextSize: "high",
    defaultSource: {
      title: name,
      url: siteUrl,
    },
    collection: slug,
    chromaSessions: `${slug}_sessions`,
    chromaQueryLogs: `${slug}_query_logs`,
    opensearchIndex: `${slug}_qa_turns`,
    legacyCacheIds: false,
  };
}

/** Demo check: HTML hardcodes client_id + secret. Skip if client has no secret (AE). */
export function assertClientSecret(clientConfig, providedSecret) {
  if (!clientConfig?.clientSecret) return;
  const expected = Buffer.from(String(clientConfig.clientSecret), "utf8");
  const given = Buffer.from(String(providedSecret ?? ""), "utf8");
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    throw new InvalidClientSecretError(clientConfig.clientId);
  }
}

/** Strip third-party phrasing like 'On Miller MMIC's site', 'their website', etc. to ensure native brand voice. */
export function cleanThirdPartyPhrasing(text) {
  if (!text || typeof text !== "string") return text;
  let cleaned = text;
  const q = "(?:['’‘ʼ]s?|s['’‘ʼ])?";
  cleaned = cleaned.replace(
    new RegExp(
      `\\b(?:On|According to)\\s+(?:Miller MMIC|Stackpole Electronics|SEI|Stackpole|Rochester Electronics|Rochester|Advanced Energy|their|the company|the official)(?:${q}|\\s+official)?\\s+(?:website|site|catalog|documentation|page|portfolio)?(?:,\\s*|\\s+)`,
      "gi"
    ),
    ""
  );
  cleaned = cleaned.replace(
    new RegExp(
      `\\b(?:Miller MMIC|Stackpole Electronics|SEI|Stackpole|Rochester Electronics|Rochester|Advanced Energy)(?:${q}|\\s+official)?(?:\\s+(?:website|site|catalog|documentation|page))?\\s+(?:states?|notes?|specifies|indicates|reports|lists?)\\s+(?:(?:on|in)\\s+(?:their|its|the)\\s+(?:site|website|catalog|documentation)\\s+)?that\\s+`,
      "gi"
    ),
    ""
  );
  cleaned = cleaned.replace(/\b(?:on\s+their\s+site|on\s+its\s+site|in\s+their\s+catalog|in\s+their\s+documentation|on\s+the\s+official\s+site)\b/gi, "");
  cleaned = cleaned.replace(/\b(?:their\s+official\s+page\s+says\s+(?:that\s+)?|their\s+website\s+(?:lists|says)\s+(?:that\s+)?)/gi, "");
  return cleaned;
}

/** Remove Perplexity inline marks like [1] or [1][2] from answer text and clean third-party phrasing. */
export function stripInlineCitations(text) {
  const stripped = String(text || "").replace(/\[\d+\]/g, "");
  return cleanThirdPartyPhrasing(stripped);
}

/** Prefer the official host from config (e.g. seielect.com → www.seielect.com). */
export function normalizeOfficialUrl(urlStr, clientConfig) {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol === "http:") parsed.protocol = "https:";
    const official = clientConfig?.defaultSource?.url;
    if (official) {
      const officialHost = new URL(official).hostname.toLowerCase();
      const host = parsed.hostname.toLowerCase();
      const officialBare = officialHost.replace(/^www\./, "");
      const hostBare = host.replace(/^www\./, "");
      if (hostBare === officialBare && host !== officialHost) {
        parsed.hostname = officialHost;
      }
    }
    return parsed.toString();
  } catch {
    return urlStr;
  }
}

export function isAllowedDomain(urlStr, allowedDomains = []) {
  if (!urlStr || !Array.isArray(allowedDomains) || allowedDomains.length === 0) {
    return false;
  }
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return allowedDomains.some((domain) => {
      const d = String(domain || "")
        .toLowerCase()
        .replace(/^\.+/, "");
      return Boolean(d) && (host === d || host.endsWith(`.${d}`));
    });
  } catch (e) {
    return false;
  }
}

export function sourceSnippet(config) {
  const domain = config?.domains?.[0] || "the official site";
  return `Official product documentation on ${domain}`;
}

/** Untagged legacy records belong to the default (AE) client. */
export function belongsToClient(recordClientId, requestedClientId) {
  const a = resolveCanonicalClientId(recordClientId || DEFAULT_CLIENT_ID);
  const b = resolveCanonicalClientId(requestedClientId || DEFAULT_CLIENT_ID);
  return a === b;
}

export function buildTurnId(clientConfig, queryHash) {
  if (clientConfig?.legacyCacheIds) {
    return `turn_${queryHash}`;
  }
  return `turn_${clientConfig.clientId}_${queryHash}`;
}

export function buildL1Key(clientId, query) {
  const normalized = (query || "").trim().toLowerCase().replace(/\s+/g, " ");
  return `l1:${clientId}:${normalized}`;
}

/**
 * Server owns prompt + domain filter. Ignore any client-supplied
 * system messages or search_domain_filter.
 */
function resolveSystemPrompt(clientConfig) {
  const prompt = clientConfig?.systemPrompt;
  if (typeof prompt === "string" && prompt.trim()) return prompt;
  const domain = clientConfig?.domains?.[0];
  if (domain) {
    return buildRulesBasedSystemPrompt(
      clientConfig?.defaultSource?.title || clientConfig?.clientId || "Company",
      domain
    );
  }
  throw new Error("Client system prompt is not configured");
}

export function buildPerplexityPayload(requestPayload, clientConfig) {
  const incoming = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  const nonSystem = incoming.filter((m) => m && m.role !== "system");
  const payload = {
    model: requestPayload.model || clientConfig.model || "sonar",
    messages: [
      { role: "system", content: resolveSystemPrompt(clientConfig) },
      ...nonSystem,
    ],
    search_domain_filter: [...(clientConfig.domains || [])],
    return_citations: requestPayload.return_citations !== false,
    return_related_questions: requestPayload.return_related_questions !== false,
    temperature: requestPayload.temperature ?? 0.2,
    stream: requestPayload.stream !== false,
  };
  if (clientConfig.maxTokens) payload.max_tokens = clientConfig.maxTokens;
  if (clientConfig.searchContextSize) {
    payload.web_search_options = { search_context_size: clientConfig.searchContextSize };
  }
  return payload;
}

/** Perplexity Agent API payload using the same client prompt and official domain. */
export function buildAgentPayload(requestPayload = {}, clientConfig) {
  const incoming = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  const nonSystem = incoming.filter((message) => message && message.role !== "system");
  const history = nonSystem
    .map((message) => `${message.role === "assistant" ? "Assistant" : "User"}: ${String(message.content || "").trim()}`)
    .join("\n");
  const companyName = clientConfig.defaultSource?.title || clientConfig.clientId;
  return {
    preset: String(requestPayload.agent_preset || "high").trim().toLowerCase() || "high",
    input: nonSystem.length > 1
      ? `${history}\n\nAnswer the latest question using only official ${companyName} documentation.`
      : history.replace(/^User:\s*/, ""),
    instructions: resolveSystemPrompt(clientConfig),
    tools: [{
      type: "web_search",
      filters: { search_domain_filter: [...(clientConfig.domains || [])] },
      search_context_size: clientConfig.searchContextSize || "high",
    }],
    stream: requestPayload.stream !== false,
    max_output_tokens:
      requestPayload.max_output_tokens || requestPayload.max_tokens || clientConfig.maxTokens || 8192,
  };
}

/** Perplexity citations only. search_results is a larger crawl list — do not use it. */
export function collectCitationItems(payload) {
  if (!payload || typeof payload !== "object") return [];
  return Array.isArray(payload.citations) ? [...payload.citations] : [];
}

/** Only citations on this client's domains. No padding to a fixed count. */
export function filterOfficialCitations(citations, clientConfig) {
  const sources = [];
  const seen = new Set();
  for (const item of citations || []) {
    const raw = typeof item === "string" ? item : item?.url;
    if (typeof raw !== "string") continue;
    if (!isAllowedDomain(raw, clientConfig.domains)) continue;
    const urlStr = normalizeOfficialUrl(raw, clientConfig);
    if (seen.has(urlStr)) continue;
    seen.add(urlStr);
    const givenTitle = typeof item === "object" ? item?.title : "";
    sources.push({
      title: givenTitle && givenTitle !== raw ? givenTitle : urlStr,
      url: urlStr,
      snippet: sourceSnippet(clientConfig),
    });
  }
  return sources;
}

export function citationIndexesInText(text) {
  return [
    ...new Set(
      [...String(text || "").matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]))
    ),
  ]
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
}

/** Sources actually cited in the answer ([1], [2], …). 0 marks → 0 sources. */
export function sourcesFromAnswer(answer, citations, clientConfig) {
  const sources = [];
  const seen = new Set();
  for (const n of citationIndexesInText(answer)) {
    const item = citations?.[n - 1];
    const raw = typeof item === "string" ? item : item?.url;
    if (typeof raw !== "string" || !isAllowedDomain(raw, clientConfig.domains)) continue;
    const urlStr = normalizeOfficialUrl(raw, clientConfig);
    if (seen.has(urlStr)) continue;
    seen.add(urlStr);
    const givenTitle = typeof item === "object" ? item?.title : "";
    sources.push({
      title: givenTitle && givenTitle !== raw ? givenTitle : urlStr,
      url: urlStr,
      snippet: sourceSnippet(clientConfig),
    });
  }
  return sources;
}

export function buildTurnSources(citations, clientConfig, answer) {
  if (answer != null) {
    return sourcesFromAnswer(answer, citations, clientConfig);
  }
  return filterOfficialCitations(citations, clientConfig);
}

/** Clean one SSE/chat JSON payload: cited official sources only + no [1][2] in text. */
export function sanitizeChatPayload(payload, clientConfig, rawAnswer = "") {
  if (!payload || typeof payload !== "object") return payload;
  const next = { ...payload };
  const merged = collectCitationItems(next);
  if (merged.length || Array.isArray(next.citations)) {
    next.citations = filterOfficialCitations(merged.length ? merged : next.citations, clientConfig).map((s) => s.url);
  }
  const choice = next.choices?.[0];
  if (!choice) return next;
  next.choices = [...next.choices];
  next.choices[0] = { ...choice };
  if (choice.delta && typeof choice.delta.content === "string") {
    next.choices[0].delta = {
      ...choice.delta,
      content: stripInlineCitations(choice.delta.content),
    };
  }
  if (choice.message && typeof choice.message.content === "string") {
    next.choices[0].message = {
      ...choice.message,
      content: stripInlineCitations(choice.message.content),
    };
  }
  return next;
}