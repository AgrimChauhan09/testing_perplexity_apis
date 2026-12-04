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
} from "../rochester/server/intent/rochesterConversationalIntent.js";
import { currentRagProfile } from "./ragProfile.js";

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

// Per RAG profile (AE, Miller …): { docs, mtime }.
const docIndexes = new Map();

/** Crawler-mapping-shaped rows → indexed documents (model keys, series keys, file-stem keys). */
function indexMappingRows(rows = []) {
  return rows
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
        // Miller: one datasheet per part number — the part itself is a key
        // ("MM5002-R", "MML011Q3B"), and it may be letters-only after the digits.
        if (r.partNumber) keys.add(keyOf(r.partNumber));
        const seriesKey = keyOf(r.series);
        // SEI: digit-less catalogue series ("RMCF", "CSR", "RV") and every series a
        // shared PDF covers; a part number is the series + size code (RMCF0603).
        const seriesKeys = Array.isArray(r.allSeries) ? [...new Set(r.allSeries.map(keyOf).filter((k) => k.length >= 2))] : [];
        // Series named in the PDF file itself ("SEI-RMCF_RMCP" → rmcf, rmcp) win ties
        // over documents merely listed under the series (engineering kits).
        const stemKeys = new Set(String(r.localPdfStem || "").split(/[-_\s]+/).map(keyOf).filter(Boolean));
        // A bare site root (SEI mapping has no per-series page) is not a product page.
        let productUrl = r.productUrl;
        try {
          if (productUrl && /^\/?$/.test(new URL(productUrl).pathname)) productUrl = "";
        } catch {
          /* keep */
        }
        return { ...r, productUrl, typeKey: typeKey(r.documentType), keys: [...keys], seriesKey, seriesKeys, stemKeys };
      });
}

// Same index built from Milvus (one row per document) for a deploy without the
// crawler mapping file: per profile { docs | null, loading: Promise | null, at }.
const milvusDocIndexes = new Map();
const RAG_MILVUS_URL = new URL("../rochester/pipeline/src/rag/milvus/searchMilvus.js", import.meta.url).href;
const MILVUS_DOC_INDEX_TTL_MS = 6 * 60 * 60 * 1000;

function milvusRowsToMappingRows(list = []) {
  return list.map((d) => ({
    sha256: d.documentId,
    datasheetUrl: d.datasheetUrl,
    productUrl: d.productUrl,
    productName: d.productName,
    series: d.productGeneric || d.productName,
    documentTitle: d.title,
    localPdfStem: d.stem,
    otherPartNumbers: d.documentParts || [],
    source: "milvus",
  }));
}

/** Load (or refresh) the Milvus-built document index for a profile; resolves to its docs. */
export function warmAeDocumentIndex(profile = currentRagProfile()) {
  const cur = milvusDocIndexes.get(profile.id) || { docs: null, loading: null, at: 0 };
  if (cur.loading) return cur.loading;
  if (cur.docs && Date.now() - cur.at < MILVUS_DOC_INDEX_TTL_MS) return Promise.resolve(cur.docs);
  const loading = import(RAG_MILVUS_URL)
    .then(({ listDocumentsMilvus }) => listDocumentsMilvus({ target: profile.milvusTarget }))
    .then((list) => {
      const docs = indexMappingRows(milvusRowsToMappingRows(list));
      milvusDocIndexes.set(profile.id, { docs, loading: null, at: Date.now() });
      console.log(`[${profile.logTag} conversation] document index from Milvus: ${docs.length} documents`);
      return docs;
    })
    .catch((err) => {
      console.warn(`[${profile.logTag} conversation] Milvus document index failed:`, err?.message || err);
      milvusDocIndexes.set(profile.id, { ...cur, loading: null });
      return cur.docs || [];
    });
  milvusDocIndexes.set(profile.id, { ...cur, loading });
  return loading;
}

// AE_DOC_INDEX=milvus: use the Milvus-built index even when the mapping file exists
// (run locally exactly like the deploy).
const forceMilvusIndex = () => /^milvus$/i.test(String(process.env.AE_DOC_INDEX || "").trim());

