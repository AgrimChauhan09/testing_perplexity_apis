/**
 * Rochester datasheet retrieval from the Milvus / Zilliz v2 collection
 * (ROCHESTER_RETRIEVAL_MODE=milvus_rag, or the widget's "RAG Milvus" picker).
 *
 * Returns the pack shape the rest of the RAG code expects
 * ({ query, requestedPart, results: hits[] }) so everything downstream —
 * ragHitsToSearchResults, the validator, MPN relationship / PIN LOOKUP notes,
 * datasheet links — works unchanged.
 */
import { extractPartCandidates, normalizePartKey } from "../shared/partNumbers.js";
import {
  annotateMergedPartRows,
  continuationLabels,
  withContinuationLabel,
  fixTableUnits,
  labelTableColumns,
  questionSupplyVoltages,
  singleSupplyRowsContradict,
  tableConditionsByChunk,
  tableSupplyMatch,
  unstackTableRows,
  carryRowConditions,
  markDefaultConditionRows,
  collapseRepeatedHeaderWords,
  flagMinAboveTyp,
  withSupplyMismatchNote,
  withTableConditionText,
} from "./rochesterTableConditions.js";

const RAG_MILVUS_URL = new URL("../../pipeline/src/rag/milvus/searchMilvus.js", import.meta.url).href;

let modPromise = null;
function milvusModule() {
  if (!modPromise) modPromise = import(RAG_MILVUS_URL);
  return modPromise;
}

/** Milvus row → hit object (chunkId, text, page, section, datasheet, documentId, metadata). */
export function milvusRowToHit(r) {
  const leafSection = String(r.section || r.section_path || "").trim();
  return {
    chunkId: r.chunk_id,
    text: r.text || "",
    similarity: typeof r.distance === "number" ? r.distance : null,
    distance: null,
    product: r.product_name || r.product_generic || null,
    series: r.product_generic || null,
    section: leafSection || null,
    page: r.page ?? null,
    datasheet: r.datasheet_url || null,
    documentId: r.document_id || null,
    metadata: {
      // The part this datasheet was verified to document (it may be filed under a sibling MPN).
      verifiedFor: r.verified_for || null,
      documentId: r.document_id || null,
      productName: r.product_name || null,
      productGeneric: r.product_generic || null,
      series: r.product_generic || null,
      manufacturer: r.manufacturer || null,
      manufacturerKey: r.manufacturer_key || null,
      section: leafSection || null,
      sectionPath: r.section_path || null,
      page: r.page ?? null,
      pageEnd: r.page_end ?? null,
      chunkIndex: r.chunk_index ?? null,
      isTable: Boolean(r.is_table),
      contentType: r.content_type || null,
      pipelineVersion: r.pipeline_version || null,
      datasheetUrl: r.datasheet_url || null,
      documentParts: r.document_parts || null,
      retrievalBackend: "milvus",
    },
  };
}

/**
 * Family members that differ from the part in ONE digit, plus the wildcard spellings
 * datasheets use for a family ("87c196nt" → "80c196nt", "83c196nt", "8xc196nt").
 */
