/**
 * Advanced Energy chat turns that must NOT go through retrieval + LLM synthesis:
 *
 *   - greetings / thanks / small talk → short reply, no search, no sources
 *   - document requests ("give me the datasheet for this as evidence",
 *     "link to the CSV2000 technical reference") → the official PDF links from
 *     the crawler mapping (datasheet, technical reference, manuals …) for the
 *     model named in this turn or earlier in the thread.
 *
 * Everything else returns { kind: "none" } and follows the normal RAG path.
 */
import fs from "node:fs";

import {
  isConversationalGreeting,
  isConversationalSmallTalk,
  isPureConversationalAcknowledgement,
} from "./rochesterConversationalIntent.js";

const AE_MAPPING_PATH = new URL("../datasheets_AE/ae_datasheet_mapping.json", import.meta.url);
const keyOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

const TYPE_LABEL = {
  datasheet: "datasheet",
  technicalreference: "technical reference note",
  manual: "manual",
  applicationnote: "application note",
  operatinginstructions: "operating instructions",
  safetyinstructionmanual: "safety instruction manual",
  brochure: "brochure",
  catalog: "catalog",
  guide: "guide",
  whitepaper: "white paper",
  installationnote: "installation note",
  accessorysheet: "accessory sheet",
  applicationsolutionbrief: "application brief",
};
const TYPE_ORDER = Object.keys(TYPE_LABEL);
// Parentheses / spaces inside a URL end a markdown link early ("…Release-1-1-(2021-05-15).pdf").
const mdUrl = (u) => String(u || "").replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20");
const typeKey = (t) => keyOf(t || "DataSheet") || "datasheet";

let docs = null;
let docsMtime = 0;
/** Mapping rows with the model keys each document covers. Reloaded when the file changes. */
export function aeDocumentIndex() {
  let mtime = 0;
  try {
    mtime = fs.statSync(AE_MAPPING_PATH).mtimeMs;
  } catch {
    return docs || [];
  }
  if (docs && mtime === docsMtime) return docs;
  try {
    const rows = JSON.parse(fs.readFileSync(AE_MAPPING_PATH, "utf8")).mapping || [];
    docs = rows
      .filter((r) => r.datasheetUrl)
      .map((r) => {
        const file = decodeURIComponent(String(r.datasheetUrl).split("/").pop() || "").replace(/\.pdf$/i, "");
        // Model-like tokens (letters + digits) from the title and the PDF file name:
        // "CSV2000 Data Sheet", "ENG-CSV2000BP-235-01-1-27" → csv2000, csv2000bp
        const keys = new Set();
        for (const src of [r.documentTitle, file, r.series, r.productName]) {
          for (const tok of String(src || "").split(/[\s_()]+/)) {
            const k = keyOf(tok.replace(/-\d{2,}.*$/, "")); // drop "-235-01-1-27" revision tails
            if (k.length >= 4 && /[a-z]/.test(k) && /\d/.test(k)) keys.add(k);
          }
        }
        const seriesKey = keyOf(r.series);
        return { ...r, typeKey: typeKey(r.documentType), keys: [...keys], seriesKey };
      });
    docsMtime = mtime;
  } catch (err) {
    console.warn("[AE conversation] mapping unavailable:", err?.message || err);
    docs = docs || [];
  }
  return docs;
}

const MODEL_RE = /\b([A-Za-z]{2,8}[- ]?\d{2,5}[A-Za-z0-9]*(?:[-/][A-Za-z0-9]{1,6})*)\b/g;
const NOT_MODEL = /^(iec|en|ul|csa|mil|vita|iso|cispr|fcc|rs|usb|pmbus|awg|ip|class|page|step|rev|release|ver|version)[- ]?\d/i;