function milvusDocIndex(profile) {
  const cur = milvusDocIndexes.get(profile.id);
  if (!cur?.docs || Date.now() - (cur.at || 0) >= MILVUS_DOC_INDEX_TTL_MS) warmAeDocumentIndex(profile);
  return cur?.docs || [];
}

/**
 * Documents with the model keys each one covers: from the crawler mapping file when
 * it exists (reloaded when it changes), else from Milvus (warmAeDocumentIndex at start-up).
 */
export function aeDocumentIndex(profile = currentRagProfile()) {
  if (forceMilvusIndex()) return milvusDocIndex(profile);
  const cached = docIndexes.get(profile.id) || { docs: null, mtime: 0 };
  let mtime = 0;
  try {
    mtime = fs.statSync(profile.mappingPath).mtimeMs;
  } catch {
    return cached.docs || milvusDocIndex(profile);
  }
  if (cached.docs && mtime === cached.mtime) return cached.docs;
  let docs = cached.docs;
  try {
    const rows = JSON.parse(fs.readFileSync(profile.mappingPath, "utf8")).mapping || [];
    docs = indexMappingRows(rows);
    docIndexes.set(profile.id, { docs, mtime });
  } catch (err) {
    console.warn(`[${profile.logTag} conversation] mapping unavailable:`, err?.message || err);
    docs = docs || milvusDocIndex(profile);
  }
  return docs;
}

const MODEL_RE = /\b([A-Za-z]{2,8}[- ]?\d{2,5}[A-Za-z0-9]*(?:[-/][A-Za-z0-9]{1,6})*)\b/g;
const NOT_MODEL = /^(iec|en|ul|csa|mil|vita|iso|cispr|fcc|rs|usb|pmbus|awg|ip|class|page|step|rev|release|ver|version)[- ]?\d/i;
// English words before a number ("of 3425L200/60", "is 600") are not model names.
// Parameter names before a value ("Voltage 440", "Capacitance 10") are not model names either.
const NOT_MODEL_WORD = /^(of|is|for|the|and|to|in|on|at|with|vs|or|from|than|about|under|over|between|by|per|its|it|a|an|has|have|are|was|be|up|max|min|typ|voltage|volts?|current|capacitance|tolerance|power|rating|rated|resistance|temperature|temp|frequency|energy|inductance|input|output|value|quantity|qty)\s+\d/i;

