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
- policy: questions about Rochester itself and its services or processes, not about a part's specifications (this includes sourcing / documentation / certificate / traceability questions even when a part is named): obsolescence / lifecycle support, long-term or multi-year supply needs (annual volumes over several years, "for another N years" — even when a quantity is given, this is a supply-program question, not a stock check), licensed manufacturing, replication, authorized sourcing vs brokers, certificates, traceability, quality, returns, warranty, website / account workflows (uploading a part or BOM list, handling shortfalls, requesting quotes or help, payment methods, order tracking, invoices), Rochester programs, services, markets, locations, careers, news and white papers. "TLS360" / "Through Life Support 360" is a Rochester lifecycle program, NOT a part number (part stays empty).
- parametric: the user wants candidate parts found, recommended, listed or compared by requirements (device type, voltage, current, temperature, package, manufacturer, stock, power) and has not fixed one specific part; also refinements of such a search ("only ST", "include other manufacturers", "compare the closest matches").
  A message that only adds or changes requirements during such a search ("Single 5 V supply, rail-to-rail, low offset", "must work at -40 °C") is parametric too, even if an earlier answer recommended a part — the search must be re-run with the new requirements.
- part_technical: a technical, specification, datasheet, pinout, package, power, compatibility or comparison question about specific identified part(s) — the user is asking ABOUT a part, not adding search requirements. A specific part's listing / classification field (ECCN, HTS code, RoHS, REACH, lead-free, MSL) is part_technical too — it is printed on that part's catalogue record — not policy.
- general_theory: a general electronics concept question not about a specific part.
- other: greetings, thanks, small talk, or anything else.`;

/**
 * Conversational Query Resolution Layer: the same call also resolves the turn
 * into a structured catalogue query (task, device type, catalogue technology
 * groups, required words, package, manufacturer, stock / quantity, replacement
 * target) so part searches run on the part-profile index instead of keyword
 * search or the web.
 */
function resolutionPrompt(groups = []) {
  if (!groups.length) return "";
  return `

