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

import { currentRagProfile } from "./ragProfile.js";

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

// What the company makes — first paragraph of the router prompt, per RAG profile.
const COMPANY_LINES = {
  ae: `You route messages for the Advanced Energy (advancedenergy.com) technical product-support assistant. Advanced Energy makes AC-DC and DC-DC power supplies (e.g. LCM, LPP, NCF, MINT, CSV, CSU, CoolX, iMP, NeoPower), medical power, high-voltage modules and amplifiers (UltraVolt, Trek), RF / plasma power, SCR power controllers (Thyro), pyrometers and thermal imaging (Impac, Mikron, Luxtron) and test / measurement instruments.`,
  miller: `You route messages for the Miller MMIC (millermmic.com) technical product-support assistant. Miller MMIC makes GaAs / GaN / InP RF and microwave MMICs, sold as bare die and in QFN / ceramic packages, with part numbers such as MML011 / MML806 (low-noise amplifiers), MM3014 / MM3030A (driver amplifiers), MMP145 / MMGP526 (power and GaN power amplifiers), MMG020 (gain blocks), MMW517 (distributed amplifiers), MMSG020 (switches), MM5003 / MM5019 (digital attenuators), MM6021T (phase shifters), MMX016 (mixers), MMD016 (power dividers), MMC101 (couplers), MME527 (equalizers), MMF130 (filters), MFA1001 (fixed attenuators), MLT005 (limiters), MM4001 (frequency multipliers), MMFD004 (frequency dividers), MMV10 (VCOs) and MM7004 (true-time-delay). Package variants add a suffix (MML011Q3B, MM3014Q3A).`,
};
COMPANY_LINES.sei = `You route messages for the Stackpole Electronics (SEI, seielect.com) technical product-support assistant. Stackpole makes passive components: thick-film chip resistors (RMCF, RMCP, RMCA, RMCS, RMEF …), thin-film (RNCP, RNCF, RNCS …), metal-film / foil / oxide / carbon-film / carbon-composition resistors (RNF, RNMF, MG, CF, RC …), current-sense and metal-strip shunts (CSR, CSRN, CSS, CSSH, CSRT, HCJ …), wirewound (WW, RW …), high-voltage (HVC, HVA, RHC …), pulse / anti-surge and fusible resistors, jumpers (JW), varistors (RV, ZV, SV, MLV …) and multilayer ceramic capacitors (CML). A part number is a series plus a size / code (RMCF0603, CSR1206, RNCP0805).`;
COMPANY_LINES.littelfuse = `You route messages for the Littelfuse (littelfuse.com) technical product-support assistant. Littelfuse makes circuit protection, power semiconductors and sensing: fuses and fuse holders (0451, 0453, NANO2, 314, 326, MIDI, MEGA …), PTC resettable fuses (3425L, 1812L, 0603L …), TVS diodes (SMAJ, SMBJ, SMCJ, P6KE, 1.5KE …) and TVS diode arrays (SP4324, SP3012, SRV05, AQ… ), SIDACtor thyristors and gas discharge tubes, varistors (TMOV, UltraMOV, LA, CH …), power MOSFETs (IXFH, IXFK, IXTP, IXTA, IXFN …), IGBTs (IXYH, IXXH, IXGH, IXBH …), SiC MOSFETs and diodes (LSIC1MO, LSIC2SD …), thyristors / TRIACs / SCRs (Q, S, K series), rectifier and fast-recovery diodes (DSEP, DSEI, DPG, DHG, MBR …), power modules (MCC, MDD, VUO …), integrated circuits (CPC solid-state relays, IX gate drivers, LS protection ICs), reed and Hall-effect sensors, temperature sensors and C&K switches. A part number is often a series plus voltage / current / package code (SMCJ15A, IXFH230N10T, 3425L200/60).`;
const DOMAIN_WORDS = { ae: "power / thermal / RF engineering support", miller: "RF / microwave engineering support", sei: "resistor / varistor / capacitor engineering support", littelfuse: "circuit-protection / power-semiconductor / sensor engineering support" };
const DISCOVERY_EXAMPLES = {
  ae: '"a 300 W medical supply", "what do you have for plasma etch"',
  miller: '"an LNA for 2-18 GHz", "a GaN PA with 10 W output at X band"',
  sei: '"a 1 W 2512 current-sense resistor under 10 mΩ", "a 0402 thin-film resistor with 25 ppm TCR"',
  littelfuse: '"a 100 V MOSFET with RDS(on) under 5 mΩ", "a 600 W TVS diode for 24 V lines", "a 2 A PTC for USB ports"',
};