/** Model / series tokens in a text: "CSV2000BP-3", "LCM 300", "MINT1275". */
export function aeModelMentions(text = "") {
  const out = [];
  for (const m of String(text).matchAll(MODEL_RE)) {
    const raw = m[1].trim();
    if (NOT_MODEL.test(raw)) continue;
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

/**
 * Documents for a model: the mapping rows whose model key is the LONGEST prefix
 * of the asked model (CSV2000BP-3 → "csv2000", not "csv1300"), or that start
 * with the asked series ("LCM300" → "lcm300"). Exact series names match too.
 */
export function aeDocumentsForModel(model = "") {
  const want = keyOf(model);
  if (want.length < 3) return { match: "", docs: [] };
  let best = 0;
  const scored = [];
  for (const d of aeDocumentIndex()) {
    let score = 0;
    for (const k of d.keys) {
      if (want === k) score = Math.max(score, k.length + 100);
      else if (want.startsWith(k)) score = Math.max(score, k.length);
      else if (k.startsWith(want) && want.length >= 4) score = Math.max(score, want.length - 0.5);
    }
    if (d.seriesKey && d.seriesKey === want) score = Math.max(score, want.length + 50);
    if (score >= 4) {
      scored.push({ d, score });
      best = Math.max(best, score);
    }
  }
  const hits = scored.filter((s) => s.score === best).map((s) => s.d);
  const seen = new Set();
  const unique = hits.filter((d) => (seen.has(d.datasheetUrl) ? false : (seen.add(d.datasheetUrl), true)));
  unique.sort((a, b) => TYPE_ORDER.indexOf(a.typeKey) - TYPE_ORDER.indexOf(b.typeKey) || String(a.documentTitle).localeCompare(String(b.documentTitle)));
  return { match: model, docs: unique };
}

const DOC_WORD_RE =
  /\b(data\s?-?sheets?|pdfs?|evidence|proof|source|documents?|documentation|manuals?|technical\s+reference(?:\s+notes?)?|trn|app(?:lication)?\s+notes?|brochures?|user\s+guide|guide|download|links?)\b/i;
const ASK_RE =
  /\b(give|share|send|provide|show|attach|link|get|need|want|download|where|can\s+i\s+(?:get|find|see)|do\s+you\s+have|is\s+there)\b/i;
// A spec question that merely mentions the datasheet goes to RAG ("what does the datasheet say about ripple").
const SPEC_RE =
  /\b(voltage|current|power|efficiency|ripple|noise|temperature|isolation|leakage|dimension|weight|pin(?:out)?s?|connector|mtbf|derating|protection|ovp|ocp|rating|spec(?:ification)?s?\s+(?:of|for)|what\s+is|how\s+(?:much|many|does)|compare|difference)\b/i;

export function isAeDocumentRequest(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 220) return false;
  if (!DOC_WORD_RE.test(q)) return false;
  if (SPEC_RE.test(q)) return false;
  return ASK_RE.test(q) || q.split(/\s+/).length <= 6;
}

/** Most recent model named in the thread (current turn first, then earlier user, then assistant turns). */
export function resolveThreadModel(userQuery = "", messages = []) {
  const now = aeModelMentions(userQuery);
  if (now.length) return now[0];
  const prior = Array.isArray(messages) ? messages.slice(0, -1) : [];
  for (const role of ["user", "assistant"]) {
    for (let i = prior.length - 1; i >= 0; i--) {
      const m = prior[i];
      if (m?.role !== role) continue;
      const text = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((c) => c?.text || "").join(" ") : "";
      const found = aeModelMentions(text.replace(/\n(?:#{1,3}\s*)?(?:Official sources|Related questions|Sources)\s*\n[\s\S]*$/i, ""));
      if (found.length) return found[0];
    }
  }
  return "";
}

function wantedTypes(q) {
  const t = new Set();
  if (/\btechnical\s+reference|\btrn\b/i.test(q)) t.add("technicalreference");
  if (/\bmanuals?\b|\boperating\s+instructions\b/i.test(q)) ["manual", "operatinginstructions", "safetyinstructionmanual"].forEach((x) => t.add(x));
  if (/\bapp(?:lication)?\s+notes?\b/i.test(q)) t.add("applicationnote");
  if (/\bbrochures?\b|\bcatalog/i.test(q)) ["brochure", "catalog"].forEach((x) => t.add(x));
  if (/\bguide\b/i.test(q)) t.add("guide");
  if (/\bdata\s?-?sheets?\b/i.test(q)) t.add("datasheet");
  return t;
}

export function buildAeDocumentAnswer(userQuery = "", messages = [], modelOverride = "") {
  const model = String(modelOverride || "").trim() || resolveThreadModel(userQuery, messages);
  if (!model) {
    return (
      "Which Advanced Energy model do you need the documentation for? " +
      "Send the model or series name (for example **CSV2000BP-3**, **LCM300** or **MINT1275**) and I will share the official datasheet and related documents."
    );
  }
  const { docs: found } = aeDocumentsForModel(model);
  if (!found.length) {
    return (
      `I could not find an official Advanced Energy document for **${model}** in the indexed library. ` +
      "Please check the model name, or open the product search on [advancedenergy.com](https://www.advancedenergy.com/en-us/products/)."
    );
  }
  const types = wantedTypes(userQuery);
  const primary = types.size ? found.filter((d) => types.has(d.typeKey)) : found.filter((d) => d.typeKey === "datasheet");
  const shown = primary.length ? primary : found.filter((d) => d.typeKey === "datasheet").length ? found.filter((d) => d.typeKey === "datasheet") : found;
  const others = found.filter((d) => !shown.includes(d));
  const label = (d) => `${d.documentTitle || `${d.series} ${TYPE_LABEL[d.typeKey] || "document"}`}`;
  const line = (d) => `- [${label(d)} (PDF)](${mdUrl(d.datasheetUrl)})${d.documentDate ? ` — ${d.documentDate}` : ""}`;
  const series = shown[0].series || found[0].series;
  const product = shown.find((d) => d.productUrl)?.productUrl || found.find((d) => d.productUrl)?.productUrl;

  const out = [];
  const whatLabel = shown.every((d) => d.typeKey === "datasheet") ? "datasheet" : "documentation";
  const seriesNote = series && keyOf(series) !== keyOf(model) ? ` (${series} series)` : "";
  if (types.size && !primary.length) {
    const asked = [...types].map((t) => TYPE_LABEL[t]).filter(Boolean)[0] || "document";
    out.push(`Advanced Energy does not publish a ${asked} for **${model}**${seriesNote} in the documents I have indexed. These official documents are available:`);
  } else {
    out.push(`Here is the official Advanced Energy ${whatLabel} for **${model}**${seriesNote}:`);
  }
  out.push("");
  out.push(...shown.map(line));
  if (product) out.push(`- [${series} series product page](${mdUrl(product)})`);
  // Point at the page the previous answer cited, when there was one.
  const lastAssistant = [...(messages || [])].slice(0, -1).reverse().find((m) => m?.role === "assistant");
  const cited = String(lastAssistant?.content || "").match(/datasheet\s+—\s+([^,\n]+),\s+(pp?\.\s*[\d-]+)/i);
  if (cited && shown.some((d) => d.typeKey === "datasheet")) {
    out.push("");
    out.push(`The figures in my previous answer come from the **${cited[1].trim()}** section (${cited[2]}) of this datasheet.`);
  }
  if (others.length) {
    out.push("");
    out.push("Other documents for this series:");
    out.push(...others.slice(0, 6).map(line));
  }
  return out.join("\n");
}

// Goodbyes and "I don't need anything" (English + common Hinglish). Only short
// messages with no model number and no technical ask.
const FAREWELL_RE =
  /^(?:(?:ok(?:ay)?|no+|nah|nope|fine|alright|thanks?|thank you|great|cool)[\s,.!]*){0,3}(?:bye|good\s?bye|see (?:you|ya)|take care|that(?:'?s| is) (?:all|it)|nothing(?:\s+(?:else|more))?|no,?\s+thanks?|no thank you|i'?m (?:done|good)|never\s?mind|nvm|forget it|not now|that will be all)\b[\s\S]{0,30}$/i;
const DISMISS_RE =
  /\b(?:(?:i\s+)?(?:don'?t|do\s+not|dont)\s+(?:want|need)\s+(?:anything|any\s+(?:more|help)|help|it|more)|leave\s+(?:it|me|this)|(?:just\s+)?leave\s*[.!]*$|rehne\s+do|reh+ne\s+do|chh?odo|kuch\s+n(?:a)?hi\s+chahiye|bas\s+(?:itna|ho\s+gaya|kar)|band\s+karo)\b/i;
const TECH_WORD_RE =
  /\b(voltage|current|power|watt|efficien|ripple|spec|datasheet|pin|connector|fault|error|alarm|led|temperature|isolation|output|input|compare|series|model|supply|module)\b/i;

export function isAeFarewellOrDismissal(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 90) return false;
  if (aeModelMentions(q).length || TECH_WORD_RE.test(q)) return false;
  return FAREWELL_RE.test(q) || DISMISS_RE.test(q);
}

// Obvious non-AE requests (the LLM classifier catches the rest).
const OUT_OF_SCOPE_RE =
  /\b(weather|cricket|football|movie|song|lyrics|joke|poem|recipe|horoscope|stock market|bitcoin|crypto|girlfriend|boyfriend|homework|write (?:me )?(?:a|an) (?:essay|story|poem)|who (?:is|was) the (?:president|prime minister))\b/i;
export function isObviousOutOfScope(text = "") {
  const q = String(text || "").trim();
  return Boolean(q) && !aeModelMentions(q).length && !TECH_WORD_RE.test(q) && OUT_OF_SCOPE_RE.test(q);
}

export const AE_FAREWELL_REPLY = "No problem! If you need anything about Advanced Energy products later, just ask.";
export const AE_OUT_OF_SCOPE_REPLY =
  "I can only help with Advanced Energy products and technical support: specifications, datasheets, pinouts, comparisons and troubleshooting for AE power supplies, high-voltage modules, RF power and thermal instruments. What would you like to know about them?";
export function aeClarificationReply(question = "") {
  const q = String(question || "").trim();
  return q || "Which Advanced Energy model or series is this about? Please share the model name (for example **LCM300** or **CSV2000BP-3**).";
}

const GREETING_REPLY =
  "Hi! I'm the Advanced Energy technical assistant. Ask me about any Advanced Energy product: specifications, ordering codes, pinouts, compliance or datasheets. " +
  "For example: *\"Output voltage of CSV2000BP-3\"* or *\"MINT1275 isolation rating\"*.";
const THANKS_REPLY = "You're welcome! Let me know if you need anything else about Advanced Energy products.";
const SMALL_TALK_REPLY =
  "I'm here to help with Advanced Energy products: power supplies, high-voltage modules, RF power and thermal instrumentation. What would you like to know?";

/**
 * @returns {{ kind: "greeting"|"acknowledgement"|"small_talk"|"document_request"|"none", reply?: string, skipRetrieval: boolean }}
 */
export function classifyAeUserTurn(userQuery = "", messages = []) {
  const q = String(userQuery || "").trim();
  if (isConversationalGreeting(q)) return { kind: "greeting", reply: GREETING_REPLY, skipRetrieval: true };
  if (isAeFarewellOrDismissal(q)) return { kind: "farewell", reply: AE_FAREWELL_REPLY, skipRetrieval: true };
  if (isPureConversationalAcknowledgement(q)) return { kind: "acknowledgement", reply: THANKS_REPLY, skipRetrieval: true };
  if (isObviousOutOfScope(q)) return { kind: "out_of_scope", reply: AE_OUT_OF_SCOPE_REPLY, skipRetrieval: true };
  if (isAeDocumentRequest(q)) return { kind: "document_request", reply: buildAeDocumentAnswer(q, messages), skipRetrieval: true };
  if (isConversationalSmallTalk(q)) return { kind: "small_talk", reply: SMALL_TALK_REPLY, skipRetrieval: true };
  return { kind: "none", skipRetrieval: false };
}

/**
 * Stage-3 routing for an LLM-classified turn (aeIntentClassifier.js). Returns a
 * direct reply for turns that must not run retrieval, else null (→ RAG).
 */
export function routeAeIntent(intent, userQuery = "", messages = []) {
  if (!intent) return null;
  switch (intent.intent) {
    case "conversational":
      return {
        kind: "conversational",
        reply: /\b(no|bye|leave|don'?t|dont|nothing|done|enough|stop|later)\b/i.test(userQuery) ? AE_FAREWELL_REPLY : SMALL_TALK_REPLY,
      };
    case "out_of_scope":
      return { kind: "out_of_scope", reply: AE_OUT_OF_SCOPE_REPLY };
    case "clarification_needed":
      // Only when nothing in the turn or thread names a product.
      if (intent.products?.length || resolveThreadModel(userQuery, messages)) return null;
      return { kind: "clarification", reply: aeClarificationReply(intent.clarificationQuestion) };
    case "datasheet":
      return { kind: "document_request", reply: buildAeDocumentAnswer(userQuery, messages, intent.products?.[0] || "") };
    default:
      return null;
  }
}

/**
 * Technical turn with NO retrieved evidence (Milvus timeout / no matching
 * chunk). The writer must not answer from memory — "3.3 V because the suffix
 * is -3" was exactly that. Say so, and hand over the official documents.
 */
export function buildAeNoEvidenceReply(model = "", { timedOut = false } = {}) {
  const name = String(model || "").trim();
  const why = timedOut
    ? "The documentation search did not respond in time"
    : "I could not find this in the indexed Advanced Energy documentation";
  const out = [
    `${why}${name ? ` for **${name}**` : ""}, so I will not quote a specification without evidence.` +
      (timedOut ? " Please ask again in a moment." : " Please check the model name or rephrase the question."),
  ];
  const { docs: found } = name ? aeDocumentsForModel(name) : { docs: [] };
  if (found.length) {
    out.push("", "Official documents for this product:");
    for (const d of found.slice(0, 4)) {
      out.push(`- [${d.documentTitle || `${d.series} ${TYPE_LABEL[d.typeKey] || "document"}`} (PDF)](${mdUrl(d.datasheetUrl)})`);
    }
    const product = found.find((d) => d.productUrl)?.productUrl;
    if (product) out.push(`- [${found[0].series} series product page](${mdUrl(product)})`);
  }
  return out.join("\n");
}