export function digitFamilyKeys(key = "") {
  const k = normalizePartKey(key);
  const out = new Set();
  for (let i = 0; i < k.length; i++) {
    if (!/\d/.test(k[i])) continue;
    for (const c of "0123456789x") if (c !== k[i]) out.add(k.slice(0, i) + c + k.slice(i + 1));
  }
  return [...out];
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Text before a mention that makes it a pointer to ANOTHER product ("Other portable
// video amplifiers | MAX9505"), not a statement that this datasheet covers it.
const RELATED_CONTEXT_RE =
  /\b(?:related|other|similar|see also|also see|recommended|companion|alternative|competitive|competitor|replacement|replaces|upgrade|selector|selection guide|evaluation (?:kit|board)|reference design)\b/i;

/**
 * Does a datasheet's own title / first page name this part?
 *  - literally ("87C196NT"), unless the mention sits in a related-products context;
 *    strict: only within the opening ~1,500 characters
 *  - as a wildcard family name ("8XC196NT" covers 87C196NT, "MAX31xx" covers MAX3100)
 *  - inside a numbered family range ("MAX220–MAX249" covers MAX235)
 * Slash lists ("87C196KR/JV") are expanded by the caller (expandSlashPartLists).
 */
export function identityNamesPart(text = "", key = "", { strict = false } = {}) {
  const k = normalizePartKey(key);
  if (k.length < 4) return false;
  const flat = String(text || "").toLowerCase();
  // "74ACT174" is printed with a maker prefix: MC74ACT174, SN74HC00, CD74HC393, QS74FCT2573.
  const makerPrefix = /^\d/.test(k) ? "(?:[a-z]{1,3})?" : "";
  const literal = new RegExp(`(?:^|[^a-z0-9])${makerPrefix}${escapeRe(k)}(?:[^a-z0-9]|$)`, "g");
  for (const m of flat.matchAll(literal)) {
    if (strict && m.index > 1500) break;
    const before = flat.slice(Math.max(0, m.index - 250), m.index);
    if (!RELATED_CONTEXT_RE.test(before)) return true;
  }
  for (const tok of flat.match(/[a-z0-9]*\d[a-z0-9]*x[a-z0-9]*|[a-z0-9]*x[a-z0-9]*\d[a-z0-9]*/g) || []) {
    if (tok.length !== k.length || tok.replace(/x/g, "").length < 3) continue;
    // A real placeholder stands where the part has another character ("8XC196NT" vs
    // 87C196NT); the "x" of "MAX9505" is a letter, so that literal mention is no wildcard.
    if (![...tok].some((c, i) => c === "x" && k[i] !== "x")) continue;
    const re = new RegExp(`^${escapeRe(tok).replace(/x/g, "[0-9a-z]")}$`);
    if (re.test(k)) return true;
  }
  const km = k.match(/^([a-z]+)(\d{2,})$/);
  if (km) {
    const n = Number(km[2]);
    for (const m of flat.matchAll(/\b([a-z]{1,6})(\d{2,})\s*(?:[–—-]|to)\s*(?:([a-z]{1,6}))?(\d{2,})\b/g)) {
      if (m[1] !== km[1] || (m[3] && m[3] !== km[1])) continue;
      if (m[2].length !== km[2].length || m[4].length !== km[2].length) continue;
      const lo = Number(m[2]);
      const hi = Number(m[4]);
      if (hi > lo && hi - lo <= 200 && n >= lo && n <= hi) return true;
    }
  }
  return false;
}

/**
 * "87C196KR/JV/JT" → also 87C196JV, 87C196JT (a slash list replaces the trailing letters).
 * "LM158/LM258/LM358" keeps the full names as they are.
 */
export function expandSlashPartLists(text = "") {
  const flat = String(text || "").toLowerCase();
  const extra = [];
  for (const m of flat.matchAll(/\b([a-z0-9-]{4,})((?:\/[a-z0-9-]{1,12})+)/g)) {
    const base = m[1];
    for (const seg of m[2].split("/").filter(Boolean)) {
      if (seg.length >= base.length - 1) extra.push(seg);
      else extra.push(base.slice(0, base.length - seg.length) + seg);
    }
  }
  return extra.length ? `${flat}\n${extra.join(" ")}` : flat;
}

/**
 * How a datasheet relates to the asked part, from its own metadata and title page —
 * not from the catalogue's MPN list, which links some parts to the wrong datasheet
 * (N87C196NT is listed on the 80C196KR datasheet).
 *  - "own":   the document is indexed under the part / its generic (LM358 for LM358DR)
 *  - "named": its title / first page names the part or generic, literally, as a slash
 *             list member (87C196KR/JV) or as a wildcard family (8XC196NT, LMx58)
 *  - "other": it is indexed under a different, unrelated device and never names it
 *  - "unknown": no product metadata and no mention — cannot tell
 */
export function documentRelation(doc = {}, identityText = "", part = "", generic = "", { strict = false } = {}) {
  const p = normalizePartKey(part);
  const g = normalizePartKey(generic);
  const name = normalizePartKey(doc.productName || "");
  const dg = normalizePartKey(doc.productGeneric || "");
  const related = (k) => k && k.length >= 4 && [p, g].some((x) => x && (x === k || (k.length >= 5 && x.includes(k))));
  if (related(dg) || (name && name === p)) return "own";
  const text = expandSlashPartLists(identityText);
  if ((g && identityNamesPart(text, g, { strict })) || identityNamesPart(text, p, { strict })) return "named";
  return dg || name ? "other" : "unknown";
}

/** "iso7740q1" vs "iso7741q1", "ads1113" vs "ads1115": same length, one differing digit. */
function isDigitSiblingKey(a = "", b = "") {
  if (!a || !b || a.length !== b.length || a.length < 5 || a === b) return false;
  let diff = -1;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    if (diff >= 0 || !/\d/.test(a[i]) || !/\d/.test(b[i])) return false;
    diff = i;
  }
  return diff > 0;
}

const RELATION_SCORE = { own: 3, named: 2, unknown: 0, other: -1 };
const verifiedDocsCache = new Map();

/**
 * Datasheets that really describe a part, for every part-scoped question.
 * Candidates: documents whose MPN list holds the part, the part's catalogue documents,
 * and — only when none of those is verified and all are clearly about another device
 * (or there are none) — one-digit / wildcard family siblings of the generic (the
 * 8XC196NT datasheet is indexed under 80C196NT). Returns verified ids, best first;
 * [] means "could not verify" and the caller keeps its old scoping.
 */
export async function verifiedPartDocumentIds(part = "") {
  const p = normalizePartKey(part);
  if (p.length < 4 || !/\d/.test(p)) return { ids: [], how: "" };
  if (verifiedDocsCache.has(p)) return verifiedDocsCache.get(p);
  const { findDocumentsByMpnKeysMilvus, loadDocumentIdentityTextMilvus, findPartTextHitsMilvus } = await milvusModule();
  const { getPartProfile } = await import("./rochesterPartSource.js");
  const profile = await getPartProfile(part).catch(() => null);
  const matches = profile && [profile.mpn, profile.sku].some((v) => v && normalizePartKey(v) === p);
  const generic = matches ? String(profile.generic || "").trim() : "";
  const profileIds = matches ? (profile.documentIds || []).map(String) : [];

  // Documents whose text prints the exact orderable part (ordering tables, "MC74AC174,
  // MC74ACT174" headers) — started now, read below.
  const textHitsPromise = p.length >= 6
    ? findPartTextHitsMilvus(part).catch(() => [])
    : Promise.resolve([]);
  let textHits = new Map();
  const rate = async (docs, { strict = false } = {}) => {
    if (!docs.length) return [];
    const identity = await loadDocumentIdentityTextMilvus(docs.map((d) => d.documentId), { chunks: 3 });
    return docs.map((d) => {
      let relation = documentRelation(d, identity.get(d.documentId) || "", part, generic, { strict });
      const hit = textHits.get(d.documentId);
      // The exact orderable part on page 1-2 is the document's own scope, not a reference
      // (an orderable number deep inside another datasheet stays "other").
      if (hit && (relation === "other" || relation === "unknown") && hit.pages.some((pg) => pg <= 2)) relation = "named";
      const inMpnList = (d.mpns || []).map(normalizePartKey).includes(p);
      // A multi-device datasheet indexed under a one-digit sibling (ISO7740-Q1 for
      // ISO7741QDBQQ1, ADS1113 for ADS1115): the catalogue links this exact orderable part
      // to it and its MPN list holds the part, but a schematic-only first page made it
      // "other" and the broader non-Q1 ISO7741 datasheet was read instead.
      if (relation === "other" && inMpnList && profileIds.includes(String(d.documentId)) &&
          isDigitSiblingKey(normalizePartKey(d.productGeneric || ""), normalizePartKey(generic))) {
        relation = "named";
      }
      const name = normalizePartKey(d.productName);
      let prefix = 0; // EN87C196NT ↔ EN80C196NT first among equals
      while (prefix < Math.min(name.length, p.length) && name[prefix] === p[prefix]) prefix++;
      // The document covers this exact orderable part (MPN list, product, or its own text).
      const exact = name === p || Boolean(hit) || inMpnList ||
        identityNamesPart(expandSlashPartLists(identity.get(d.documentId) || ""), p);
      // How specific the document's own generic is for this part (MK10DX128 > MK10).
      const dg = normalizePartKey(d.productGeneric || "");
      const specific = relation === "own" && dg && p.includes(dg) ? dg.length : 0;
      return { ...d, relation, score: RELATION_SCORE[relation], prefix, exact, specific };
    });
  };
  const best = (rated) => {
    let ok = rated.filter((d) => d.score >= 2);
    // A short generic ("MK10") matches a whole sub-family of datasheets: when some of
    // them cover the exact part, use only those.
    if (normalizePartKey(generic).length <= 5) {
      if (ok.some((d) => d.exact)) ok = ok.filter((d) => d.exact);
      else {
        // …otherwise only the documents indexed under the most specific generic.
        const top = Math.max(0, ...ok.map((d) => d.specific));
        if (top > normalizePartKey(generic).length) ok = ok.filter((d) => d.specific === top || d.relation === "named");
      }
    } else if (ok.some((d) => d.exact)) {
      // A verified datasheet that covers this exact orderable code beats a sibling variant's
      // datasheet that does not (ADS1115-Q1 automotive sheet for ADS1115IRUGT, plain ISO7741
      // for ISO7741QDBQQ1): mixing them put the other variant's limits into the answer.
      ok = ok.filter((d) => d.exact);
    }
    return ok.sort((a, b) => b.exact - a.exact || b.score - a.score || b.specific - a.specific || b.prefix - a.prefix).slice(0, 6);
  };

  const direct = await findDocumentsByMpnKeysMilvus([p, ...(generic ? [generic] : [])], { maxDocs: 30 });
  textHits = new Map((await textHitsPromise).map((h) => [h.documentId, h]));
  const known = new Set(direct.map((d) => d.documentId));
  const missingProfile = [...new Set([
    ...profileIds,
    ...[...textHits.values()].filter((h) => h.pages.some((pg) => pg <= 2)).map((h) => h.documentId),
  ])].filter((id) => !known.has(id)).slice(0, 12);
  let profileDocs = [];
  if (missingProfile.length) {
    const { loadDocumentHeadRowsMilvus } = await milvusModule();
    const rows = await loadDocumentHeadRowsMilvus(missingProfile, { chunks: 1 });
    const seen = new Set();
    profileDocs = rows.filter((r) => !seen.has(r.document_id) && seen.add(r.document_id))
      .map((r) => ({ documentId: r.document_id, productName: r.product_name || "", productGeneric: r.product_generic || "" }));
  }
  const ratedDirect = await rate([...direct, ...profileDocs]);
  let result = { ids: best(ratedDirect).map((d) => d.documentId), how: "verified" };
  const allOther = ratedDirect.every((d) => d.relation === "other");
  if (!result.ids.length && allOther) {
    const base = normalizePartKey(generic || part);
    if (base.length >= 5 && /\d/.test(base)) {
      const family = (await findDocumentsByMpnKeysMilvus(digitFamilyKeys(base), { maxDocs: 40 }))
        .filter((d) => !known.has(d.documentId));
      // Siblings must name the part strictly: title area, family range or wildcard.
      const ratedFamily = await rate(family, { strict: true });
      // A sibling is used only when its own title page names this part / generic.
      const ids = best(ratedFamily.filter((d) => d.relation === "named")).map((d) => d.documentId);
      if (ids.length) result = { ids, how: "family" };
    }
  }
  console.info("[Rochester RAG] verified documents", JSON.stringify({
    part, generic: generic || null, direct: ratedDirect.map((d) => `${d.productName}:${d.relation}`).slice(0, 8),
    used: result.how, ids: result.ids.length,
  }));
  if (verifiedDocsCache.size > 500) verifiedDocsCache.delete(verifiedDocsCache.keys().next().value);
  verifiedDocsCache.set(p, result);
  return result;
}

/**
 * The exact orderable part is not in any chunk's MPN list (CA3130T: the index maps
 * the datasheet to CA3130 / CA3130E / CA3130AT), so the unfiltered fallback returned
 * other products' chunks and the answer said "not found". Scope through the part's
 * catalogue record instead: its Milvus documents, then its generic part, then the
 * catalogue datasheet PDF. Documents of a different part are never used.
 */
async function catalogueScopedChunks(query, part, topK) {
  const { getPartProfile } = await import("./rochesterPartSource.js");
  const profile = await getPartProfile(part);
  const key = normalizePartKey(part);
  if (!profile || ![profile.mpn, profile.sku].some((v) => v && normalizePartKey(v) === key)) return null;
  const { searchDatasheetChunks } = await milvusModule();
  const k = Math.min(Math.max(1, topK), 20);
  if (profile.documentIds?.length) {
    const out = await searchDatasheetChunks({ query, documentIds: profile.documentIds, mpn: null, topK: k });
    if (out.mpnFiltered) return { results: out.results, scopedBy: "catalogue_documents" };
  }
  const generic = String(profile.generic || "").trim();
  if (generic && normalizePartKey(generic) !== key && normalizePartKey(generic).length >= 4) {
    const out = await searchDatasheetChunks({ query, mpn: generic, topK: k });
    if (out.mpnFiltered) return { results: out.results, scopedBy: `generic:${generic}` };
  }
  let filename = "";
  try {
    filename = decodeURIComponent(new URL(profile.datasheetUrl).pathname.split("/").at(-1));
  } catch {
    /* no catalogue datasheet */
  }
  if (/\.pdf$/i.test(filename)) {
    const out = await searchDatasheetChunks({ query, pdf: { filename, url: "" }, topK: k });
    if (out.results.length) return { results: out.results, scopedBy: "catalogue_pdf" };
  }
  return null;
}

const UNIT_TOKEN_RE =
  /^[-+]?\d+(?:\.\d+)?(?:v|mv|kv|a|ma|ua|µa|na|hz|khz|mhz|ghz|w|mw|kw|ns|us|µs|ms|s|c|°c|k|ohms?|pf|nf|uf|µf|db|dbm|bits?|mb|kb|gb|pins?|x|th|st|nd|rd)?$/i;
const COMMON_CAPS = new Set(
  "THE AND FOR WHAT WHICH DOES HAVE WITH FROM THIS THAT ARE ITS IS IT OF IN ON TO A AN OR IF SO DO MAX MIN TYP PDF RAM ROM IC CHIP PART DATASHEET RoHS ECCN HTS USA".toUpperCase().split(" ")
);

/**
 * Exact identifiers in a question — pin names (P19, T1CLK), register / bit names (CCB1, WDE,
 * TCK), hex addresses (0AH, 0x1F) — that embedding / BM25 search does not match as whole codes.
 */
export function exactIdentifierTokens(query = "", part = "") {
  const partKeys = new Set([normalizePartKey(part)].filter(Boolean));
  const out = [];
  for (const raw of String(query).match(/[A-Za-z0-9_#]+/g) || []) {
    const t = raw.replace(/^#/, "");
    if (t.length < 2 || t.length > 16) continue;
    if (partKeys.has(normalizePartKey(t)) || (normalizePartKey(t).length >= 6 && [...partKeys].some((k) => k.includes(normalizePartKey(t))))) continue;
    if (UNIT_TOKEN_RE.test(t) || /^\d+$/.test(t)) continue;
    const mixed = /[A-Za-z]/.test(t) && /\d/.test(t);
    const caps = /^[A-Z][A-Z_]{1,7}$/.test(t) && !COMMON_CAPS.has(t);
    const hex = /^(?:0x[0-9a-f]+|[0-9][0-9a-f]*h)$/i.test(t);
    if (mixed || caps || hex) out.push(t);
  }
  return [...new Set(out)].slice(0, 5);
}

/**
 * Chunks of the part's top documents that contain the question's exact identifiers
 * (pin-map row for "P19", register table for "CCB1" / "WDE"), best = most identifiers.
 */
async function identifierChunks(query, part, results) {
  const tokens = exactIdentifierTokens(query, part);
  if (!tokens.length) return [];
  const docIds = [...new Set(results.map((r) => r.document_id).filter(Boolean))].slice(0, 3);
  if (!docIds.length) return [];
  const { findChunksWithTokenMilvus } = await milvusModule();
  const variants = [...new Set(tokens.flatMap((t) => [t, t.toUpperCase()]))];
  const lists = await Promise.all(variants.map((t) => findChunksWithTokenMilvus(t, docIds).catch(() => [])));
  const byId = new Map();
  lists.forEach((rows, i) => {
    for (const r of rows) {
      const e = byId.get(r.chunk_id) || { row: r, tokens: new Set() };
      e.tokens.add(variants[i].toUpperCase());
      byId.set(r.chunk_id, e);
    }
  });
  const seen = new Set(results.map((r) => r.chunk_id));
  const words = (String(query).toLowerCase().match(/[a-z]{4,}/g) || []).filter((w) => !HEAD_STOPWORDS.has(w));
  return [...byId.values()]
    .filter((e) => !seen.has(e.row.chunk_id))
    .map((e) => {
      const text = String(e.row.text || "").toLowerCase();
      return { ...e, score: e.tokens.size * 10 + words.filter((w) => text.includes(w)).length };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((e) => {
      const parts = [e.row.document_parts].flat().join(",").split(",").map((s) => s.trim()).filter(Boolean);
      return { ...e.row, document_parts: [...new Set([...parts, part])].join(", ") };
    });
}

const HEAD_STOPWORDS = new Set(
  "the and for are does did has have had its it this that what which who whom with from into about any can could would should will was were been being there their they them then than how many much what's is a an of to in on at by or if so do yes no type kind sort please tell me give show list part device chip datasheet".split(" ")
);

/**
 * A capability question ("does it have a timer? what type?") is answered by the
 * datasheet's front-page feature list ("Two Flexible 16-Bit Timer/Counters"), but
 * pin-description chunks that repeat the word outrank it. Add up to two opening
 * chunks of the top documents that contain a query word.
 */
async function featureHeadChunks(query, part, results) {
  const partKey = normalizePartKey(part);
  const terms = [...new Set(String(query).toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) || [])]
    .filter((w) => !HEAD_STOPWORDS.has(w) && normalizePartKey(w) !== partKey)
    .map((w) => w.replace(/(?:es|s)$/, ""))
    .filter((w) => w.length >= 3);
  if (!terms.length) return [];
  const docIds = [...new Set(results.map((r) => r.document_id).filter(Boolean))].slice(0, 2);
  if (!docIds.length) return [];
  const { loadDocumentHeadRowsMilvus } = await milvusModule();
  const rows = await loadDocumentHeadRowsMilvus(docIds, { chunks: 4 });
  const seenIds = new Set(results.map((r) => r.chunk_id));
  const seenText = new Set(results.map((r) => String(r.text || "").slice(-400)));
  const res = terms.map((t) => new RegExp(`(?:^|[^a-z])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i"));
  const out = [];
  for (const r of rows) {
    if (out.length >= 2) break;
    const text = String(r.text || "");
    if (seenIds.has(r.chunk_id) || seenText.has(text.slice(-400)) || (Number(r.page) || 0) > 3) continue;
    if (!res.some((re) => re.test(text))) continue;
    seenText.add(text.slice(-400));
    const parts = [r.document_parts].flat().join(",").split(",").map((s) => s.trim()).filter(Boolean);
    out.push({ ...r, document_parts: [...new Set([...parts, part])].join(", ") });
  }
  return out;
}

const ASPECT_STOPWORDS = new Set(
  ("a an the its it this that these those of for to at in on with from by per into than then what which " +
    "how does do did is are was were be been can could would should will shall may might give me tell show " +
    "list also please there any much many exact exactly this part device datasheet value values spec specs " +
    "specified specify guarantee guaranteed i we you my our use using if when where").split(" ")
);

/**
 * The separate asks of one question: "What are the brown-out thresholds, and the ADC/DAC
 * resolution, ADC channels and conversion rate, and the allowed VREFP range?" →
 * ["brown-out thresholds", "adc/dac resolution", "adc channels", "conversion rate", "allowed vrefp range"].
 * One hybrid search ranks chunks for the dominant ask; the others never reached the writer.
 */
export function questionAspects(question = "", part = "") {
  const partKey = normalizePartKey(part);
  const text = String(question || "").replace(/^\s*[A-Za-z0-9][\w#+,./-]{3,40}\s*:\s*/, "");
  const aspects = [];
  for (const piece of text.split(/[?;]|,(?![^(]*\))|\b(?:and|also|plus|versus|vs\.?|while)\b/i)) {
    const words = piece.toLowerCase().match(/[a-z0-9µ°±][a-z0-9µ°±./()+-]*/g) || [];
    const content = words.filter(
      (w) => !ASPECT_STOPWORDS.has(w) && (!partKey || !normalizePartKey(w).includes(partKey))
    );
    if (!content.length || content.join("").length < 4) continue;
    aspects.push(content.join(" "));
  }
  // Seven asks: "thresholds, hysteresis, 0.7 V guaranteed?, input resistances, thermal
  // shutdown, ESD" lost its last asks at five.
  return [...new Set(aspects)].slice(0, 7);
}

/**
 * BM25 matches whole words: "bus input resistances" never matched the table row
 * "Differential input resistance" (rank > 5), "input resistance" ranks it first.
 */
function singularizeAspect(aspect = "") {
  return String(aspect || "")
    .split(/\s+/)
    .map((w) => {
      if (w.length <= 4 || /(?:ss|us|is|ics)$/.test(w)) return w;
      if (/(?:anc|enc)es$/.test(w)) return w.slice(0, -1);
      if (/ies$/.test(w)) return `${w.slice(0, -3)}y`;
      if (/[^s]s$/.test(w)) return w.slice(0, -1);
      return w;
    })
    .join(" ");
}

/**
 * The text whose supply voltage the tables are matched against: the latest question, or
 * - when it names none ("and the CMRR?") - the latest earlier user turn that does.
 */
function supplyQuestion(options = {}, query = "") {
  const latest = String(options.userQuestion || lastUserText(options.messages) || query || "");
  if (questionSupplyVoltages(latest).length) return latest;
  const thread = Array.isArray(options.threadMessages) ? options.threadMessages : options.messages;
  const users = (Array.isArray(thread) ? thread : []).filter((m) => m?.role === "user").slice(-5);
  for (let i = users.length - 1; i >= 0; i--) {
    const text = typeof users[i].content === "string" ? users[i].content : "";
    if (questionSupplyVoltages(text).length) return text;
  }
  return latest;
}

function lastUserText(messages = []) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return String(messages[i].content || "");
  }
  return "";
}

/** Top chunks per ask, inside the verified datasheets only. */
async function aspectChunks(question, part, documentIds, results) {
  const aspects = questionAspects(question, part);
  if (aspects.length < 2 || !documentIds.length) return [];
  const { searchDatasheetChunks } = await milvusModule();
  const packs = await Promise.all(
    aspects.map((a) =>
      searchDatasheetChunks({ query: `${part} ${singularizeAspect(a)}`, documentIds, mpn: null, topK: 5 }).then(
        (o) => o.results || [],
        () => []
      )
    )
  );
  // A chunk in the top results of most asks is a hub (a family selector table, a
  // feature list), not the answer to any one of them: the 2EDB8259 selector table ranked
  // 1-2 for "input threshold", "quiescent current" and "VDDI range" and pushed the
  // VINH / IVDDI rows out of the per-ask picks.
  if (packs.length >= 3) {
    const freq = new Map();
    for (const pack of packs) for (const r of pack) freq.set(r.chunk_id, (freq.get(r.chunk_id) || 0) + 1);
    const hubMin = Math.max(3, Math.ceil(packs.length * 0.6));
    for (const pack of packs) {
      const kept = pack.filter((r) => (freq.get(r.chunk_id) || 0) < hubMin);
      pack.splice(0, pack.length, ...kept);
    }
  }
  const seen = new Set(results.map((r) => r.chunk_id));
  const seenText = new Set(results.map((r) => String(r.text || "").slice(-300)));
  const out = [];
  for (let rank = 0; rank < 3; rank++) {
    for (const pack of packs) {
      const r = pack[rank];
      const tail = String(r?.text || "").slice(-300);
      if (!r || seen.has(r.chunk_id) || seenText.has(tail)) continue;
      seen.add(r.chunk_id);
      seenText.add(tail);
      out.push(r);
    }
  }
  return out.slice(0, 10);
}

/**
 * Ratings that sit in dense, dot-leader text ("8-Pin SO (derate 5.9mW/°C above +70°C)
 * ....471mW") or in short paragraphs (brownout, UVLO) rank poorly for both dense and
 * BM25 search: MAX6657 / MAX9705 / 2N3772 / MAX3158 dissipation and abs-max asks and
 * the LPC1758 brownout thresholds were never retrieved although the verified datasheet
 * holds them. When the question asks for one, pull the chunks that literally carry it.
 */
const RATING_ASKS = [
  { ask: /dissipat|derat|power rating/i, tokens: ["Dissipation", "dissipation", "DISSIPATION", "derate", "Derate", "derating", "Derating"], value: /\d\s*(?:m?W)\b/ },
  { ask: /absolute[\s-]*max|abs\.?\s*max|stress rating/i, tokens: ["ABSOLUTE MAXIMUM", "Absolute Maximum", "Absolute maximum", "Limiting values", "LIMITING VALUES"], value: /\d/ },
  // Maxim-style ratings list continues in the next chunk without its heading
  // ("Cable Ground (ISOCOM) ........±75V", MAX3158): a dot leader ending in a rated value.
  { ask: /absolute[\s-]*max|abs\.?\s*max|stress rating/i, tokens: ["........"], value: /\.{6,}\s*[-+±]?\(?[-+±]?\d[\d.]*\s*(?:k?V|m?A|°C|m?W)\b/ },
  { ask: /thermal resistance|θ\s?J[AC]|theta|R\s?th|junction[\s-]to[\s-](?:ambient|case)/i, tokens: ["Thermal Resistance", "THERMAL RESISTANCE", "Thermal resistance", "thermal resistance"], value: /°C\/W|K\/W|C\/W/ },
  // A junction-temperature calculation needs the package's θJA even when the question only
  // says "how hot does the die get" (DRV8871: the writer took 48 °C/W from a worked example
  // for another board because the Thermal Information table was not retrieved).
  { ask: /\b(?:die|junction)\s+temp|\bhow\s+hot\b|\bT\s?J\b|self[\s-]?heat|temperature\s+rise/i, tokens: ["Thermal Information", "THERMAL INFORMATION", "Thermal information", "RθJA", "Junction-to-ambient", "junction-to-ambient"], value: /°C\/W|K\/W|C\/W/ },
  { ask: /\buvlo\b|under[\s-]?voltage lock/i, tokens: ["UVLO", "Undervoltage", "undervoltage", "UNDERVOLTAGE", "Turn-on threshold", "Turn-off threshold", "turn-on threshold", "Lockout", "lockout"], value: /\d(?:\s*\|)*\s*m?V\b/ },
  // "Lowest input at which it still regulates": the dropout / 100 %-duty-cycle section
  // carries the formula (VIN(MIN) = VOUT + IOUT × (RDS(on) + RL)); the UVLO row alone made
  // the writer call the UVLO threshold the regulation limit.
  { ask: /dropout|head[\s-]?room|lowest\s+input|minimum\s+input|min(?:imum)?\s+vin|still\s+regulat|stays?\s+in\s+regulation|100\s?%\s*duty|battery\s+(?:sags?|droops?)/i, tokens: ["100% Duty", "100% duty", "100% Mode", "100% mode", "Dropout", "dropout", "DROPOUT"], value: /V(?:IN|OUT|\b)/ },
  // "pin 5", "pin 6": the pin-function table says what the pin is on this package / variant.
  // "where's the interrupt pin", "which pin is …", "pinout": the pin table says whether this
  // package has that pin at all (a block-diagram label is not a pin).
  { ask: /\b(?:where(?:'s|\s+is|\s+are)\b[^?]{0,40}\bpins?\b|which\s+pins?\b|pin\s*(?:out|number|location|assignment)s?\b)/i, tokens: ["Pin Functions", "PIN FUNCTIONS", "Pin Configuration", "PIN CONFIGURATION", "Pin Descriptions", "PIN DESCRIPTIONS"], value: /\|/ },
  { ask: /\bpins?\s*#?\s*\d{1,2}\b/i, tokens: ["Pin Functions", "PIN FUNCTIONS", "Pin Configuration", "PIN CONFIGURATION", "Pin Descriptions", "PIN DESCRIPTIONS"], value: /\|/ },
  // Mains / working-voltage questions on isolators need the insulation table, not only the 1-minute VISO line.
  { ask: /\b(?:mains|working\s+voltage|reinforced|basic\s+insulation|VIORM|VIOTM|creepage|clearance|installation\s+class|isolation\s+(?:ratings?|voltage)|\d{3}\s*V\s*(?:rms|ac|drive|mains|line|bus)\b)/i,
    tokens: ["VIORM", "Working Insulation", "Insulation Characteristics", "INSULATION CHARACTERISTICS", "Installation", "Creepage", "creepage"], value: /V\s*(?:peak|pk|RMS|rms)|\bmm\b/ },
  { ask: /over[\s-]?heat|thermal\s+(?:shut\s?down|protection|limit)|over[\s-]?temperature|too\s+hot|\bTSD\b|\bOTP\b/i,
    tokens: ["Thermal shutdown", "thermal shutdown", "THERMAL SHUTDOWN", "Thermal Shutdown", "overtemperature", "Overtemperature", "Tth(", "TSD"], value: /\d(?:\s*\|)*\s*°\s*C/ },
  { ask: /brown[\s-]?out|\bbod\b/i, tokens: ["Brownout", "brownout", "Brown-out", "brown-out", "BOD"], value: /\d\s*V\b/ },
];

async function ratingChunks(question, documentIds, results) {
  const wanted = RATING_ASKS.filter((r) => r.ask.test(question));
  if (!wanted.length || !documentIds.length) return [];
  const { findChunksWithTokenMilvus } = await milvusModule();
  const docIds = documentIds.slice(0, 3);
  const seen = new Set(results.map((r) => r.chunk_id));
  const seenText = new Set(results.map((r) => String(r.text || "").slice(-300)));
  const words = (String(question).toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) || []).filter((w) => !ASPECT_STOPWORDS.has(w));
  const out = [];
  for (const rating of wanted) {
    const lists = await Promise.all(rating.tokens.map((t) => findChunksWithTokenMilvus(t, docIds, { limit: 30 }).catch(() => [])));
    const byId = new Map();
    for (const r of lists.flat()) if (r?.chunk_id && !byId.has(r.chunk_id)) byId.set(r.chunk_id, r);
    const ranked = [...byId.values()]
      .filter((r) => !seen.has(r.chunk_id) && rating.value.test(String(r.text || "")))
      .map((r) => {
        const text = String(r.text || "").toLowerCase();
        return { r, score: words.filter((w) => text.includes(w)).length };
      })
      .sort((a, b) => b.score - a.score);
    let taken = 0;
    for (const { r } of ranked) {
      const tail = String(r.text || "").slice(-300);
      if (taken >= 2 || seenText.has(tail)) continue;
      seen.add(r.chunk_id);
      seenText.add(tail);
      out.push(r);
      taken++;
    }
  }
  return out.slice(0, 6);
}

/**
 * Pins the question names ("the TEMP pin", "EN pin", "TRIM/NR pin"): the uppercase name
 * right before "pin" / "pins" / "output" / "input". Common words are not pins.
 */
export function questionPinNames(question = "") {
  const out = new Set();
  for (const m of String(question || "").matchAll(/\b([A-Z][A-Z0-9]{0,7}(?:\/[A-Z][A-Z0-9]{0,7})?)\s+(?:pins?|output|input|terminal)\b/g)) {
    if (!/^(?:I|A|AN|THE|AND|OR|IC|PCB|DC|AC|USB|LED)$/.test(m[1])) out.add(m[1]);
  }
  return [...out].slice(0, 3);
}

/**
 * Pin questions ("feed the TEMP pin into a 10 kΩ input") are answered by the
 * functional-description prose of that pin ("8.3.4 Temperature Monitoring … 60-kΩ source
 * impedance … buffer with a low-drift op amp"), which ranked below the table row that only
 * gives its typical voltage. Pull up to two prose (non-table) chunks that name the pin,
 * preferring ones whose section or text talks about it at length.
 */
export async function pinChunks(question, documentIds, results) {
  const pins = questionPinNames(question);
  if (!pins.length || !documentIds.length) return [];
  const { findChunksWithTokenMilvus } = await milvusModule();
  const docIds = documentIds.slice(0, 3);
  const seen = new Set(results.map((r) => r.chunk_id));
  const seenText = new Set(results.map((r) => String(r.text || "").slice(-300)));
  const words = (String(question).toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) || []).filter((w) => !ASPECT_STOPWORDS.has(w));
  const out = [];
  for (const pin of pins) {
    const rows = await findChunksWithTokenMilvus(pin, docIds, { limit: 40 }).catch(() => []);
    const pinRe = new RegExp(`(?<![A-Za-z0-9])${escapeRe(pin)}(?![A-Za-z0-9])`, "g");
    const ranked = rows
      .filter((r) => !seen.has(r.chunk_id) && !r.is_table)
      .map((r) => {
        const text = String(r.text || "");
        const lower = text.toLowerCase();
        const mentions = (text.match(pinRe) || []).length;
        const inSection = new RegExp(escapeRe(pin), "i").test(String(r.section || "")) ? 3 : 0;
        return { r, score: mentions + inSection + words.filter((w) => lower.includes(w)).length };
      })
      .filter((x) => x.score >= 3)
      .sort((a, b) => b.score - a.score);
    let taken = 0;
    for (const { r } of ranked) {
      const tail = String(r.text || "").slice(-300);
      if (taken >= 2 || seenText.has(tail)) continue;
      seen.add(r.chunk_id);
      seenText.add(tail);
      out.push(r);
      taken++;
    }
  }
  return out.slice(0, 4);
}

const FORMULA_SYMBOL_RE = /\b[A-Z][A-Za-z]{0,3}\([A-Z][A-Za-z0-9-]{1,10}\)/g;

/** Symbols on the right-hand side of formulas in table rows ("IO(PRECHG) = (K(SET) × V(PRECHG))/ RSET"). */
export function formulaSymbols(text = "") {
  const out = new Set();
  for (const line of String(text || "").split("\n")) {
    for (const m of line.matchAll(/=\s*\(?([^|=]{3,80}?(?:×|\*|\/)[^|=]{1,60})/g)) {
      for (const s of m[1].match(FORMULA_SYMBOL_RE) || []) out.add(s);
    }
  }
  return [...out];
}

/** True when the text has a table row for the symbol with a number in it ("K(SET) | Charge current set factor | … | 425 |"). */
export function definesSymbol(text = "", symbol = "") {
  const re = new RegExp(String.raw`(?:^|\n|\]\s)\s*${escapeRe(symbol)}\s*(?:\(\d+\)\s*)?\|([^\n]*)`, "g");
  // A defining row has a numeric cell after its description ("| 410 | 425 | 440 |").
  for (const m of String(text || "").matchAll(re)) if (/\|\s*[-–−±]?\d+(?:\.\d+)?\s*(?:\||$)/.test(m[1])) return true;
  return false;
}

/**
 * A formula row is useless when one of its constants is not in the evidence: the BQ24031
 * precharge row gives IO(PRECHG) = K(SET) × V(PRECHG) / RSET, but K(SET) = 425 sits in
 * another chunk, so the writer said the current could not be computed. Fetch, from the
 * same verified datasheets, the row that defines each such constant.
 */
async function formulaConstantChunks(results, documentIds) {
  if (!documentIds.length) return [];
  const head = results.slice(0, 10);
  const all = results.map((r) => String(r.text || "")).join("\n");
  const missing = [...new Set(head.flatMap((r) => formulaSymbols(r.text)))].filter((s) => !definesSymbol(all, s)).slice(0, 3);
  if (!missing.length) return [];
  const { findChunksWithTokenMilvus } = await milvusModule();
  const docIds = documentIds.slice(0, 3);
  const seen = new Set(results.map((r) => r.chunk_id));
  const out = [];
  for (const symbol of missing) {
    const found = await findChunksWithTokenMilvus(symbol, docIds, { limit: 30 }).catch(() => []);
    const hit = found.find((r) => r?.chunk_id && !seen.has(r.chunk_id) && definesSymbol(r.text, symbol));
    if (hit) {
      seen.add(hit.chunk_id);
      out.push(hit);
    }
  }
  return out;
}

// "The following equations calculate …", "is calculated with Equation 3", "using the equation below".
const EQUATION_REF_RE = /\b(?:following|these|below)\s+equations?\b|\bequations?\s+(?:below|calculates?|gives?|shows?)\b|\b(?:calculated|given|set|determined)\s+(?:by|with|using)\s+(?:the\s+)?(?:following|equation)\b/i;
// "Table 1", "Table 7-3" referenced in prose; its caption reads "Table 1. Common RILIM …".
const TABLE_REF_RE = /\bTable\s+(\d{1,2}(?:-\d{1,2})?)\b/g;

/**
 * A retrieved chunk often only points at the numbers: "the following equations calculate the
 * threshold" (the equation is in the next chunk) or "see Table 1" (the selection table is a
 * separate chunk). The TPS2561-Q1 RILIM answer invented its own formula because neither was in
 * the evidence. Fetch, from the same verified datasheets, the chunk after an equation reference
 * and the chunk whose caption is a referenced table.
 */
async function referencedChunks(results, documentIds) {
  const docs = new Set(documentIds.slice(0, 3));
  const head = results.slice(0, 10).filter((r) => docs.has(r.document_id));
  if (!head.length) return [];
  const seen = new Set(results.map((r) => r.chunk_id));
  const have = new Set(results.map((r) => `${r.document_id}#${r.chunk_index}`));
  const all = results.map((r) => String(r.text || "")).join("\n");
  const pairs = [];
  for (const r of head) {
    if (!EQUATION_REF_RE.test(String(r.text || "")) || !Number.isInteger(r.chunk_index)) continue;
    if (!have.has(`${r.document_id}#${r.chunk_index + 1}`)) pairs.push({ documentId: r.document_id, chunkIndex: r.chunk_index + 1 });
  }
  const tables = new Set();
  for (const r of head) for (const m of String(r.text || "").matchAll(TABLE_REF_RE)) tables.add(m[1]);
  const captionRe = (n) => new RegExp(String.raw`(?:^|\n)\s*Table\s+${n.replace("-", "\\-")}\.\s+\S`);
  const wantTables = [...tables].filter((n) => !captionRe(n).test(all)).slice(0, 2);
  const { loadChunksByIndexMilvus, findChunksWithTokenMilvus } = await milvusModule();
  const out = [];
  const add = (row) => {
    if (!row?.chunk_id || seen.has(row.chunk_id) || out.length >= 3) return;
    seen.add(row.chunk_id);
    out.push(row);
  };
  if (pairs.length && loadChunksByIndexMilvus) for (const row of await loadChunksByIndexMilvus(pairs.slice(0, 3)).catch(() => [])) add(row);
  for (const n of wantTables) {
    const found = await findChunksWithTokenMilvus(`Table ${n}`, [...docs], { limit: 30 }).catch(() => []);
    add(found.find((row) => captionRe(n).test(String(row.text || ""))));
  }
  return out;
}

// document_id → Map(chunk_id → table condition); documents are immutable per version.
const TABLE_CONDITION_CACHE = new Map();

/**
 * Prefix each retrieved spec-table chunk with the test conditions of its table
 * ("VS = ±15 V, TA = 25°C, unless otherwise noted"). Without them the writer could not
 * tell the 5 V table from the ±15 V one and quoted the wrong limits.
 */
async function withTableConditions(rows = [], question = "", part = "") {
  if (process.env.ROCHESTER_TABLE_CONDITIONS === "0" || !rows.length) return { rows, labelled: 0 };
  const docIds = [...new Set(rows.map((r) => r.document_id).filter(Boolean))].slice(0, 4);
  const missing = docIds.filter((id) => !TABLE_CONDITION_CACHE.has(id));
  if (missing.length) {
    const { loadDocumentRowsMilvus } = await milvusModule();
    const docRows = await loadDocumentRowsMilvus(missing);
    for (const id of missing) {
      const own = docRows.filter((r) => r.metadata?.documentId === id);
      const byChunk = tableConditionsByChunk(own);
      // Pages where a single-supply condition sits over rows that go below ground: the
      // label lost its "±" and the whole table on that page is for a split supply.
      const contradicted = new Set();
      for (const r of own) {
        const cond = byChunk.get(r.chunk_id);
        if (cond && singleSupplyRowsContradict(r.text)) contradicted.add(`${cond}@${r.metadata?.page}`);
      }
      TABLE_CONDITION_CACHE.set(id, { byChunk, contradicted, continued: continuationLabels(own) });
    }
    while (TABLE_CONDITION_CACHE.size > 300) TABLE_CONDITION_CACHE.delete(TABLE_CONDITION_CACHE.keys().next().value);
  }
  const supplies = process.env.ROCHESTER_TABLE_SUPPLY === "0" ? [] : questionSupplyVoltages(question);
  let labelled = 0;
  let matched = 0;
  const out = rows.map((r) => {
    const cached = TABLE_CONDITION_CACHE.get(r.document_id);
    const cond = cached?.byChunk?.get(r.chunk_id);
    const carried = withContinuationLabel(r.text, cached?.continued?.get(r.chunk_id));
    let conditioned = cond ? withTableConditionText(carried, cond) : carried;
    if (conditioned !== r.text) labelled++;
    let supply = "";
    if (cond && supplies.length) {
      supply = cached.contradicted.has(`${cond}@${r.page}`) ? "mismatch" : tableSupplyMatch(cond, supplies, r.text);
      if (supply === "mismatch") conditioned = withSupplyMismatchNote(conditioned, cond, supplies);
      if (supply === "match") matched++;
    }
    // Stacked sub-rows split (see unstackTableRows), symbol-font units fixed, then Min / Typ / Max named on every row (see labelTableColumns).
    // Repeated header words collapsed first so the columns can be named (see collapseRepeatedHeaderWords).
    const fixed = annotateMergedPartRows(fixTableUnits(unstackTableRows(collapseRepeatedHeaderWords(conditioned))), part);
    // Sub-rows that drop the supply / temperature of the row above get it spelled out (see carryRowConditions);
    // a Min above its own Typ is flagged as a misplaced cell (see flagMinAboveTyp).
    // A sub-row with no condition of its own is at the table default, not at its neighbour's (see markDefaultConditionRows).
    const text = markDefaultConditionRows(carryRowConditions(process.env.ROCHESTER_TABLE_COLUMNS === "0" ? fixed : flagMinAboveTyp(labelTableColumns(fixed))), cond);
    const row = text === r.text ? r : { ...r, text };
    return supply ? { ...row, supply_match: supply } : row;
  });
  // Tables for another supply go after the ones for the asked supply (only when one matches,
  // so a datasheet with only the other table still answers, with the note).
  const ordered = matched
    ? [...out.filter((r) => r.supply_match !== "mismatch"), ...out.filter((r) => r.supply_match === "mismatch")]
    : out;
  return { rows: ordered, labelled };
}

async function labelTableConditions(rows = [], question = "", part = "") {
  return withTableConditions(rows, question, part).catch((err) => {
    console.warn("[Rochester RAG] table conditions failed:", err?.message || err);
    return { rows, labelled: 0 };
  });
}

export async function searchDatasheetRagMilvus(query, topK = 5, options = {}) {
  const q = String(query || "").trim();
  if (!q) throw new Error("query is required");
  const requestedPart =
    String(options.requestedPart || "").trim() || extractPartCandidates(q, { max: 1 })[0] || "";
  const { searchDatasheetChunks } = await milvusModule();
  const t0 = Date.now();
  const k = Math.min(Math.max(1, topK), 20);
  // Documents verified to describe the part (own / named on the title page) win over
  // the raw MPN-list match, which can point at another device's datasheet.
  // The plain MPN search runs in parallel, so verification adds no wait when it
  // cannot verify anything (its result is used as before).
  const plainSearch = searchDatasheetChunks({ query: q, mpn: requestedPart || undefined, topK: k });
  plainSearch.catch(() => {});
  const verified = requestedPart && process.env.ROCHESTER_VERIFIED_DOCS !== "0"
    ? await verifiedPartDocumentIds(requestedPart).catch((err) => {
        console.warn("[Rochester RAG] verified documents failed:", err?.message || err);
        return { ids: [], how: "" };
      })
    : { ids: [], how: "" };
  let results;
  let mpnKey = requestedPart ? normalizePartKey(requestedPart) : null;
  let mpnFiltered = false;
  let scopedBy = "";
  if (verified.ids.length) {
    const out = await searchDatasheetChunks({ query: q, documentIds: verified.ids, mpn: null, topK: k });
    if (out.mpnFiltered) {
      results = out.results;
      scopedBy = verified.how === "family" ? "family_documents" : "verified_documents";
    }
  }
  if (!scopedBy) {
    ({ results, mpnKey, mpnFiltered } = await plainSearch);
  }
  if (scopedBy) {
    // Verified datasheets describe the asked part: record it as a documented member so
    // the answer is not replaced by a "did you mean …" near-miss.
    results = results.map((r) => {
      const parts = [r.document_parts].flat().join(",").split(",").map((s) => s.trim()).filter(Boolean);
      return { ...r, verified_for: requestedPart, document_parts: [...new Set([...parts, requestedPart])].join(", ") };
    });
  } else if (requestedPart && !mpnFiltered) {
    const scoped = await catalogueScopedChunks(q, requestedPart, topK).catch(() => null);
    if (scoped) {
      scopedBy = scoped.scopedBy;
      // The catalogue record links the part to this datasheet: record it as a documented
      // member so the answer is not replaced by a "did you mean CA3130AMZ" near-miss.
      results = scoped.results.map((r) => {
        const parts = [r.document_parts].flat().join(",").split(",").map((s) => s.trim()).filter(Boolean);
        return { ...r, document_parts: [...new Set([...parts, requestedPart])].join(", ") };
      });
    }
  }
  let headAdded = 0;
  let idAdded = 0;
  if (requestedPart && (mpnFiltered || scopedBy) && results.length) {
    const [head, ids] = await Promise.all([
      featureHeadChunks(q, requestedPart, results).catch(() => []),
      identifierChunks(q, requestedPart, results).catch(() => []),
    ]);
    headAdded = head.length;
    idAdded = ids.length;
    // Exact-identifier rows are the precise evidence: right after the two best hits.
    const seen = new Set(ids.map((r) => r.chunk_id));
    const headNew = head.filter((r) => !seen.has(r.chunk_id)).map((r) => (scopedBy ? { ...r, verified_for: requestedPart } : r));
    results = [...results.slice(0, 2), ...ids, ...results.slice(2), ...headNew];
  }
  let aspectAdded = 0;
  if (scopedBy && verified.ids.length && results.length && process.env.ROCHESTER_ASPECT_SEARCH !== "0") {
    const question = String(options.userQuestion || lastUserText(options.messages) || "");
    const extra = await aspectChunks(question, requestedPart, verified.ids, results).catch((err) => {
      console.warn("[Rochester RAG] aspect search failed:", err?.message || err);
      return [];
    });
    if (extra.length) {
      aspectAdded = extra.length;
      const documented = extra.map((r) => {
        const parts = [r.document_parts].flat().join(",").split(",").map((s) => s.trim()).filter(Boolean);
        return { ...r, verified_for: requestedPart, document_parts: [...new Set([...parts, requestedPart])].join(", ") };
      });
      // After the strongest hits, before the long tail: each ask gets its own evidence.
      results = [...results.slice(0, 4), ...documented, ...results.slice(4)];
    }
  }
  let ratingAdded = 0;
  if (scopedBy && verified.ids.length && results.length && process.env.ROCHESTER_RATING_SEARCH !== "0") {
    const question = String(options.userQuestion || lastUserText(options.messages) || "");
    const extra = await ratingChunks(question, verified.ids, results).catch((err) => {
      console.warn("[Rochester RAG] rating search failed:", err?.message || err);
      return [];
    });
    if (extra.length) {
      ratingAdded = extra.length;
      const documented = extra.map((r) => {
        const parts = [r.document_parts].flat().join(",").split(",").map((s) => s.trim()).filter(Boolean);
        return { ...r, verified_for: requestedPart, document_parts: [...new Set([...parts, requestedPart])].join(", ") };
      });
      results = [...results.slice(0, 4), ...documented, ...results.slice(4)];
    }
  }
  let pinAdded = 0;
  if (scopedBy && verified.ids.length && results.length && process.env.ROCHESTER_PIN_SEARCH !== "0") {
    const question = String(options.userQuestion || lastUserText(options.messages) || "");
    const extra = await pinChunks(question, verified.ids, results).catch((err) => {
      console.warn("[Rochester RAG] pin search failed:", err?.message || err);
      return [];
    });
    if (extra.length) {
      pinAdded = extra.length;
      const documented = extra.map((r) => {
        const parts = [r.document_parts].flat().join(",").split(",").map((s) => s.trim()).filter(Boolean);
        return { ...r, verified_for: requestedPart, document_parts: [...new Set([...parts, requestedPart])].join(", ") };
      });
      results = [...results.slice(0, 4), ...documented, ...results.slice(4)];
    }
  }
  let referencedAdded = 0;
  if (scopedBy && verified.ids.length && results.length && process.env.ROCHESTER_REFERENCED_CHUNKS !== "0") {
    const extra = await referencedChunks(results, verified.ids).catch((err) => {
      console.warn("[Rochester RAG] referenced chunks failed:", err?.message || err);
      return [];
    });
    if (extra.length) {
      referencedAdded = extra.length;
      const documented = extra.map((r) => {
        const parts = [r.document_parts].flat().join(",").split(",").map((s) => s.trim()).filter(Boolean);
        return { ...r, verified_for: requestedPart, document_parts: [...new Set([...parts, requestedPart])].join(", ") };
      });
      results = [...results.slice(0, 4), ...documented, ...results.slice(4)];
    }
  }
  let constantAdded = 0;
  if (scopedBy && verified.ids.length && results.length && process.env.ROCHESTER_FORMULA_CONSTANTS !== "0") {
    const extra = await formulaConstantChunks(results, verified.ids).catch((err) => {
      console.warn("[Rochester RAG] formula constants failed:", err?.message || err);
      return [];
    });
    if (extra.length) {
      constantAdded = extra.length;
      const documented = extra.map((r) => {
        const parts = [r.document_parts].flat().join(",").split(",").map((s) => s.trim()).filter(Boolean);
        return { ...r, verified_for: requestedPart, document_parts: [...new Set([...parts, requestedPart])].join(", ") };
      });
      results = [...results.slice(0, 4), ...documented, ...results.slice(4)];
    }
  }
  const conditioned = await labelTableConditions(results, supplyQuestion(options, q), requestedPart);
  results = conditioned.rows;
  console.info(
    "[Rochester RAG] milvus retrieve",
    JSON.stringify({ query: q.slice(0, 160), topK, mpn: mpnKey, mpnFiltered, scopedBy, hits: results.length, headAdded, idAdded, aspectAdded, ratingAdded, pinAdded, referencedAdded, constantAdded, tableConditions: conditioned.labelled, ms: Date.now() - t0 })
  );
  return {
    query: q,
    topK: results.length,
    route: "milvus_rag",
    intent: "datasheet",
    productionIntent: null,
    requestedPart: requestedPart || null,
    comparisonParts: null,
    extractedRequirements: null,
    numericClock: null,
    ragProfiles: ["milvus"],
    retrievalBackend: "milvus",
    results: results.map(milvusRowToHit),
  };
}

export async function searchSelectedRochesterPdfs(query, documents, topK) {
  const { searchDatasheetChunks } = await milvusModule();
  const packs = await Promise.all(documents.map((pdf) => searchDatasheetChunks({
    query,
    pdf,
    topK: Math.min(12, Math.max(1, Number(topK) || 5)),
  })));
  return {
    // Interleave evidence so each selected document appears early in the prompt.
    results: Array.from({ length: Math.max(0, ...packs.map(({ results }) => results.length)) }, (_, i) =>
      packs.flatMap(({ results }) => results[i] ? [milvusRowToHit(results[i])] : [])).flat(),
    missing: documents.filter((_, i) => !packs[i].results.length).map((pdf) => pdf.filename),
  };
}

export async function searchRochesterSpecTables(query, part, topK) {
  const { searchDatasheetChunks } = await milvusModule();
  const { results } = await searchDatasheetChunks({
    query,
    mpn: part,
    specTableOnly: true,
    topK: Math.min(16, Math.max(8, Number(topK) || 8)),
  });
  return (await labelTableConditions(results, query, part)).rows.map(milvusRowToHit);
}

/**
 * Drop-in for the v1 `multiManufacturerRetrieveFormatted(query, options)` used
 * by parametric discovery / per-part evidence gathering: same `{ results }`
 * pack, served from Milvus (hybrid dense + BM25, MPN filter on requestedPart).
 */
export async function milvusRetrieveFormatted(query, options = {}) {
  const { searchDatasheetChunks } = await milvusModule();
  const { results } = await searchDatasheetChunks({
    query: String(query || ""),
    mpn: options.requestedPart || undefined,
    topK: Math.min(Math.max(1, Number(options.topK) || 8), 20),
    // Parametric discovery / validation issue many retrievals per turn and
    // validate on extracted values — no cross-encoder pass for each of them.
    rerank: false,
  });
  return { query, results: results.map(milvusRowToHit), route: "milvus_rag" };
}

/** Whole-datasheet pass hooks backed by Milvus. */
export async function milvusDocumentStoreHooks() {
  const { loadDocumentRowsMilvus, findDocumentIdsByMpnMilvus } = await milvusModule();
  return {
    // Chunks the whole-datasheet pass adds get the same table treatment as retrieved
    // ones (conditions, unit fixes, Min / Typ / Max labels): LPC1758 IBAT "1.1 | A"
    // (Symbol-font µ lost) reached the writer raw through this path.
    loadRows: async (ids) => {
      const rows = await loadDocumentRowsMilvus(ids);
      const shaped = rows.map((r) => ({ ...r, document_id: r.metadata?.documentId, page: r.metadata?.page }));
      const { rows: labelled } = await labelTableConditions(shaped, "", "");
      return labelled.map(({ document_id: _d, page: _p, supply_match: _s, ...r }) => r);
    },
    findDocumentsMentioning: (token) => findDocumentIdsByMpnMilvus(token),
  };
}