function systemPromptFor(P = currentRagProfile()) {
  return `${COMPANY_LINES[P.id] || COMPANY_LINES.ae}

Classify the LATEST user message, using the conversation to resolve references ("it", "its", "that one", "the second model", "same for the 48 V version").

Return ONLY a JSON object:
{"intent": "<product_discovery | specification | datasheet | pinout | comparison | troubleshooting | clarification_needed | out_of_scope | conversational | other>",
 "products": ["<${P.shortBrand} model / series / part numbers this turn is about, exactly as written in the conversation, most relevant first; [] if none. Only named models / series / part numbers (\"SMBJ24A\", \"TMOV\", \"EV1K\") — never a product category or description (\"automotive fuse\", \"PTC resettable fuse\", \"TVS diode\")>"],
 "is_follow_up": <true | false>,
 "standalone_query": "<the latest message rewritten as one self-contained question with every reference replaced by the product name; keep the user's exact ask; do not answer it>",
 "retrieval_query": "<a short keyword query (max 14 words) for searching ${P.brand} datasheets, in datasheet wording: the part numbers if any, the device type spelled out followed by its abbreviation (e.g. 'Low Noise Amplifier LNA', 'Power Amplifier PA'), the required ranges and values written like a datasheet ('45 - 90 GHz', '16 dB gain'), the asked parameters; drop filler words, questions, politeness and the end application ('for a 60 GHz link')>",
${P.id === "littelfuse" ? ` "search_facets": ["<ONLY for open application / category questions that name no part and no single product type (\"which product categories should I prioritize for a 24 V DC control panel with vibration\", \"how do I protect a 48 V battery pack\", \"what components are recommended for an EV traction inverter\", \"list the major Littelfuse switch families\", \"which temperature-sensor products suit industrial monitoring\"): 3-5 short datasheet-worded queries, one per Littelfuse product category that fits the application, each = category name + the application's key ratings / constraints, e.g. \"surface mount fuse 32 VDC vibration shock MIL-STD-202\", \"PTC resettable fuse 24 V DC hold current\", \"TVS diode 24 V standoff voltage surge\", \"Class CC fuse DIN rail fuse holder\". Use only the product groups the question asks about: circuit protection (fuses, high-voltage EV fuses, PTCs, TVS diodes, varistors, GDTs, surge protective devices SPD, fuse holders), protection relays, power semiconductors (SiC MOSFET, IGBT module, thyristor, rectifier diode module, gate driver), switches (toggle, rocker, pushbutton, tactile, reed, ignition, battery disconnect), sensors (thermistor probe, RTD, reed / Hall sensor). [] for every other question, including a single product type with ratings (\"suggest a 20 A 32 V automotive fuse\")>"],
` : ""} "clarification_question": "<only for clarification_needed: one short question asking for the missing detail; else empty>",
 "answer_depth": "<short | detailed>"}

Intent definitions:
- product_discovery: find / recommend / list ${P.shortBrand} products for requirements or an application (${DISCOVERY_EXAMPLES[P.id] || DISCOVERY_EXAMPLES.ae}).
- specification: a spec / rating / feature / compliance / mechanical question about identified product(s).
- datasheet: the user wants the datasheet, manual, technical reference or another document itself (a link / file / "as evidence"), not a value from it.
- pinout: pin assignment, connector, signal or wiring question.
- comparison: compare two or more products, or "difference between X and Y", or "which is better for ...".
- troubleshooting: something is not working, a fault / alarm / LED / shutdown / unexpected behaviour, or how to diagnose / fix / configure.
- clarification_needed: a technical question that cannot be answered because the product is not named and cannot be resolved from the conversation, e.g. "what is the efficiency?" as the first message. Do NOT use it when the conversation already identifies the product. Never use it when the user asks you to list / explain the possible interpretations, the ambiguity, the clarifying questions, the categories to search or the details needed ("identify the possible product interpretations", "does relay more likely mean …", "what details would resolve the ambiguity") — that is product_discovery or other, answered from the sources. Never use it when the previous assistant turn already asked a clarifying question.
- out_of_scope: not about ${P.brand} products or ${DOMAIN_WORDS[P.id] || DOMAIN_WORDS.ae} (weather, sports, general chit-chat questions, coding help, other companies' products, personal advice).
- conversational: greetings, thanks, goodbyes, declining further help ("no I don't want anything", "leave it"), acknowledgements.
- other: anything else about ${P.brand} (company, support contacts, general engineering concepts related to ${P.shortBrand} products).

answer_depth is "short" for a single value or yes/no question, "detailed" for explanations, comparisons, discovery and troubleshooting.

Products and topic changes: "products" lists only products the LATEST message names or clearly points to ("it", "those", "the TVS arrays you mentioned", "the recommended fuse"). A new self-contained question that does not point back ("I need a high-voltage fuse for a 400 V EV battery-disconnect application …", "Which sensor type is preferable for motor-winding temperature?") gets "products": [] and "is_follow_up": false even when earlier turns named products — do not carry earlier products into it.

"RAG" / "the RAG" / "a RAG system" in a question means this assistant (a retrieval-augmented answer system), never a Littelfuse product; such questions are "other".

Challenge / verification turns: when the user questions or doubts a product ("X is not suitable for my requirements??", "isn't X the right one?", "why not X?", "is X correct?"), do NOT accept the user's claim as a premise. Write standalone_query as a check of X against the requirements the user stated earlier in the conversation, listing them, e.g. "Does PL-624-R meet the stated requirements: 24 V DC input and red lens color?". intent is "specification".`;
}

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
  return createHash("sha1").update(`${currentRagProfile().id}\n${String(userQuery).trim().toLowerCase()}\n${JSON.stringify(tail)}`).digest("hex");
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
  // Datasheet-worded search query: "need an LNA for a 60 GHz link that covers 45-90 GHz,
  // which product fits?" retrieved attenuators; "Low Noise Amplifier LNA 45 - 90 GHz" → MML806 first.
  const retrieval = String(obj.retrieval_query || "").replace(/\s+/g, " ").trim().slice(0, 200);
  return {
    intent,
    products,
    isFollowUp: obj.is_follow_up === true || String(obj.is_follow_up).toLowerCase() === "true",
    standaloneQuery: standalone,
    retrievalQuery: retrieval,
    clarificationQuestion: intent === "clarification_needed" ? String(obj.clarification_question || "").trim().slice(0, 300) : "",
    answerDepth: String(obj.answer_depth || "").toLowerCase() === "short" ? "short" : "detailed",
    // Littelfuse category / application questions: one datasheet search per product category.
    searchFacets: (Array.isArray(obj.search_facets) ? obj.search_facets : [])
      .map((q) => String(q || "").replace(/\s+/g, " ").trim().slice(0, 160))
      .filter(Boolean)
      .slice(0, 5),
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
    // Two attempts: a long thread sometimes came back cut off / not JSON ("intent": null),
    // and the turn then fell back to regex series guessing from the history.
    let parsed = null;
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      let text = "";
      try {
        text = await callChat({
          temperature: 0,
          max_tokens: 700,
          messages: [
            { role: "system", content: systemPromptFor() },
            { role: "user", content: JSON.stringify({ conversation: attempt ? tail.slice(-4) : tail, latest_message: q }) },
          ],
        });
      } catch (err) {
        console.warn("[AE intent] classifier call failed:", err?.message || err);
        continue;
      }
      parsed = parseAeIntentJson(text);
      if (!parsed) console.warn("[AE intent] unparseable classifier output:", JSON.stringify(String(text || "").slice(0, 400)));
    }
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
 * Littelfuse questions about technical resources (application notes, white papers,
 * guides, fundamentals, TechPoint, catalogs, support channels, standards material):
 * the datasheet index cannot answer them, so Pro adds a littelfuse.com web search.
 */