/** Model / series tokens in a text: "CSV2000BP-3", "LCM 300", "MINT1275". */
export function aeModelMentions(text = "", { strictSpaced = false } = {}) {
  const out = [];
  const at = new Map();
  for (const m of String(text).matchAll(MODEL_RE)) {
    const raw = m[1].trim();
    if (NOT_MODEL.test(raw) || NOT_MODEL_WORD.test(raw)) continue;
    // Assistant prose: "fits 12-24 V", "uses 6" are words + values. A spaced model
    // name there is written with a capital ("LCM 300", "Trek 20/20C").
    // Non-AE catalogues have no spaced model names: "covers 45", "link 60" are prose.
    if ((strictSpaced || currentRagProfile().id !== "ae") && /^[a-z]+\s/.test(raw)) continue;
    if (!out.includes(raw)) {
      out.push(raw);
      at.set(raw, m.index);
    }
  }
  // Littelfuse part numbers the generic pattern misses: one letter + digits
  // ("M0280S/R#200", "Q6012LH5", "T0340VB45G") and digit-led parts with a code
  // after the letter ("3425L200/60", "1812L110"). "2000V" / "600W" are values, not parts.
  if (currentRagProfile().id === "littelfuse") {
    const LF_PART = /(?<![A-Za-z0-9])([A-Z]\d{3,5}[A-Z0-9]*(?:[/#-][A-Z0-9]{1,6})*|\d{3,5}[A-Z]+\d[A-Z0-9]*(?:[/#-][A-Z0-9]{1,6})*)(?![A-Za-z0-9])/g;
    for (const m of String(text).matchAll(LF_PART)) {
      const raw = m[1];
      // "SAE J560", "ISO 7638", "DIN 72570": standard numbers, not parts.
      if (/\b(?:SAE|ISO|DIN|IEC|EN|UL|CSA|ANSI|ASTM|NEMA|MIL|JIS|JASO|IP)[\s-]*$/i.test(String(text).slice(Math.max(0, m.index - 6), m.index))) continue;
      if (!out.some((o) => keyOf(o) === keyOf(raw) || keyOf(o).includes(keyOf(raw)))) {
        out.push(raw);
        at.set(raw, m.index);
      }
    }
  }
  // Digit-less catalogue series written in capitals ("CSR", "RMCF", "RV") —
  // only for profiles whose mapping lists them (SEI); AE / Miller unchanged.
  const series = catalogueSeriesKeys();
  const lf = currentRagProfile().id === "littelfuse";
  if (series.size) {
    // Littelfuse product names without digits are often long and hyphenated
    // ("HD-BATTERY-COMBINER", "hd-battery-combiner"); SEI keeps short capitals.
    const SERIES_RE = lf ? /\b(?:[A-Z][A-Z-]{1,39}|[A-Za-z]{2,}(?:-[A-Za-z]{2,}){1,5})\b/g : /\b[A-Z][A-Z-]{1,9}\b/g;
    for (const m of String(text).matchAll(SERIES_RE)) {
      const raw = m[0];
      if (series.has(keyOf(raw)) && !out.some((o) => keyOf(o).startsWith(keyOf(raw)))) {
        out.push(raw);
        at.set(raw, m.index);
      }
    }
  }
  // Littelfuse: text order, so "this part" resolves to the first product named.
  if (lf) out.sort((a, b) => (at.get(a) ?? 0) - (at.get(b) ?? 0));
  return out;
}

const seriesKeyCache = new Map();
function catalogueSeriesKeys(profile = currentRagProfile()) {
  const docs = aeDocumentIndex(profile);
  const hit = seriesKeyCache.get(profile.id);
  if (hit && hit.docs === docs) return hit.keys;
  const keys = new Set(docs.flatMap((d) => d.seriesKeys || []));
  seriesKeyCache.set(profile.id, { docs, keys });
  return keys;
}

/**
 * Documents for a model: the mapping rows whose model key is the LONGEST prefix
 * of the asked model (CSV2000BP-3 → "csv2000", not "csv1300"), or that start
 * with the asked series ("LCM300" → "lcm300"). Exact series names match too.
 */
export function aeDocumentsForModel(model = "") {
  const want = keyOf(model);
  // 2 characters only for an exact catalogue series ("RV", "TR"); scored below.
  if (want.length < 2) return { match: "", docs: [] };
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
    for (const sk of d.seriesKeys || []) {
      const own = d.stemKeys?.has(sk) ? 1 : 0;
      if (sk === want) score = Math.max(score, sk.length + 100 + own);
      // "rmcf0603" → series "rmcf"; "csr1206" → "csr" (longest series prefix wins: "rmcp" vs "rm").
      else if (want.startsWith(sk) && /^\d/.test(want.slice(sk.length))) score = Math.max(score, sk.length + 10 + own);
    }
    if (score >= 4) {
      scored.push({ d, score });
      best = Math.max(best, score);
    }
  }
  // No model-key match: names with spaces / slashes ("Impac IGA 140/23") or document
  // titles ("TRN AC-DC ORV3 Power System", "AC/DC Modular Designer Manual") — match the
  // series name or document title text; a title match brings the whole series' documents.
  if (!scored.length && want.length >= 5) {
    const strip = (s) => keyOf(String(s || "").replace(/\b(?:series|pyrometers?|products?|family|data\s*sheet|datasheet)\b/gi, ""));
    const docs = aeDocumentIndex();
    let top = 0;
    const named = [];
    for (const d of docs) {
      const s = strip(d.seriesTitle || d.series);
      const t = strip(d.documentTitle);
      let sc = 0;
      if (s === want || t === want) sc = 3;
      else if (s.endsWith(want) || t.startsWith(want) || s.startsWith(want)) sc = 2;
      else if (s.includes(want) || t.includes(want)) sc = 1;
      if (sc) {
        named.push({ d, sc });
        top = Math.max(top, sc);
      }
    }
    const best2 = named.filter((x) => x.sc === top).map((x) => x.d);
    const seriesSet = new Set(best2.map((d) => d.series));
    if (best2.length && seriesSet.size <= 3) {
      for (const d of docs) if (seriesSet.has(d.series)) scored.push({ d, score: 4 });
      best = 4;
    }
  }
  const hits = scored.filter((s) => s.score === best).map((s) => s.d);
  const seen = new Set();
  const unique = hits.filter((d) => (seen.has(d.datasheetUrl) ? false : (seen.add(d.datasheetUrl), true)));
  unique.sort((a, b) => TYPE_ORDER.indexOf(a.typeKey) - TYPE_ORDER.indexOf(b.typeKey) || String(a.documentTitle).localeCompare(String(b.documentTitle)));
  return { match: model, docs: unique };
}

const DOC_WORD_RE =
  /\b(data\s?-?sheets?|pdfs?|evidence|proof|source|documents?|documentation|manuals?|technical\s+reference(?:\s+notes?)?|trn|app(?:lication)?\s+notes?|brochures?|user\s+guide|guide|download|links?(?=\s+(?:to|for|of)\b)|links?\s*\??$)\b/i;
const ASK_RE =
  /\b(give|share|send|provide|show|attach|link|get|need|want|download|where|can\s+i\s+(?:get|find|see)|do\s+you\s+have|is\s+there)\b/i;
// A spec question that merely mentions the datasheet goes to RAG ("what does the datasheet say about ripple").
const SPEC_RE =
  /\b(voltage|current|power|efficiency|ripple|noise|temperature|isolation|leakage|dimension|weight|pin(?:out)?s?|connector|mtbf|derating|protection|ovp|ocp|rating|gain|p1db|psat|oip3|ip3|nf|return\s+loss|vswr|insertion\s+loss|attenuation|phase|frequency|bandwidth|spec(?:ification)?s?\s+(?:of|for)|what\s+is|how\s+(?:much|many|does)|compare|difference)\b/i;

// Questions ABOUT documents ("what documentation is available for X", "what does the X
// datasheet cover", "what information is in the Y manual", "what does the app note say
// about …") need the documents' content — RAG, not the bare link reply.
const DOC_CONTENT_RE =
  /\bwhat\s+(?:kind\s+of\s+|type\s+of\s+)?(?:documentation|documents?|information|info|manuals?|resources?|literature)\b|\bwhat\s+(?:does|do|did)\b[^?]{0,80}\b(?:cover|say|contain|include|describe|explain|state|tell)\b|\bwhat(?:'s|\s+is|\s+are)\s+in\b|\b(?:summari[sz]e|overview\s+of|contents?\s+of|table\s+of\s+contents)\b|\b(?:documentation|documents?|manuals?)\s+(?:is|are)?\s*(?:available|exist)|\bwhich\s+(?:documents?|sections?|manuals?)\b/i;
export function isAeDocumentContentQuestion(text = "") {
  return DOC_CONTENT_RE.test(String(text || ""));
}

export function isAeDocumentRequest(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 220) return false;
  if (!DOC_WORD_RE.test(q)) return false;
  if (isAeDocumentContentQuestion(q)) return false;
  if (SPEC_RE.test(q)) return false;
  return ASK_RE.test(q) || q.split(/\s+/).length <= 6;
}

/** Most recent model named in the thread (current turn first, then earlier user, then assistant turns). */
const messageText = (m) =>
  typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.map((c) => c?.text || "").join(" ") : "";

/**
 * Most recent model named in the thread (current turn first, then earlier user, then assistant turns).
 * accept(model): optional check (e.g. "has indexed documents"); the first accepted
 * mention wins, else the first mention found.
 */
export function resolveThreadModel(userQuery = "", messages = [], { accept = null } = {}) {
  const candidates = [...aeModelMentions(userQuery)];
  if (candidates.length && !accept) return candidates[0];
  const prior = Array.isArray(messages) ? messages.slice(0, -1) : [];
  for (const role of ["user", "assistant"]) {
    for (let i = prior.length - 1; i >= 0; i--) {
      const m = prior[i];
      if (m?.role !== role) continue;
      const found = aeModelMentions(messageText(m).replace(/\n(?:#{1,3}\s*)?(?:Official sources|Related questions|Sources)\s*\n[\s\S]*$/i, ""), {
        strictSpaced: role === "assistant",
      });
      if (!accept && found.length) return found[0];
      candidates.push(...found);
    }
  }
  if (accept) return candidates.find((c) => accept(c)) || candidates[0] || "";
  return "";
}

/** Datasheet links listed under "Official sources" in the last assistant answer. */
function lastAnswerSourceLinks(messages = []) {
  const prior = Array.isArray(messages) ? messages.slice(0, -1) : [];
  for (let i = prior.length - 1; i >= 0; i--) {
    if (prior[i]?.role !== "assistant") continue;
    const block = (messageText(prior[i]).match(/\n(?:#{1,3}\s*)?Official sources\s*\n([\s\S]*)$/i) || [])[1] || "";
    const links = [];
    for (const m of block.matchAll(/\[([^\]]+?)\]\((https?:\/\/[^)\s]+)\)/g)) {
      const url = m[2].replace(/#page=\d+$/, "");
      if (!links.some((l) => l.url === url)) links.push({ label: m[1], url });
    }
    return links;
  }
  return [];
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
  const P = currentRagProfile();
  const lf = P.id === "littelfuse";
  // Littelfuse: skip thread mentions without an indexed document ("SAE J560" in prose)
  // and, for "this part", fall back to the previous answer's cited datasheets.
  const model =
    String(modelOverride || "").trim() ||
    resolveThreadModel(userQuery, messages, lf ? { accept: (m) => aeDocumentsForModel(m).docs.length > 0 } : {});
  if (lf && !String(modelOverride || "").trim() && !aeModelMentions(userQuery).length && (!model || !aeDocumentsForModel(model).docs.length)) {
    // Only the sources whose product the answer body actually talks about
    // ("7-POLE-TRACTOR-TRAILER-CONNECTORS" for "7-Pole Tractor Trailer Connectors"),
    // not every retrieved document listed under Official sources.
    let links = lastAnswerSourceLinks(messages);
    const prevBody = (() => {
      const prior = Array.isArray(messages) ? messages.slice(0, -1) : [];
      for (let i = prior.length - 1; i >= 0; i--) if (prior[i]?.role === "assistant") return messageText(prior[i]).replace(/\n(?:#{1,3}\s*)?Official sources\s*\n[\s\S]*$/i, "").toLowerCase();
      return "";
    })();
    const talkedAbout = links.filter((l) => {
      const words = (l.label.replace(/\s*datasheet.*$/i, "").toLowerCase().match(/[a-z]{4,}/g) || []).filter((w) => w !== "series");
      return words.length > 0 && words.filter((w) => prevBody.includes(w)).length / words.length >= 0.99;
    });
    if (talkedAbout.length) links = talkedAbout;
    links = links.slice(0, 6);
    if (links.length) {
      return [
        `These are the official ${P.brand} datasheets my previous answer was based on:`,
        "",
        ...links.map((l) => `- [${l.label}](${mdUrl(l.url)})`),
        "",
        `Tell me the exact part or series if you need one specific datasheet.`,
      ].join("\n");
    }
  }
  if (!model) {
    return (
      `Which ${P.brand} model do you need the documentation for? ` +
      `Send the model or series name (for example ${P.exampleModelsLong}) and I will share the official datasheet and related documents.`
    );
  }
  const { docs: found } = aeDocumentsForModel(model);
  if (!found.length) {
    return (
      `I could not find an official ${P.brand} document for **${model}** in the indexed library. ` +
      `Please check the model name, or open the product search on [${P.domain}](${P.siteUrl}).`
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
    out.push(`${P.brand} does not publish a ${asked} for **${model}**${seriesNote} in the documents I have indexed. These official documents are available:`);
  } else {
    out.push(`Here is the official ${P.brand} ${whatLabel} for **${model}**${seriesNote}:`);
  }
  out.push("");
  out.push(...shown.map(line));
  if (product) out.push(`- [${series} ${P.productPageLabel}](${mdUrl(product)})`);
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
  /\b(voltage|current|power|watt|efficien|ripple|spec|datasheet|pin|connector|fault|error|alarm|led|temperature|isolation|output|input|compare|series|model|supply|module|gain|noise|frequency|ghz|mhz|amplifier|mmic|lna|switch|attenuator|mixer|filter|phase)\b/i;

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

// Reply texts per RAG profile (brand, product scope, example models).
const farewellReply = (P = currentRagProfile()) => `No problem! If you need anything about ${P.brand} products later, just ask.`;
const outOfScopeReply = (P = currentRagProfile()) =>
  `I can only help with ${P.brand} products and technical support: specifications, datasheets, pinouts, comparisons and troubleshooting for ${P.shortBrand} ${P.productScope}. What would you like to know about them?`;
export const AE_FAREWELL_REPLY = farewellReply();
export const AE_OUT_OF_SCOPE_REPLY = outOfScopeReply();
export function aeClarificationReply(question = "") {
  const q = String(question || "").trim();
  const P = currentRagProfile();
  return q || `Which ${P.brand} model or series is this about? Please share the model name (for example ${P.exampleModels}).`;
}

const greetingReply = (P = currentRagProfile()) =>
  `Hi! I'm the ${P.brand} technical assistant. Ask me about any ${P.brand} product: specifications, ordering codes, pinouts, compliance or datasheets. ` +
  `For example: ${P.exampleQuestions}.`;
const thanksReply = (P = currentRagProfile()) => `You're welcome! Let me know if you need anything else about ${P.brand} products.`;
const smallTalkReply = (P = currentRagProfile()) => `I'm here to help with ${P.brand} products: ${P.productScope}. What would you like to know?`;

/**
 * @returns {{ kind: "greeting"|"acknowledgement"|"small_talk"|"document_request"|"none", reply?: string, skipRetrieval: boolean }}
 */
// Littelfuse research questions about documentation ("What documentation — datasheet,
// application note, or selection guide — should I consult…", "Which resources explain
// coordination…") are not "send me the datasheet": the link reply named a part from the
// previous answer (IX4351NE gate driver for an HV fuse question). Unless the question
// names a part, they go to RAG.
const RESOURCE_QUESTION_RE =
  /\b(?:documentation|resources?|application\s+notes?|app\s+notes?|white\s*papers?|technical\s+(?:papers?|documents?)|selection\s+(?:guides?|tools?)|guides?|catalogs?|catalogues?|pages|3d\s+models?|tools)\b/i;
function isLfResourceQuestion(q = "") {
  return currentRagProfile().id === "littelfuse" && RESOURCE_QUESTION_RE.test(String(q)) && !aeModelMentions(String(q)).length;
}

// Short confirmations ("yes", "ok", "haan", "both", "yes please") …
const AFFIRMATION_RE =
  /^(?:(?:yes|yeah|yea|yep|yup|ya|ok(?:ay)?|k|sure|haan?|ha|ji|han|correct|right|exactly|both|all|both of them|all of them|the first(?: one)?|first(?: one)?|please(?: do)?|go ahead|do it|tell me|yes please|sure thing|of course)\b[\s,.!]*){1,4}$/i;

/**
 * "yes" / "ok" right after the assistant asked a clarifying question is the answer to
 * that question, not a thank-you: "What hours does support run (24x5)?" → "Are you
 * asking about AE's hours or what 24x5 means?" → "yes" got "You're welcome!".
 * Returns the question the user originally asked (to answer in full), else "".
 */
export function questionConfirmedByAffirmation(userQuery = "", messages = []) {
  const q = String(userQuery || "").trim();
  if (!q || q.length > 40 || !AFFIRMATION_RE.test(q)) return "";
  const prior = Array.isArray(messages) ? messages.slice(0, -1) : [];
  let i = prior.length - 1;
  while (i >= 0 && prior[i]?.role !== "assistant") i--;
  if (i < 0) return "";
  const asked = messageText(prior[i]).trim();
  // a clarifying question: short, ends with "?" (sources / related-question blocks excluded)
  const body = asked.replace(/\n#{1,3}\s*(?:Official sources|Sources|Related questions)[\s\S]*$/i, "").trim();
  if (!body || body.length > 600 || !/\?\s*$/.test(body)) return "";
  for (let j = i - 1; j >= 0; j--) {
    if (prior[j]?.role === "user") {
      const prev = messageText(prior[j]).trim();
      return prev && !AFFIRMATION_RE.test(prev) ? prev : "";
    }
  }
  return "";
}

export function classifyAeUserTurn(userQuery = "", messages = []) {
  const q = String(userQuery || "").trim();
  if (isConversationalGreeting(q)) return { kind: "greeting", reply: greetingReply(), skipRetrieval: true };
  if (isAeFarewellOrDismissal(q)) return { kind: "farewell", reply: farewellReply(), skipRetrieval: true };
  if (isPureConversationalAcknowledgement(q)) return { kind: "acknowledgement", reply: thanksReply(), skipRetrieval: true };
  if (isObviousOutOfScope(q)) return { kind: "out_of_scope", reply: outOfScopeReply(), skipRetrieval: true };
  if (isAeDocumentRequest(q) && !isLfResourceQuestion(q)) return { kind: "document_request", reply: buildAeDocumentAnswer(q, messages), skipRetrieval: true };
  if (isConversationalSmallTalk(q)) return { kind: "small_talk", reply: smallTalkReply(), skipRetrieval: true };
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
        reply: /\b(no|bye|leave|don'?t|dont|nothing|done|enough|stop|later)\b/i.test(userQuery) ? farewellReply() : smallTalkReply(),
      };
    case "out_of_scope":
      return { kind: "out_of_scope", reply: outOfScopeReply() };
    case "clarification_needed":
      // Only when nothing in the turn or thread names a product.
      if (intent.products?.length || resolveThreadModel(userQuery, messages)) return null;
      // Never two clarifying questions in a row ("relay for motor protection" asked
      // back three times): after one, answer from the sources.
      {
        const prior = Array.isArray(messages) ? messages.slice(0, -1) : [];
        const lastBot = [...prior].reverse().find((m) => m?.role === "assistant");
        const lastText = messageText(lastBot).trim();
        if (lastText && lastText.length < 400 && /\?\s*$/.test(lastText)) return null;
      }
      return { kind: "clarification", reply: aeClarificationReply(intent.clarificationQuestion) };
    case "datasheet":
      // Only an actual document request ("datasheet / PDF / manual …") gets the link reply;
      // "which LNA covers 45–90 GHz" classified as datasheet goes to RAG instead.
      if (!DOC_WORD_RE.test(String(userQuery || ""))) return null;
      if (isLfResourceQuestion(userQuery)) return null;
      if (isAeDocumentContentQuestion(userQuery)) return null;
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
  const P = currentRagProfile();
  const why = timedOut
    ? "The documentation search did not respond in time"
    : `I could not find this in the indexed ${P.brand} documentation`;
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
    if (product) out.push(`- [${found[0].series} ${P.productPageLabel}](${mdUrl(product)})`);
  }
  return out.join("\n");
}