Also resolve the request into a catalogue query (add these keys to the same JSON):
 "task": "find_parts" when the user wants parts listed / found / recommended by type or requirements; "replacement" when they want an alternative, replacement, substitute, equivalent, cross-reference or second source for a specific part; else "none",
 "device_type": "<the device type in catalogue words, e.g. gate driver, supervisory circuit, LDO regulator, op amp, MOSFET; empty if none>",
 "technology_groups": [<0-3 names copied EXACTLY from CATALOGUE_GROUPS below that this device type belongs to; when the device kind the user named spans several groups, list them (flash → "Serial Flash", "Parallel Flash"; non-volatile memory → "Serial EEPROMs", "Parallel Flash", "Non-Volatile SRAMs"; diode or protection device → "ESD/TVS/Surge/OVP", "Zener Diodes/ Volt Ref", "Rectifier/Schottky Diodes"; optocoupler → "Optocouplers"); pick "Serial …" / "Parallel …" only when the user said so>],
 "must_terms": [<short words a matching part's catalogue description or part number literally contains: a device family / architecture / part-number stem ("68000", "80C186", "74HC4067", "ADSP-21xx", "ARM", "Cortex-A"), an interface ("SPI", "I2C"), or a device-defining feature ("high side", "half bridge", "rail-to-rail", "N-channel", "TVS"); only what the user required. NEVER numbers with units, manufacturer names (use "manufacturer"), generic words ("device", "component", "logic device", "family", "compatible"), or application / use words ("legacy", "industrial controller", "firmware storage", "ambient", "gateway", "motor drive", "isolation", "long-term availability"). An "embedded Linux" processor is an application processor: "Cortex-A", not a Cortex-M MCU>],
 "spec_requirements": [<numeric requirements the user stated (memory size too: "at least 512 Kbit" → {"parameter": "capacity", "value": 512, "unit": "Kbit", "comparison": "at_least"}; "4 Mbit" → unit "Mbit"), checked against datasheets: {"parameter": "<datasheet parameter, e.g. high-side offset voltage, output current, supply voltage, frequency>", "value": <number>, "unit": "<V | A | mA | W | Hz | kHz | MHz | °C | ...>", "comparison": "<at_least | at_most | about>"}; e.g. "600V high-side gate drivers" → {"parameter": "high-side offset voltage", "value": 600, "unit": "V", "comparison": "at_least"}>],
 "datasheet_features": [<qualitative device features the user REQUIRED that a short catalogue description may not state, each {"feature": "<short phrase>", "variants": [<other ways a datasheet writes it>]}: terminal / pin count ("2-terminal" → variants ["two-terminal", "2-lead"]), output type ("open-drain", "push-pull", "current output"), construction or qualification ("hermetic", "AEC-Q100", "radiation hardened"), functional features ("shutdown pin", "power-good", "watchdog", "thermal shutdown"); a feature may also be in must_terms; never numbers with units (spec_requirements), manufacturer names, stock words or application words>],
 "package": "<package the user required, e.g. 8-SOIC, else empty>",
 "manufacturer": "<manufacturer the user required, else empty>",
 "in_stock_required": <true when the user asks for parts in stock / available stock / available now>,
 "quantity": <the order quantity as a number, or null>,
 "replacement_for": "<the part to replace when task is replacement, resolved from the conversation, else empty>",
 "exclude_shown_parts": <true when the user wants other / more / different options than the parts already listed in the conversation>,
 "different_manufacturer": <true when the user wants parts from a different manufacturer than the ones already listed>

A follow-up such as "any other part?", "from a different manufacturer?", "cheaper ones?", "only 8-SOIC" right after a part list keeps the same task and target (same replacement_for / device type) with the new constraint.
In a follow-up of the same search ("It needs to operate at −40 °C", "Which options have the lowest dropout?", "Now include other manufacturers"), the resolution must carry EVERY requirement from the user's earlier messages in that search — device type, all spec_requirements (e.g. output voltage 3.3 V, output current ≥ 500 mA, input 5 V), package, manufacturer, in_stock_required — plus the new one. Drop or change a requirement only when the user explicitly removes or changes it ("include other manufacturers" removes only the manufacturer).
For a fixed-output regulator name the output voltage parameter "output voltage" (comparison "about") and the input "input voltage"; an operating-temperature minimum such as −40 °C is {"parameter": "operating temperature", "value": -40, "unit": "°C", "comparison": "at_most"}.

CATALOGUE_GROUPS: ${groups.join(" | ")}`;
}

let groupsCache = null;
async function catalogueGroups() {
  if (groupsCache) return groupsCache;
  try {
    // From the small meta file (rochester_part_meta.json.gz) — works in Mongo / live / file mode.
    const { technologyGroupNames } = await import("../rag/rochesterPartSource.js");
    groupsCache = technologyGroupNames({ min: 5 }).slice(0, 220);
  } catch {
    groupsCache = [];
  }
  return groupsCache;
}

const NUMERIC_TERM_RE = /^\s*[<>≥≤]?\s*\d+(?:\.\d+)?\s*(?:k|m|µ|u)?(?:v|a|w|hz|ohm|Ω|°c|c|f|h)\b/i;
const UNIT_RE = /^(?:(k|m|µ|u)?(v|a|w|hz|ohm|Ω|°c|f|h)|(?:k|m|g)?(?:bits?|b|bytes?)|(?:kilo|mega|giga)(?:bits?|bytes?))$/i;

/** [{ parameter, value, unit, comparison }] from the resolver, plus numeric must_terms it misplaced. */
export function parseSpecRequirements(raw, mustTerms = []) {
  const out = [];
  for (const r of Array.isArray(raw) ? raw : []) {
    const value = Number(r?.value);
    const unit = String(r?.unit || "").trim();
    if (!Number.isFinite(value) || !UNIT_RE.test(unit.replace(/\s/g, ""))) continue;
    const cmp = String(r?.comparison || "at_least").toLowerCase();
    out.push({
      parameter: String(r?.parameter || "").trim().slice(0, 60),
      value,
      unit,
      comparison: ["at_least", "at_most", "about"].includes(cmp) ? cmp : "at_least",
    });
  }
  for (const t of mustTerms) {
    const m = /^\s*[<>≥≤]?\s*(\d+(?:\.\d+)?)\s*((?:k|m|µ|u)?(?:v|a|w|hz|ohm|Ω|°c|f|h))\b/i.exec(String(t));
    if (m && !out.some((x) => x.value === Number(m[1]) && x.unit.toLowerCase() === m[2].toLowerCase())) {
      out.push({ parameter: "", value: Number(m[1]), unit: m[2], comparison: "at_least" });
    }
  }
  return out.slice(0, 3);
}

/** Structured catalogue query from the classifier JSON (only group names that exist). */
export function parseResolution(obj = {}, groups = []) {
  const task = String(obj.task || "none").toLowerCase();
  if (!["find_parts", "replacement"].includes(task)) return null;
  const known = new Map(groups.map((g) => [g.toLowerCase(), g]));
  const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).map((x) => String(x || "").trim()).filter(Boolean);
  const qty = Number(String(obj.quantity ?? "").replace(/[^0-9.]/g, ""));
  return {
    task,
    deviceType: String(obj.device_type || "").trim().slice(0, 60),
    technologyGroups: list(obj.technology_groups).map((g) => known.get(g.toLowerCase())).filter(Boolean).slice(0, 3),
    // Numbers with units are datasheet values, never catalogue-description words ("600V" matched nothing).
    mustTerms: list(obj.must_terms).filter((t) => !NUMERIC_TERM_RE.test(t)).map((t) => t.slice(0, 40)).slice(0, 4),
    specRequirements: parseSpecRequirements(obj.spec_requirements, list(obj.must_terms)),
    datasheetFeatures: (Array.isArray(obj.datasheet_features) ? obj.datasheet_features : [])
      .map((f) => (typeof f === "string" ? { feature: f, variants: [] } : f))
      .map((f) => ({
        feature: String(f?.feature || "").trim().slice(0, 40),
        variants: (Array.isArray(f?.variants) ? f.variants : []).map((v) => String(v || "").trim().slice(0, 40)).filter(Boolean).slice(0, 4),
      }))
      .filter((f) => f.feature && !NUMERIC_TERM_RE.test(f.feature))
      .slice(0, 3),
    packageHint: String(obj.package || "").trim().slice(0, 40),
    manufacturer: String(obj.manufacturer || "").trim().slice(0, 40),
    inStockRequired: obj.in_stock_required === true || String(obj.in_stock_required).toLowerCase() === "true",
    quantity: Number.isFinite(qty) && qty > 0 ? qty : null,
    replacementFor: String(obj.replacement_for || "").trim().slice(0, 64),
    excludeShownParts: obj.exclude_shown_parts === true || String(obj.exclude_shown_parts).toLowerCase() === "true",
    differentManufacturer: obj.different_manufacturer === true || String(obj.different_manufacturer).toLowerCase() === "true",
  };
}

const PART_SEARCH_RE =
  /\b(?:i\s+need|we\s+need|find|recommend|suggest|looking\s+for|what\s+(?:parts|options)|which\s+(?:parts|devices)|do\s+you\s+have)\b/i;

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

/**
 * Words that make a commerce turn depend on Rochester's published policies /
 * services (delivery, shipping, documentation …). Without one of them the turn
 * is a plain stock / price / quantity check: the catalogue answers it and the
 * site search is not called. ("I need 5,000 pieces of STM806SM6F" was sent to
 * the Perplexity Search API because the classifier set needs_site_info.)
 */
const SITE_INFO_CUES =
  /\b(deliver\w*|ship\w*|lead[\s-]?times?|expedit\w*|arriv\w*|reach\w*|transit|courier|freight|incoterms?|customs|export|import duty|tariff|certificat\w*|c\s?of\s?c|coc|traceab\w*|documentation|paperwork|warrant\w*|returns?|rma|quality|authori[sz]\w*|broker\w*|counterfeit|lifecycle|life[\s-]?cycle|obsolete|eol|end[\s-]of[\s-]life|last[\s-]time[\s-]buy|ltb|long[\s-]term|years?|annual\w*|replicat\w*|licensed|account|upload|bom|payment|terms|credit|invoice|how (?:do|can) i (?:order|buy|place)|order process|process|policy|policies|when (?:will|can|would))\b/i;

/** Per-part fields printed on the catalogue record (export / compliance classification). */
const PART_LISTING_FIELD_RE =
  /\b(?:eccn|export\s+control\s+classification(?:\s+number)?|export\s+classification|hts(?:\s+code)?|harmoni[sz]ed\s+tariff|schedule\s+b|rohs|reach\s+complian\w*|lead[\s-]?free|pb[\s-]?free|msl|moisture\s+sensitivity)\b/i;
// Rochester-wide policy wording: these stay policy even with a part named.
const LISTING_POLICY_RE =
  /\b(?:certificat\w*|c\s?of\s?c|coc|traceab\w*|documentation|paperwork|policy|policies|all\s+(?:your\s+)?(?:parts|products)|every\s+part|do\s+you\s+(?:provide|offer|supply))\b/i;

/** A named part's listing field (ECCN, HTS, RoHS, MSL …) — answered from its catalogue record. */
export function isPartListingFieldQuestion(intent, userQuery = "") {
  const q = String(userQuery || "");
  if (!intent || intent.intent !== "policy" || !String(intent.part || "").trim()) return false;
  return PART_LISTING_FIELD_RE.test(q) && !LISTING_POLICY_RE.test(q);
}

// How the device behaves electrically (sleep / wake / current / thresholds / timing …).
const DEVICE_BEHAVIOUR_RE =
  /\b(?:sleep\w*|wake\w*|standby|shut\s?down|quiescent|supply\s+current|current|voltage|draws?|threshold|pins?|frequency|timing|delay|propagation|rise|fall|duty|pwm|thermal|junction|dissipat\w*|resistor|capacitor|inductor|gain|offset|noise|bandwidth|slew|hysteresis|uvlo|lockout|soft[\s-]?start|enable|clamp|register|output|input|logic\s+(?:high|low)|coast|brake|decay|bridge|fet|mosfet|rds\(?on\)?)\b/i;
// Rochester services / policies: these keep the policy route even with a part named.
const ROCHESTER_POLICY_WORD_RE =
  /\b(?:ship\w*|deliver\w*|lead[\s-]?times?|warrant\w*|returns?|rma|certificat\w*|c\s?of\s?c|traceab\w*|counterfeit|authori[sz]ed|quality\s+(?:system|policy|standard)|payment|invoice|terms|account|order\w*|stock|price|pricing|quote|eccn|hts|rohs|reach\b|export|tariff|lifecycle|obsolete|eol|last[\s-]time[\s-]buy|policy|policies|rocelec|rochester)\b/i;

/**
 * The classifier sometimes labels a datasheet question about a named part "policy"
 * ("could the chip fall asleep between pulses, how fast does it wake, what does it draw
 * asleep?" → site search → an unrelated Rochester PDF). With a part in play, device-behaviour
 * wording and no Rochester service / policy word, the datasheet answers it.
 */
export function isDeviceBehaviourMisreadAsPolicy(llm, q = "", topicHint = "") {
  if (!llm || llm.intent !== "policy") return false;
  const part = String(llm.part || topicHint || "").trim();
  if (!part) return false;
  const text = String(q || "");
  return DEVICE_BEHAVIOUR_RE.test(text) && !ROCHESTER_POLICY_WORD_RE.test(text);
}

/**
 * "At power-up the bulk cap draws 2 A for 5 ms. OK?" on a part thread is a rating question, not an order:
 * no commerce / replacement word, and it names device behaviour or an electrical value.
 */
export function isDeviceBehaviourMisreadAsCommerce(llm, q = "", topicHint = "") {
  if (!llm || llm.intent !== "commerce") return false;
  if (!String(llm.part || topicHint || "").trim()) return false;
  const text = String(q || "");
  if (ROCHESTER_POLICY_WORD_RE.test(text) || /\b(?:replace\w*|cross|equivalent|alternative|substitut\w*|buy|cost|quantity|qty|pcs|units?|available|availability)\b|\$/i.test(text)) return false;
  return DEVICE_BEHAVIOUR_RE.test(text) || /\d\s*(?:[mµuk]?[AVW]|m?s|[kM]?Hz|°C)\b/.test(text);
}

export function requiresSiteInfo(intent, userQuery = "") {
  if (!intent?.needsSiteInfo) return false;
  if (intent.intent === "commerce" || intent.intent === "parametric") return SITE_INFO_CUES.test(String(userQuery || ""));
  return true;
}

export function parseIntentJson(text = "", groups = []) {
  const raw = String(text || "").trim();
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[0]);
    let intent = String(obj.intent || "").trim().toLowerCase();
    // The model often copies the task ("replacement", "cross_reference", "find_parts")
    // into intent; rejecting it returned null for every cross-reference turn, so the
    // part finder never ran ("Cross reference for MC74HC00AN" described the part only).
    if (!ROCHESTER_LLM_INTENTS.includes(intent)) {
      const task = String(obj.task || intent).trim().toLowerCase();
      if (/replace|cross|equivalent|alternative|substitut/.test(task)) {
        intent = "commerce";
        if (!obj.task) obj.task = "replacement";
      } else if (/find|recommend|search|parametric/.test(task)) {
        intent = "parametric";
      } else return null;
    }
    const needsSiteInfo = obj.needs_site_info === true || String(obj.needs_site_info).toLowerCase() === "true";
    return {
      intent,
      part: String(obj.part || "").trim().slice(0, 64),
      reason: String(obj.reason || "").trim().slice(0, 160),
      needsSiteInfo,
      siteQuery: needsSiteInfo ? String(obj.site_query || "").trim().slice(0, 300) : "",
      resolution: parseResolution(obj, groups),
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
  const groups = process.env.ROCHESTER_QUERY_RESOLUTION === "0" ? [] : await catalogueGroups();
  const conversation = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .slice(-9, -1)
    .map((m) => ({ role: m.role, content: String(m.content || "").slice(0, m.role === "assistant" ? 700 : 400) }));
  try {
    const text = await callChat({
      temperature: 0,
      max_tokens: groups.length ? 760 : 220,
      messages: [
        { role: "system", content: SYSTEM_PROMPT + resolutionPrompt(groups) },
        { role: "user", content: JSON.stringify({ conversation, latest_message: q }) },
      ],
    });
    let parsed = parseIntentJson(text, groups);
    if (!parsed) return null;
    // Seen in one long session: "Find a DSP … ADSP-21xx family device" after a flash search
    // came back with no resolution, the finder did not run, and the answer was about the
    // previous flash part. A self-contained part search is resolved again on its own.
    if (
      groups.length &&
      !parsed.resolution &&
      ["parametric", "commerce", "general_theory"].includes(parsed.intent) &&
      PART_SEARCH_RE.test(q) &&
      q.length >= 40
    ) {
      const retryText = await callChat({
        temperature: 0,
        max_tokens: 760,
        messages: [
          { role: "system", content: SYSTEM_PROMPT + resolutionPrompt(groups) },
          { role: "user", content: JSON.stringify({ conversation: [], latest_message: q }) },
          // gpt-4.1-mini sometimes returns only the intent keys, twice in a row
          // ("Rochester Electronics–manufactured … EEPROM, PLCC32" → no finder run).
          {
            role: "system",
            content: 'Return ONE JSON object with the intent keys AND "task" plus every catalogue-query key listed above (task, device_type, technology_groups, must_terms, spec_requirements, datasheet_features, package, manufacturer, in_stock_required, quantity, replacement_for, exclude_shown_parts, different_manufacturer).',
          },
        ],
      }).catch(() => "");
      const retry = retryText ? parseIntentJson(retryText, groups) : null;
      if (retry?.resolution) parsed = { ...parsed, resolution: retry.resolution, resolutionRetried: true };
    }
    // "What ECCN is EN87C196NT?" was classified policy → site pages only, and the answer
    // said "ECCN not specified" while the part's catalogue record lists EAR99.
    if (isPartListingFieldQuestion(parsed, q)) {
      parsed = { ...parsed, intent: "part_technical", needsSiteInfo: false, siteQuery: "", listingFieldOverride: true };
    }
    if (isDeviceBehaviourMisreadAsPolicy(parsed, q)) {
      parsed = { ...parsed, intent: "part_technical", needsSiteInfo: false, siteQuery: "", deviceBehaviourOverride: true };
    }
    // Plain stock / price / quantity checks never need the website search.
    if (parsed.needsSiteInfo && !requiresSiteInfo(parsed, q)) {
      parsed.needsSiteInfo = false;
      parsed.siteQuery = "";
      parsed.siteInfoDropped = true;
    }
    const intent = { ...parsed, source: "llm" };
    rememberRochesterLlmIntent(q, messages, intent);
    return intent;
  } catch {
    return null;
  }
}