export const LF_RESOURCE_QUESTION_RE =
  /\b(?:application\s+notes?|app\s+notes?|white\s*papers?|technical\s+(?:papers?|resources?|documents?|articles?|library|support)|selection\s+(?:guides?|tools?)|guides?|fundamentals|fuseology|techpoint|knowledge\s+hub|catalogs?|catalogues?|3d\s+models?|resources?|documentation|support\s+channels?|design\s+(?:workflow|guide|principles)|architecture)\b/i;

/**
 * Writer instructions for this turn (added to the AE synthesis prompt). They
 * override the generic "write a long answer" default where the turn needs it.
 */
export function aeTurnStyleInstructions(intent) {
  if (!intent) return "";
  const P = currentRagProfile();
  const rf = P.id === "miller";
  const passive = P.id === "sei";
  // Littelfuse: semiconductor / protection datasheets (Min / Typ / Max tables, part rows in series tables).
  const semi = P.id === "littelfuse";
  const lines = [];
  const products = intent.products?.length ? intent.products.join(", ") : "";
  if (intent.standaloneQuery && intent.isFollowUp) {
    lines.push(`LATEST MESSAGE, RESOLVED AGAINST THE CONVERSATION: "${intent.standaloneQuery}". Answer exactly that.`);
    // "Does X meet the stated requirements …?" (challenge turns): verdict first.
    if (/^(?:does|do|is|are|can|will)\b[^?]{0,160}\b(?:meet|meets|suit|suitable|fit|fits|match|matches|satisf\w*|right|correct)\b/i.test(intent.standaloneQuery)) {
      lines.push(
        "VERIFICATION TURN: open with a clear verdict — **Yes**, **No** or **Partly** — then check each requirement the user stated against the sources (one line or table row per requirement: required value, the datasheet value, match / no match, page). Do not invent reasons it might not fit; only name a mismatch the sources show. If it fits, say so plainly."
      );
    }
  }
  if (products) lines.push(`Product(s) this turn is about: ${products}. Only report facts the sources attribute to them.`);
  // "What must be known before a RAG system can safely recommend a part?" — the
  // writer expanded RAG as "Reliability, Availability, and Growth".
  if (/\bRAG\b/.test(intent.standaloneQuery || "")) {
    lines.push(
      "\"RAG\" in this question means a retrieval-augmented generation assistant like you (an AI that answers from retrieved datasheets) — never expand it as anything else. Answer as guidance for such an assistant: what requirements it must collect from the user (ratings, application, environment, approvals) and what it must verify in the datasheets before naming a part number, using the sources for concrete examples."
    );
  }
  // The Littelfuse index holds product datasheets only — no application notes, white
  // papers, selection guides or TechPoint articles. A datasheet was presented as "the
  // technical paper for BESS protection".
  if (semi && LF_RESOURCE_QUESTION_RE.test(intent.standaloneQuery || "")) {
    lines.push(
      "RESOURCE QUESTION: sources whose title ends with \"(littelfuse.com)\" are Littelfuse web pages found for this question (application notes, white papers, technical articles, selection guides, product / support pages). Use them first: name each resource by its exact title and summarise what it explains, with the values it gives. The other sources are product datasheets — never call a datasheet an application note / white paper / technical paper / guide. If no littelfuse.com page covers part of the ask, say so plainly for that part and point to Littelfuse technical support. Do not invent document titles."
    );
  }
  // Littelfuse category / application turns (classifier facets): categories + series +
  // constraints, not a strict "meets every requirement" part table.
  const categoryTurn =
    semi && (intent.searchFacets || []).length >= 2 && !products && !["comparison", "pinout", "troubleshooting", "datasheet"].includes(intent.intent);
  const protectionFacets = (intent.searchFacets || []).some((f) => /fuse|ptc|tvs|varistor|gdt|gas discharge|surge|spd|protect/i.test(f));
  if (categoryTurn && protectionFacets) {
    lines.push(
      "CATEGORY / APPLICATION TURN: the user asks which Littelfuse product categories and selection constraints fit an application — not for one exact part. " +
        "Open with 1-2 sentences naming the categories to prioritize and why (for the stated voltage, space and environment). " +
        "Then ## Recommended product categories: ONE table (Category | Littelfuse series in the sources | Why it fits this application | Key ratings to check), one row per category the sources support — circuit-protection categories, plus power semiconductors / protection relays / sensors / switches when the user asks for them (e.g. surface-mount / board fuses, PTC resettable fuses, TVS diodes, cartridge fuses with DIN-rail holders). Name only series printed in the sources, with the values the sources give (voltage rating, current range, package / size, vibration / shock test standard). A series fits only when its own source values cover the stated system voltage (TVS reverse standoff voltage at or above it, fuse / PTC maximum voltage above it): never list a series whose rating is below the system voltage (e.g. a 15-22 V standoff TVS array for a 24 V DC bus) — for such a category name the ratings to look for instead of a series. " +
        "Then ## Selection constraints to prioritize: 5-8 bullets tailored to the application — a DC voltage rating above the system voltage with margin (only a DC rating covers a DC bus — an AC-only rating does not; give a margin value only when it is a rating printed in the sources), DC interrupting / breaking rating at the available fault current, current rating with temperature derating, time-current characteristic vs inrush (fast-acting vs time-delay, I²t), footprint / mounting (SMD, DIN rail, panel), vibration / shock (cite the test standard the sources give, e.g. MIL-STD-202 methods; soldered SMD parts avoid clip / holder contact fretting), operating temperature, and approvals (UL / IEC). " +
        "Then ## What this means for your design: 2-4 bullets with a practical layering (e.g. board-level fuse or PTC per branch + TVS at the 24 V input). " +
        "Do NOT recommend non-protection products (relays, solid-state relays, switches, contactors, lights) as circuit protection, and do not build a part number. If the sources lack a category, mention it once without series names."
    );
  } else if (categoryTurn) {
    lines.push(
      "CATEGORY / FAMILY TURN: the user asks which Littelfuse product families / technologies fit an application or use case — not for one exact part. " +
        "Open with 1-2 sentences naming the families and how they differ. " +
        "Then ## Product families: ONE table (Family / technology | Littelfuse series in the sources | Typical use case | Key ratings from the sources), one row per family the sources support. Name only series printed in the sources, with the values the sources give (voltage, current / power, package, sealing / IP rating, sensing or output type). " +
        "Then ## How to choose: 3-6 bullets tied to the user's application. " +
        "Do not list products of an unrelated type (e.g. a fuse or TVS in a switch / sensor / semiconductor question) and do not build a part number. If the sources lack a family the user asked about, say so once."
    );
  } else switch (intent.intent) {
    case "comparison":
      lines.push(
        "COMPARISON TURN: open with 1-2 sentences naming the key difference, then ONE markdown table: first column Parameter, then exactly one column per product with the product name as the column header, one row per spec that the sources give for at least one product (write \"not stated\" for the other). Then at most 3 bullets on when to choose which. Do not pad with unrelated sections.\n" +
          (P.id !== "ae"
            ? "If the question names parameters (e.g. power rating and resistance range), the table has ONLY those parameters (plus the rows the same table row gives with them, like TCR next to a resistance range) — no dimensions, packaging or test data unless asked.\n"
            : "") +
          "PRODUCT ISOLATION: fill each product's column ONLY from the STRUCTURED SPEC ROWS listed under that product and from numbered sources whose title names that product. Never copy a value from one product's rows into another product's column, even when the products look alike. When a value differs by model variant (e.g. a suffix letter or output voltage), name the variant in the cell."
      );
      break;
    case "troubleshooting":
      lines.push(
        rf
          ? "TROUBLESHOOTING TURN: give the likely causes and a numbered list of checks / steps taken from the sources (bias sequence and gate / drain voltages, supply current, absolute maximum ratings, input power limits, die attach / bonding / grounding, thermal resistance, ESD handling). Say clearly when the documentation does not cover the symptom and suggest contacting Miller MMIC support. No marketing sections."
          : passive
          ? "TROUBLESHOOTING TURN: give the likely causes and a numbered list of checks taken from the sources (power derating vs ambient temperature, max working / overload voltage, pulse / surge limits, solder profile and storage, TCR drift, moisture). Say clearly when the documentation does not cover the symptom and suggest contacting Stackpole support. No marketing sections."
          : semi
          ? "TROUBLESHOOTING TURN: give the likely causes and a numbered list of checks taken from the sources (absolute maximum ratings, safe operating area, junction temperature and thermal resistance, derating, gate drive / avalanche limits for MOSFETs and IGBTs, I²t / interrupting rating for fuses, clamping voltage and pulse rating for TVS, solder profile). Say clearly when the documentation does not cover the symptom and suggest contacting Littelfuse support. No marketing sections."
          : "TROUBLESHOOTING TURN: give the likely causes and a numbered list of checks / steps taken from the sources (protection behaviour, LED / alarm meaning, signal levels, PMBus status bits, derating). Say clearly when the documentation does not cover the symptom and suggest contacting Advanced Energy support. No marketing sections."
      );
      break;
    case "pinout":
      lines.push(
        rf
          ? "PINOUT TURN: answer with ONE table with columns Pad / Pin | Function | Description exactly as the pad description table gives it (pad numbers, RFIN / RFOUT / Vd / Vg / GND, bias and blocking-capacitor notes). No other sections."
          : passive
          ? "DIMENSIONS / MARKING TURN: answer with ONE table of the asked size's dimensions, land pattern or marking exactly as the sheet gives it (units as printed). No other sections."
          : semi
          ? "PINOUT / PACKAGE TURN: answer with ONE table with columns Pin | Name | Function (gate / drain / source, anode / cathode, I/O / GND …) exactly as the datasheet's pin or package diagram gives it, plus the package name. No other sections."
          : "PINOUT TURN: answer with ONE table with columns Pin | Signal | Function for the asked connector only — the Pin column must hold the pin number exactly as the sources give it (e.g. PIN 6). Then one line naming the mating connector if the sources give it. No other sections."
      );
      break;
    case "product_discovery":
      lines.push(
        rf
          ? "DISCOVERY TURN: recommend only Miller MMIC parts that meet EVERY stated requirement (use the CATALOGUE MATCH block and the datasheets), in one table (Part | Type | Frequency | the asked parameters | Meets all requirements). Put parts that miss a requirement under Close alternatives with what they miss. No assembly / bonding / die-size details. Do not list generic examples."
          : passive
          ? "DISCOVERY TURN: recommend only Stackpole series / sizes that the sources show meeting the stated requirements, in one table (Series / size | Power | Max. voltage | TCR | Resistance range | Tolerance | Why it fits). Do not list generic examples that do not match the requirements."
          : semi
          ? "DISCOVERY TURN: recommend only Littelfuse parts that the sources show meeting EVERY stated requirement, in one table (Part | Series | one column per asked requirement with the part's own value | Meets all requirements). Check each requirement against the part's own table row: an exact value must match; \"below / max X\" means ≤ X; \"at least / min X\" means ≥ X. A part with any value outside a requirement (e.g. 369 V DC when 350 V DC is asked) or not stated is NOT a fit — leave it out of the table or list it under \"Close alternatives\" with what differs. No extra numeric columns (peak current, energy, capacitance …) unless asked — and no extra numeric ratings in the prose either (series tables have many unlabeled numbers; a moved value is a wrong spec). Only list part numbers that are printed in the sources; never build a part number from a naming pattern (1.5KE15A is NOT VR = 15 V — check its row). If no part meets all requirements, say so in the first sentence. List every orderable variant as its own row (e.g. oval and round case versions each have their own catalog number like CAP-10/440 and CAP-10/440R) and put the case / package in a column only when the source names it (never guess \"Radial\" / \"Axial\"). Give both the catalog number and the factory ordering number when the datasheet row has both. The part must BE the asked product type: a shunt, fuse holder, fuse block, accessory, kit or tester is not a fuse; a holder or socket is not the device it holds. A rating printed once for the whole series (e.g. \"32 V\" in the datasheet title / header, \"600 W peak pulse power\" above the table) applies to every row of that table — check the row for the per-part values (current, voltage code) and the header for the series rating, and cite both."
          : "DISCOVERY TURN: recommend only AE series that the sources show meeting the stated requirements, in one table (Series | Key ratings | Why it fits). Do not list generic examples that do not match the requirements."
      );
      break;
    case "specification":
    case "other":
      lines.push(
        (rf
          ? "SPECIFICATION TURN (research-grade answer): open with the direct answer — exact value(s) with units, saying whether each is Min, Typ or Max and the test condition (frequency band, TA, Vd / Id) — in 1-2 sentences and say which document, section and page it comes from (use the source titles, e.g. \"MML011 datasheet — Electrical Specifications, p. 1\"). " +
            "Then ## Key details: 3-8 bullets with values from the SAME parameter family as the question (for a gain question: gain flatness, frequency band, reverse isolation; for a power question: P1dB, Psat, OIP3, PAE, supply current; for a noise question: noise figure across the band, gain). " +
            "Keep the Min / Typ / Max column of every value exactly as the table gives it — a value in the Typ column is typical, never call it minimum or maximum. " +
            "Do NOT list absolute maximum ratings, bonding or packaging data unless the question asks about them. "
          : passive
          ? "SPECIFICATION TURN (research-grade answer): open with the direct answer — exact value(s) with units for the asked size / part (power rating with its reference temperature, max working / overload voltage, TCR with its resistance range and tolerance) — in 1-2 sentences and say which specification sheet and page it comes from (use the source titles, e.g. \"RMCF / RMCP Specification Sheet — Electrical Specifications, p. 1\"). " +
            "Then ## Key details: 3-8 bullets with values from the SAME row / parameter family as the question (for a TCR question: every TCR band with its resistance range and tolerance; for a power question: power at 70 °C, derating, max working and overload voltage, jumper current). " +
            "Take values only from the asked size's row(s) — never from the neighbouring size. Do NOT list mechanical, packaging or reliability-test data unless the question asks about them. "
          : semi
          ? "SPECIFICATION TURN (research-grade answer): open with the direct answer — exact value(s) with units, saying whether each is a maximum rating or a Min / Typ / Max characteristic and its test condition (TJ, TC, VGS, ID, IF …) — in 1-2 sentences and say which datasheet and page it comes from (use the source titles, e.g. \"IXFH230N10T datasheet — p. 1\"). " +
            "Then ## Key details: 3-8 bullets with values from the SAME parameter family as the question (for an RDS(on) question: VGS(th), ID25, gate charge; for a TVS question: VR, VBR, VC at IPP, peak pulse power; for a fuse question: current / voltage rating, interrupting rating, I²t). " +
            "Keep the Min / Typ / Max column of every value exactly as the table gives it, and for series tables take values only from the asked part's row. Do NOT list mechanical, packaging or patent data unless the question asks about them. "
          : "SPECIFICATION TURN (research-grade answer): open with the direct answer — exact value(s) with units — in 1-2 sentences and say which document, section and page it comes from (use the source titles, e.g. \"CSV datasheet — Ordering Information, p. 3\"). " +
            "Then ## Key details: 3-8 bullets with values from the SAME parameter family as the question (for an output-voltage question: other outputs, currents, set-point tolerance, adjustment range, regulation, ripple; for an efficiency question: efficiency at other loads / lines, power factor). " +
            "Do NOT list environmental, MTBF, altitude, humidity or compliance data unless the question asks about them. ") +
          "Add ## Notes only when the sources state a condition that changes the asked value; otherwise omit it. No marketing filler, no unrelated sections."
      );
      break;
    default:
      break;
  }
  if (intent.answerDepth === "short" && intent.intent === "specification") {
    lines.push("The user asked a single value: keep the opening answer tight, but still include ## Key details and the source references.");
  }
  if (["specification", "other", "comparison", "product_discovery"].includes(intent.intent)) lines.push(
    "PRESENTATION (mandatory — the answer is read in a chat widget): " +
      "1) Start with 1-3 full sentences that answer the question directly, naming the part (or the series) and the key values in **bold** with their Min / Typ / Max and band — never start with a bullet list, a table or a heading. " +
      "2) Give the numbers ONCE: either one clean table (for several values / bands: columns like Parameter | Band | Min | Typ | Max | Unit — leave out any column that would be empty for every row) or short bullets with **bold labels** — never the same values in bullets AND a table. " +
      "3) No nested bullet lists; no 'not stated' / 'N/A' cells or columns (leave the column out instead); no horizontal rules. " +
      "4) After the values, add ## What this means for your design: 1-3 bullets that interpret the numbers for the user (e.g. headroom between P1dB and Psat, which band is the limiting one, how the value compares with what they asked) — only from the sources, no new numbers. " +
      "5) For a follow-up about the part already discussed, keep using its name in the first sentence (\"For the **MML011**, …\")."
  );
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
    `USER CLAIMS: if the user's message asserts a value or feature (${rf ? '"it has 20 dB gain, right?", "it works up to 40 GHz"' : semi ? '"IXFH230N10T is 150 V, right?", "SMCJ is 600 W"' : passive ? '"RMCF0603 is 0.25 W, right?", "it has ±50 ppm TCR"' : '"it gives 500 W, right?", "it has PMBus"'}), check it against the sources first: confirm it with the source, correct it with the documented value, or say the documents do not state it. Never agree with an unsupported claim.`
  );
  lines.push("Do not repeat generic product example lists.");
  return lines.join("\n");
}
