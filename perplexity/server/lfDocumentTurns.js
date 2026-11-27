/**
 * Littelfuse document turns: "give me the datasheet(s) of …", "datasheets of all
 * the parts above", "is this the correct datasheet?".
 *
 * The shared AE path matched model names by prefix (V271BA60 → the "V2" tactile
 * switch series). Here every part is resolved by its exact part number in the
 * indexed chunk text (Milvus infix LIKE + token boundary), then by an exact
 * catalogue key, then by a Littelfuse series prefix — and each answer says WHERE
 * the part is printed. Verification questions get a Yes / No verdict.
 */
import { aeCatalogSeries } from "./aeMilvusRag.js";
import { aeDocumentIndex, aeModelMentions, isAeDocumentRequest } from "./aeConversation.js";
import { currentRagProfile } from "./ragProfile.js";

const RAG_MILVUS_URL = new URL("../../rochester-product-discovery/src/rag/milvus/searchMilvus.js", import.meta.url).href;
let modPromise = null;
const milvusModule = () => (modPromise ||= import(RAG_MILVUS_URL));

const keyOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const baseUrl = (u) => String(u || "").replace(/#.*$/, "").trim();
const mdUrl = (u) => String(u || "").replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20");

const VERIFY_RE =
  /\b(?:is|are|was|were)\s+(?:this|these|that|those|it|they|the\s+\w+)\b[^?\n]{0,60}\b(?:correct|right|valid|accurate|wrong|proper|matching)\b|\b(?:correct|right|wrong)\s*\?+\s*$|\bare\s+you\s+sure\b|\b(?:sahi|galat|thik|theek)\b|\b(?:confirm|verify|double[-\s]?check)\b/i;
const MULTI_RE = /\b(?:all|al|each|every|these|those|both|above)\b[^?\n]{0,40}\b(?:parts?|products?|series|datasheets?|suggest\w*|recommend\w*|mention\w*)\b|\bdatasheets\b|\bparts\b/i;
const DOC_LIST_ANSWER_RE = /^(?:\*\*(?:yes|no|partly)\*\*|here (?:is|are) the official|these are the official)/i;

const messageText = (m) =>
  typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.map((c) => c?.text || "").join(" ") : "";
const withoutSources = (t) => String(t || "").replace(/\n(?:#{1,3}\s*)?(?:Official sources|Related questions|Sources)\s*\n[\s\S]*$/i, "");

function lastAssistant(messages = []) {
  const prior = Array.isArray(messages) ? messages.slice(0, -1) : [];
  for (let i = prior.length - 1; i >= 0; i--) if (prior[i]?.role === "assistant") return messageText(prior[i]);
  return "";
}

// Any part-number-like token: letters AND digits, 5+ chars ("V20E275P", "V07X275E",
// "TMOV20RP275E"). Values with units and standards are not parts.
const PART_TOKEN_RE = /(?<![A-Za-z0-9.])(?=[A-Za-z0-9.\-/#]*\d)(?=[A-Za-z0-9.\-/#]*[A-Za-z])[A-Za-z0-9](?:[A-Za-z0-9\-/#]|\.(?=[A-Za-z0-9])){4,24}(?![A-Za-z0-9])/g;
const VALUE_TOKEN_RE = /^\d+(?:\.\d+)?(?:v|vac|vdc|vrms|kv|mv|a|ma|ka|w|kw|hz|khz|mhz|uf|nf|pf|mm|cm|ms|us|ns|j|kj|ohm|mohm|kohm|°c|c|pcs|x\d+)$/i;
const STANDARD_TOKEN_RE = /^(?:ip|iec|en|ul|csa|mil|iso|sae|din|ansi|rohs|reach|aec|jesd|vde|tuv|nema|ieee|uk|ca)[-\s]?\d/i;

/**
 * Part / series names in a text, in text order: catalogue mentions (incl.
 * digit-less series names) plus generic part-number tokens (flag generic=true;
 * the caller drops generic ones that resolve to no datasheet).
 */
function partsIn(text = "", { strictSpaced = false, upperOnly = false } = {}) {
  // Link targets carry asset GUIDs ("bd475732-1071-4352-b8aa") — not parts.
  const t = String(text).replace(/\]\([^)]*\)/g, "]").replace(/https?:\/\/\S+/g, " ");
  const found = [];
  const add = (raw, at, generic) => {
    const name = raw.replace(/\s+/g, "");
    const k = keyOf(name);
    if (k.length < 3) return;
    const same = found.find((o) => keyOf(o.name) === k);
    if (same) {
      same.generic = same.generic && generic;
      return;
    }
    found.push({ name, at, generic });
  };
  for (const m of aeModelMentions(t, { strictSpaced })) {
    // "Matches 275", "Voltage 440": a spaced mention with lower-case letters is prose.
    if (/\s/.test(m) && /[a-z]/.test(m)) continue;
    add(m, Math.max(0, t.indexOf(m)), false);
  }
  for (const m of t.matchAll(PART_TOKEN_RE)) {
    const raw = m[0].replace(/[-/#]+$/, "");
    if (VALUE_TOKEN_RE.test(raw) || STANDARD_TOKEN_RE.test(raw)) continue;
    // Part numbers have 2+ digits ("V20E275P"); in assistant prose they are written
    // in capitals — "7-Pole", "12V-24V" are words / values, not parts.
    if ((raw.match(/\d/g) || []).length < 2) continue;
    if (upperOnly && /[a-z]/.test(raw)) continue;
    // "12V-24V", "12V/24V", "1-6", "50/60HZ": values joined by - or /
    if (/^(?:\d+(?:\.\d+)?(?:v|vac|vdc|a|ma|w|hz|khz|uf|mm|j|c)?[-/])+\d+(?:\.\d+)?(?:v|vac|vdc|a|ma|w|hz|khz|uf|mm|j|c)?$/i.test(raw)) continue;
    // a part number inside a longer mention ("V271" inside "V271BA60") is not separate
    if (found.some((o) => keyOf(o.name).includes(keyOf(raw)) && keyOf(o.name) !== keyOf(raw))) continue;
    add(raw, m.index, true);
  }
  // drop mentions that are a prefix of a longer found part ("V271" vs "V271BA60")
  const kept = found.filter((o) => !found.some((x) => x !== o && keyOf(x.name).startsWith(keyOf(o.name)) && keyOf(x.name) !== keyOf(o.name)));
  return kept.sort((a, b) => a.at - b.at);
}

function linksIn(text = "") {
  const links = [];
  for (const m of String(text).matchAll(/\[([^\]]+?)\]\((https?:\/\/[^)\s]+)\)/g)) {
    const url = baseUrl(m[2]);
    if (!links.some((l) => l.url === url)) links.push({ label: m[1], url });
  }
  return links;
}

function docIndexes() {
  const docs = aeDocumentIndex();
  const bySha = new Map();
  const byKey = new Map();
  for (const d of docs) {
    if (d.sha256) bySha.set(d.sha256, d);
    const keys = new Set([...(d.keys || []), d.seriesKey, ...(d.seriesKeys || []), ...(d.otherPartNumbers || []).map(keyOf)]);
    for (const k of keys) {
      if (!k || k.length < 3) continue;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(d);
    }
  }
  return { bySha, byKey };
}

const docLabel = (d) => d.documentTitle || `${d.series || d.productName || "Littelfuse"} datasheet`;

/**
 * Datasheets for one part: [{ doc, pages, how }] — how = "printed" (the exact
 * part number is in the PDF text), "catalogue" (mapping key), "series" (prefix).
 */
export async function resolveLittelfusePartDocs(part = "") {
  const P = currentRagProfile();
  const { bySha, byKey } = docIndexes();
  const out = [];
  try {
    const { findPartTextHitsMilvus } = await milvusModule();
    const hits = await findPartTextHitsMilvus(part, { target: P.milvusTarget });
    for (const h of hits.slice(0, 3)) {
      // Mapping file is optional (not shipped on deploy): the chunk carries the PDF URL.
      const doc =
        bySha.get(h.documentId) ||
        (h.datasheetUrl
          ? { datasheetUrl: h.datasheetUrl, series: h.productName || "", productName: h.productName || "", sha256: h.documentId }
          : null);
      if (doc && !out.some((o) => o.doc.datasheetUrl === doc.datasheetUrl)) out.push({ doc, pages: h.pages, how: "printed" });
    }
  } catch (err) {
    console.warn("[Littelfuse docs] part text lookup failed:", err?.message || err);
  }
  if (out.length) return out;
  for (const doc of byKey.get(keyOf(part)) || []) {
    if (!out.some((o) => o.doc.datasheetUrl === doc.datasheetUrl)) out.push({ doc, pages: [], how: "catalogue" });
  }
  if (out.length) return out.slice(0, 3);
  const series = aeCatalogSeries(part);
  if (series && keyOf(series) !== keyOf(part)) {
    for (const doc of byKey.get(keyOf(series)) || []) {
      if (!out.some((o) => o.doc.datasheetUrl === doc.datasheetUrl)) out.push({ doc, pages: [], how: "series", series });
    }
  }
  return out.slice(0, 3);
}

function pagesNote(r, part) {
  if (r.how === "printed") return r.pages.length ? `${part} is listed on p. ${r.pages.join(", ")}` : `${part} is listed in this datasheet`;
  if (r.how === "series") return `${r.series} series datasheet (the exact part number is not printed in it)`;
  return "catalogue datasheet for this series";
}

function docLine(part, r) {
  const page = r.how === "printed" && r.pages[0] ? `#page=${r.pages[0]}` : "";
  return `- **${part}** — [${docLabel(r.doc)} (PDF)](${mdUrl(baseUrl(r.doc.datasheetUrl) + page)}) — ${pagesNote(r, part)}`;
}

/**
 * Direct reply for a Littelfuse document / verification turn, or null when the
 * turn is not one (or names nothing we can resolve) — the caller then continues
 * with the normal path.
 */
export async function answerLittelfuseDocumentTurn({ userQuery = "", messages = [], intent = null } = {}) {
  if (currentRagProfile().id !== "littelfuse") return null;
  const q = String(userQuery || "").trim();
  const prev = lastAssistant(messages);
  const prevLinks = linksIn(prev);
  const mentionsDoc = /\b(?:data\s?-?sheets?|pdfs?|links?|documents?)\b/i.test(q);
  const verify = VERIFY_RE.test(q) && prev && prevLinks.length > 0 && (mentionsDoc || DOC_LIST_ANSWER_RE.test(prev.trim()));
  const docReq = !verify && (intent?.intent === "datasheet" || isAeDocumentRequest(q) || (mentionsDoc && MULTI_RE.test(q)));
  if (!verify && !docReq) return null;
  // "What documentation should I consult…", "Which resources explain coordination…",
  // "What selection tools / 3D models…", "Which pages or datasheets would you use to
  // verify…" are research questions, not "send me the datasheet" — the shortcut gave
  // one link labelled with the wrong part (LFT60 holder for JLLS). Only a question
  // that names a part number keeps the shortcut.
  if (
    !verify &&
    /\b(?:documentation|resources?|application\s+notes?|app\s+notes?|white\s*papers?|technical\s+(?:papers?|documents?)|selection\s+(?:guides?|tools?)|guides?|catalogs?|catalogues?|pages|3d\s+models?|tools)\b/i.test(q) &&
    !partsIn(q).length
  ) {
    return null;
  }

  const multi = MULTI_RE.test(q);
  let cands = partsIn(q);
  let fromThread = false;
  if (!cands.length) {
    cands = partsIn(withoutSources(prev), { strictSpaced: true, upperOnly: true }).slice(0, 12);
    if (!cands.length && intent?.products?.length) cands = intent.products.map((name) => ({ name, generic: false }));
    fromThread = cands.length > 0;
  }
  if (!cands.length) return null;

  let resolved = [];
  for (const c of cands) resolved.push({ part: c.name, generic: c.generic, docs: await resolveLittelfusePartDocs(c.name) });
  // generic tokens ("8/20US", "AEC-Q200") that no datasheet prints are not parts
  resolved = resolved.filter((r) => r.docs.length || !r.generic);
  if (!resolved.length) resolved = [{ part: cands[0].name, generic: false, docs: [] }];
  // Same datasheet under two URLs (old + new asset link): one per title.
  for (const r of resolved) {
    const seen = new Set();
    r.docs = r.docs.filter((d) => (seen.has(docLabel(d.doc)) ? false : (seen.add(docLabel(d.doc)), true)));
  }
  // A bare series name ("XTREME") whose datasheet is already listed for a part number is not a separate entry.
  if (resolved.length > 1) {
    const partUrls = new Set(resolved.filter((r) => /\d/.test(r.part)).flatMap((r) => r.docs.map((d) => docLabel(d.doc))));
    resolved = resolved.filter((r) => /\d/.test(r.part) || !r.docs.some((d) => partUrls.has(docLabel(d.doc))));
    // "SM10" next to "V275SM10" (same datasheet): the series name is not a separate part.
    resolved = resolved.filter(
      (r) => !resolved.some((o) => o !== r && keyOf(o.part).includes(keyOf(r.part)) && keyOf(o.part) !== keyOf(r.part) && o.docs.some((d) => r.docs.some((x) => docLabel(x.doc) === docLabel(d.doc))))
    );
  }
  // "this part" from the thread → the first product of the previous answer that has a datasheet
  if (fromThread && !verify && !multi) resolved = [resolved.find((r) => r.docs.length) || resolved[0]];
  const parts = resolved.map((r) => r.part);

  if (verify) {
    const given = new Set(prevLinks.map((l) => l.url));
    const lines = [];
    let yes = 0;
    let no = 0;
    for (const { part, docs } of resolved) {
      const ok = docs.find((r) => given.has(baseUrl(r.doc.datasheetUrl)));
      const wrongLink = prevLinks.find((l) => !docs.some((r) => baseUrl(r.doc.datasheetUrl) === l.url));
      if (ok) {
        yes += 1;
        lines.push(`- **${part}** — correct: ${pagesNote(ok, part)} of the [${docLabel(ok.doc)} (PDF)](${mdUrl(baseUrl(ok.doc.datasheetUrl))}).`);
      } else if (docs.length) {
        no += 1;
        lines.push(
          `- **${part}** — not correct${wrongLink ? `: the link I gave ([${wrongLink.label}](${mdUrl(wrongLink.url)})) does not list ${part}` : ""}. ` +
            `The correct datasheet is [${docLabel(docs[0].doc)} (PDF)](${mdUrl(baseUrl(docs[0].doc.datasheetUrl) + (docs[0].pages[0] ? `#page=${docs[0].pages[0]}` : ""))}) — ${pagesNote(docs[0], part)}.`
        );
      } else {
        no += 1;
        lines.push(`- **${part}** — I cannot confirm it: ${part} is not printed in any indexed Littelfuse datasheet, so the earlier link should not be relied on.`);
      }
    }
    const verdict = no === 0 ? "**Yes.**" : yes === 0 ? "**No.**" : "**Partly.**";
    const head =
      no === 0
        ? `${verdict} I checked the datasheet text: every part below is printed in the datasheet I linked.`
        : `${verdict} I checked each part number against the datasheet text — ${no === 1 && resolved.length === 1 ? "the link I gave was wrong" : `${no} of ${resolved.length} links were wrong`}. Here is the corrected list:`;
    return { kind: "document_verify", reply: [head, "", ...lines].join("\n") };
  }

  const lines = [];
  const missing = [];
  for (const { part, docs } of resolved) {
    if (!docs.length) {
      missing.push(part);
      continue;
    }
    for (const r of docs.slice(0, 2)) lines.push(docLine(part, r));
  }
  if (!lines.length) {
    return {
      kind: "document_request",
      reply:
        `I could not find ${parts.map((p) => `**${p}**`).join(", ")} in the indexed Littelfuse datasheets, so I will not link a document that may be wrong. ` +
        `Please check the part number, or search on [littelfuse.com](https://www.littelfuse.com/).`,
    };
  }
  const head =
    parts.length > 1
      ? `Here are the official Littelfuse datasheets${fromThread ? " for the parts in my previous answer" : ""} — I checked that each part number is printed in the linked PDF:`
      : `Here is the official Littelfuse datasheet for **${parts[0]}**:`;
  const out = [head, "", ...lines];
  if (missing.length) out.push("", `Not found in the indexed Littelfuse datasheets: ${missing.map((p) => `**${p}**`).join(", ")}.`);
  return { kind: "document_request", reply: out.join("\n") };
}

// Capitalised words that are technology / unit acronyms, not series names.
const NOT_SERIES_WORD = new Set(
  ("TVS ESD EMI EMC PTC NTC MOV MOVS GDT SMD SMT THT PCB AC DC RMS LED IGBT MOSFET MOSFETS SIC GAN IC ICS USB CAN LIN " +
    "SPST SPDT DPDT DPST NO NC IP UL CSA IEC ISO SAE DIN AEC ROHS REACH OEM RF VAC VDC AWG PWM MCU SCR TRIAC FET JFET BJT " +
    "ID VDS VGS RDS ON OFF THE AND FOR WITH MAX MIN TYP HZ KHZ MHZ SOT SOD DO TO QFN DFN SOIC SMA SMB SMC LITTELFUSE IXYS CK " +
    "RAG LLM AI API FAQ PLC ECU BMS BESS EV HEV PHEV PV SPD SPDS UPS HVAC PDU OCPD GFCI AFCI NEC NFPA IEEE ANSI CE UKCA TUV VDE CCC KC PSE EMS ESS DCFC EVSE OBC ADAS MV LV HV FAQ PDF URL").split(" ")
);

// Datasheet parameter symbols with a temperature / index suffix ("ID25", "IC110",
// "VCES", "QG", "TJ150") are specs the user asks about, not series names.
const SPEC_SYMBOL_RE = /^(?:I[DCSFT]M?|IDSS|IGSS|V(?:DS|GS|CE|CES|GE|RRM|DRM|BR|F|Z|DSS)|RDS|Q[GRS]?|P[DT]|T[JC]|E[AS]|TRR|CISS|COSS|CRSS)\d{0,4}$/;

/**
 * "Suggest an LCFE chip EMI filter": LCFE is NOT indexed (only LCFEA is), and the
 * writer described LCFE from LCFEA / unrelated chunks ("0603 = 8.0 mm"). When every
 * series the user names is unknown — no catalogue key and not printed in any
 * datasheet — reply that plainly and point to the closest indexed names.
 */
/**
 * Lookup spellings for a classifier product name: "EV1K series fuses" → EV1K;
 * "HV PDU" → HV-PDU, HVPDU, PDU. Milvus text lookup only takes one token.
 */
const GENERIC_NAME_WORDS =
  /\b(?:series|family|parts?|fuses?|diodes?|arrays?|devices?|modules?|components?|products?|units?|relays?|switch(?:es)?|varistors?|thyristors?|mosfets?|igbts?|sensors?|suppressors?|protectors?|breakers?|holders?|blocks?|chips?|types?|options?)\b/gi;

function nameTokens(name = "") {
  return String(name).replace(GENERIC_NAME_WORDS, " ").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
}

/**
 * A product/series CODE ("LCFE", "EV1K series fuses", "HV PDU", "SP4203"), not a
 * category phrase ("TVS diode arrays", "automotive fuses"). Only codes can be
 * checked against the index as one token — a phrase is never "unknown".
 */
function isCodeLikeName(name = "") {
  const tokens = nameTokens(name);
  if (!tokens.length) return false;
  if (tokens.every((t) => NOT_SERIES_WORD.has(t.toUpperCase()))) return false;
  return tokens.every((t) => /\d/.test(t) || /^[A-Z][A-Z0-9\-/#.+]*$/.test(t));
}

function lookupVariants(name = "") {
  const tokens = nameTokens(name);
  const out = new Set();
  if (tokens.length > 1) {
    out.add(tokens.join("-"));
    out.add(tokens.join(""));
  }
  for (const t of tokens) {
    const w = t.replace(/[^A-Za-z0-9\-/#.+]/g, "");
    if (w.length >= 3 && (/\d/.test(w) || /^[A-Z0-9-]+$/.test(w)) && !NOT_SERIES_WORD.has(w.toUpperCase())) out.add(w);
  }
  return [...out].filter((v) => /^[A-Za-z0-9][A-Za-z0-9\-/#.+]*$/.test(v));
}

export async function answerLittelfuseUnknownSeries({ userQuery = "", intent = null, messages = [] } = {}) {
  if (currentRagProfile().id !== "littelfuse") return null;
  // A follow-up about parts OUR previous answer named ("which of those …") is
  // never "unknown": that answer was built from the indexed datasheets.
  const priorTurns = Array.isArray(messages) ? messages.slice(0, -1) : [];
  const prior = keyOf(priorTurns.filter((m) => m?.role === "assistant").map(messageText).join(" "));
  const q = String(userQuery || "");
  const named = new Set();
  for (const p of intent?.products || []) named.add(String(p).trim());
  for (const m of q.matchAll(/(?<![A-Za-z0-9])([A-Z][A-Z0-9-]{2,11})(?![A-Za-z0-9])/g)) {
    const w = m[1].replace(/-+$/, "");
    if (!NOT_SERIES_WORD.has(w) && !/^\d/.test(w) && !SPEC_SYMBOL_RE.test(w)) named.add(w);
  }
  // "LCFE series" (classifier) and "LCFE" (query) are one name
  const names = [...new Set([...named].map((n) => n.replace(/\s+(?:series|family|parts?)$/i, "").trim()))].filter(
    (n) => keyOf(n).length >= 3 && !NOT_SERIES_WORD.has(n.toUpperCase()) && isCodeLikeName(n)
  );
  if (!names.length) return null;
  const { byKey } = docIndexes();
  const unknown = [];
  for (const n of names) {
    // No mapping-file shortcut here: the mapping is not deployed, so local and
    // deploy must decide from the same evidence — the Milvus chunks.
    const variants = lookupVariants(n);
    if (prior && [n, ...variants].some((v) => keyOf(v).length >= 3 && prior.includes(keyOf(v)))) return null;
    // A name we cannot look up as one token: never claim it is missing.
    if (!variants.length) return null;
    // "Unknown" is decided by the Milvus chunks alone: any spelling printed in an
    // indexed chunk → normal RAG answer. A failed lookup never blocks the answer.
    let printed = true;
    try {
      const { findPartTextHitsMilvus } = await milvusModule();
      printed = false;
      for (const v of variants) {
        if ((await findPartTextHitsMilvus(v, { target: currentRagProfile().milvusTarget })).length) {
          printed = true;
          break;
        }
      }
    } catch (err) {
      printed = true;
      console.warn("[Littelfuse docs] unknown-series check skipped:", err?.message || err);
    }
    if (printed) return null;
    unknown.push(n);
  }
  // closest indexed names: catalogue keys that start with the asked name (LCFE → LCFEA)
  const near = [];
  for (const n of unknown) {
    const k = keyOf(n);
    for (const [key, docs] of byKey) {
      if (key !== k && key.startsWith(k) && key.length <= k.length + 3 && docs[0]?.datasheetUrl && !near.some((x) => x.doc.datasheetUrl === docs[0].datasheetUrl)) {
        near.push({ name: docs[0].series || key.toUpperCase(), doc: docs[0] });
      }
    }
  }
  const list = unknown.map((n) => `**${n}**`).join(", ");
  const out = [
    `${list} ${unknown.length > 1 ? "are" : "is"} not in the Littelfuse datasheets I have indexed, so I can't recommend ${unknown.length > 1 ? "these parts" : "a part"} or quote specifications for ${unknown.length > 1 ? "them" : "it"} without risking a wrong answer.`,
  ];
  if (near.length) {
    out.push("", "Closest indexed Littelfuse documents:");
    for (const x of near.slice(0, 4)) out.push(`- [${docLabel(x.doc)} (PDF)](${mdUrl(baseUrl(x.doc.datasheetUrl))}) — ${x.name}`);
    out.push("", `If one of these is the series you mean, ask again with that name.`);
  } else {
    out.push("", `Please check the series name, or search on [littelfuse.com](https://www.littelfuse.com/).`);
  }
  return { kind: "unknown_series", reply: out.join("\n") };
}
