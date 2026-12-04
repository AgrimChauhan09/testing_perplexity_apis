/**
 * Where the Rochester part finder gets its CANDIDATE parts from (plug & play):
 *
 *   ROCHESTER_PART_INDEX=true   → MongoDB index (scripts/rochesterPartsToMongo.mjs), ~0 server RAM
 *   ROCHESTER_PART_INDEX=false  → live rocelec.com catalogue API per question (search + products.bulk)
 *   ROCHESTER_PART_INDEX=file   → in-memory file index (rochester/data/rochester_part_profiles.jsonl[.gz], ~1 GB RAM)
 *   unset                       → MongoDB when MONGODB_URI is set, else live
 *
 * Every mode returns profiles in the same shape and the same scoring
 * (rochesterPartIndex.js findPartsByRequirement / findReplacementCandidates),
 * datasheet verification and LIVE stock / price run on top. MongoDB errors fall
 * back to live for that question.
 *
 * Technology groups (query resolver) and productId → Milvus documentIds (spec
 * verification) come from the small rochester/data/rochester_part_meta.json.gz
 * (scripts/rochesterPartMeta.mjs), so no mode needs the 410k profiles in memory.
 */
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import {
  coreNumber,
  findPartProfile,
  findPartsByRequirement,
  findReplacementCandidates,
  groupDevicePhrases,
  isIdentifierTerm,
  loadPartIndex,
  manufacturerCodesForName,
  partKey,
  phraseIn,
  pickLiveProduct,
  profileFromCatalogProduct,
  technologyGroups,
  textTokens,
} from "../catalog/rochesterPartIndex.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const META_FILE = path.join(__dirname, "..", "..", "data", "rochester_part_meta.json.gz");

// ---------------------------------------------------------------- mode

export function partSourceMode(env = process.env) {
  const v = String(env.ROCHESTER_PART_INDEX ?? "").trim().toLowerCase();
  if (["true", "1", "yes", "mongo", "mongodb"].includes(v)) return "mongo";
  if (["false", "0", "no", "live", "api"].includes(v)) return "live";
  if (v === "file") return "file";
  return env.MONGODB_URI ? "mongo" : "live";
}

/** Can the finder run at all in the current mode? */
export function partSourceReady(env = process.env) {
  const mode = partSourceMode(env);
  if (mode === "file") return Boolean(loadPartIndex({ env }));
  if (mode === "mongo") return Boolean(env.MONGODB_URI);
  return true;
}

// ---------------------------------------------------------------- meta (groups + Milvus doc ids)

let meta = null;
export function loadPartMeta() {
  if (meta) return meta;
  try {
    const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(META_FILE)).toString("utf8"));
    meta = { ...raw, phraseByGroup: new Map(raw.groups.map((g) => [g.name.toLowerCase(), g.phrases || []])) };
    console.info(`[part source] meta: ${raw.groups.length} groups, ${Object.keys(raw.docs || {}).length} parts with Milvus datasheets (mode ${partSourceMode()})`);
  } catch {
    meta = { groups: [], docs: {}, phraseByGroup: new Map() };
  }
  return meta;
}

/** Catalogue technology groups (most common first) for the query resolver. */
export function technologyGroupNames({ min = 3 } = {}) {
  const m = loadPartMeta();
  if (m.groups.length) return m.groups.filter((g) => g.name && g.count >= min).map((g) => g.name);
  return partSourceMode() === "file" ? technologyGroups({ min }) : [];
}

/** "IGBT/MOSFET Drivers" → ["gate driver"] (the description phrase of that group). */
export function deviceGroupPhrases(groups = [], { max = 1 } = {}) {
  const m = loadPartMeta();
  if (m.groups.length) return [...new Set(groups.flatMap((g) => (m.phraseByGroup.get(String(g).toLowerCase()) || []).slice(0, max)))];
  return partSourceMode() === "file" ? groupDevicePhrases(groups, { max }) : [];
}

const withDocs = (p) => {
  if (!p || p.documentIds?.length) return p;
  const ids = loadPartMeta().docs?.[p.productId];
  return ids ? { ...p, documentIds: ids } : p;
};

// ---------------------------------------------------------------- MongoDB

export const partsDbName = (env = process.env) => env.ROCHESTER_PARTS_DB || env.MONGODB_DB_NAME || "advanced_energy";
export const partsCollectionName = (env = process.env) => env.ROCHESTER_PARTS_COLLECTION || "rochester_part_profiles";

/** Index-file profile → MongoDB document (only the fields the finder reads). */
export function toMongoPartDoc(p) {
  const keys = [...new Set([partKey(p.mpn), partKey(p.sku)].filter(Boolean))];
  const doc = {
    _id: p.productId,
    mpn: p.mpn || "",
    generic: p.generic || "",
    manufacturer: p.manufacturer || "",
    description: p.description || "",
    group: p.group || "",
    subcategory: p.subcategory || "",
    package: p.package || "",
    pins: p.pins || null,
    stockingOption: p.stockingOption || "",
    onHandSnapshot: p.onHandSnapshot || 0,
    inStock: /^in stock/i.test(String(p.stockingOption || "")),
    hasDs: Boolean(p.datasheetUrl),
    hasDocs: Boolean(p.documentIds?.length),
    keys,
  };
  if (p.sku && p.sku !== p.mpn) doc.sku = p.sku;
  if (p.documentIds?.length) doc.documentIds = p.documentIds;
  return doc;
}

export async function ensurePartIndexes(col) {
  await col.createIndex({ keys: 1 });
  await col.createIndex({ group: 1, inStock: -1, onHandSnapshot: -1 });
  await col.createIndex({ subcategory: 1, inStock: -1, onHandSnapshot: -1 });
  // No stemming / stop words: part descriptions are terse technical phrases.
  await col.createIndex({ description: "text" }, { default_language: "none", name: "description_text" });
}

const fromMongo = (d) =>
  d && {
    productId: d._id,
    mpn: d.mpn,
    generic: d.generic,
    sku: d.sku || d.mpn,
    manufacturer: d.manufacturer,
    description: d.description,
    group: d.group,
    subcategory: d.subcategory,
    package: d.package,
    pins: d.pins,
    stockingOption: d.stockingOption,
    onHandSnapshot: d.onHandSnapshot,
    datasheetUrl: d.hasDs ? true : "",
    documentIds: d.documentIds || [],
    active: true,
  };

const PROJECTION = { keys: 0, inStock: 0, hasDocs: 0 };
let mongo = null;
let connecting = null;
async function partsCollection(env = process.env) {
  if (mongo) return mongo;
  if (!connecting) {
    connecting = (async () => {
      const client = new MongoClient(env.MONGODB_URI, { serverSelectionTimeoutMS: 8_000, maxPoolSize: 5 });
      await client.connect();
      mongo = client.db(partsDbName(env)).collection(partsCollectionName(env));
      return mongo;
    })().catch((err) => {
      connecting = null;
      throw err;
    });
  }
  return connecting;
}

/** "high side" → /high[^a-z0-9]*side/i (also "High-Side", "highside"). */
function phraseRegex(phrase = "") {
  const words = String(phrase).toLowerCase().split(/[^a-z0-9.%µ]+/).filter(Boolean);
  if (!words.length) return null;
  return new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^a-z0-9]*"), "i");
}

const POOL_LIMIT = Number(process.env.ROCHESTER_PART_POOL_LIMIT || 2500);

async function mongoProfile(part) {
  const col = await partsCollection();
  const key = partKey(part);
  if (key.length < 3) return null;
  const exact = await col.findOne({ keys: key }, { projection: PROJECTION });
  if (exact) return fromMongo(exact);
  if (key.length < 5) return null;
  // Typed with a suffix the catalogue spells differently: longer catalogue key with this prefix, or a shorter one that prefixes it.
  const prefixes = [];
  for (let n = key.length - 1; n >= 5; n--) prefixes.push(key.slice(0, n));
  const [longer, shorter] = await Promise.all([
    col.find({ keys: { $regex: `^${key}` } }, { projection: PROJECTION }).limit(20).toArray(),
    col.find({ keys: { $in: prefixes } }, { projection: PROJECTION }).limit(20).toArray(),
  ]);
  const dist = (d) => Math.min(...d.keys.map((k) => Math.abs(k.length - key.length)));
  const best = [...longer, ...shorter].sort((a, b) => dist(a) - dist(b))[0];
  return fromMongo(best) || null;
}

async function mongoRequirementPool(q) {
  const col = await partsCollection();
  const base = q.requireDocs ? { hasDocs: true } : {};
  // Manufacturer in the query itself: the group pool is capped (POOL_LIMIT, in stock first),
  // so a smaller maker's parts never reached the JS filter. Codes may be combined ("ANA;ONS").
  // REI (Rochester-built licensed continuations, MC68000 for Motorola) stays for family terms.
  const mfrCodes = q.manufacturer ? manufacturerCodesForName(q.manufacturer) : [];
  if (mfrCodes.length && (q.mustTerms || []).some(isIdentifierTerm)) mfrCodes.push("REI");
  if (mfrCodes.length) base.manufacturer = { $regex: `(?:^|;)(?:${mfrCodes.join("|")})(?:;|$)` };
  // Family terms are also in the part number ("68000" → MC68000…, "80C186" → EN80C186XL-20).
  const fieldsOr = (re) => [{ description: re }, { group: re }, { subcategory: re }, { mpn: re }, { generic: re }];
  const terms = (q.mustTerms || []).filter(Boolean);
  // Family terms are alternatives ("80C186" | "80C188"); descriptive terms all apply.
  const idRes = terms.filter(isIdentifierTerm).map((t) => phraseRegex(String(t).replace(/x+$/i, ""))).filter(Boolean);
  const must = terms.filter((t) => !isIdentifierTerm(t)).map(phraseRegex).filter(Boolean).map((re) => ({ $or: fieldsOr(re) }));
  if (idRes.length) must.push({ $or: idRes.flatMap(fieldsOr) });
  if (must.length) base.$and = must;
  const sort = { inStock: -1, onHandSnapshot: -1 };
  const jobs = [];
  // Some resolver "groups" are catalogue subcategories ("Optocouplers/Photo Ics").
  if (q.groups?.length) {
    const inGroups = { $or: [{ group: { $in: q.groups } }, { subcategory: { $in: q.groups } }] };
    jobs.push(col.find({ ...base, ...inGroups }, { projection: PROJECTION }).sort(sort).limit(POOL_LIMIT).toArray());
    // Stock-sorted + capped, a big group never reached its low-stock specialised parts
    // (AD590 / AD592 below 2,500 well-stocked sensors). Parts with a datasheet in Milvus
    // come in regardless of stock: query relevance ranks them.
    jobs.push(col.find({ ...base, ...inGroups, hasDocs: true }, { projection: PROJECTION }).limit(POOL_LIMIT).toArray());
  }
  for (const d of (q.deviceTerms || []).filter(Boolean).slice(0, 3)) {
    jobs.push(col.find({ ...base, $text: { $search: `"${String(d).replace(/"/g, "")}"` } }, { projection: PROJECTION }).sort(sort).limit(POOL_LIMIT).toArray());
  }
  const seen = new Set();
  const out = [];
  for (const list of await Promise.all(jobs)) for (const d of list) if (!seen.has(d._id)) (seen.add(d._id), out.push(fromMongo(d)));
  return out;
}

const STOP = new Set("the and for with from tray tube reel t/r cut tape bulk each pack".split(" "));
function descriptionWords(text = "", max = 10) {
  return [...textTokens(text)].filter((w) => w.length >= 3 && !/^\d/.test(w) && !STOP.has(w)).slice(0, max);
}

async function mongoReplacementPool(orig) {
  const col = await partsCollection();
  const scope = orig.group ? { group: orig.group } : orig.subcategory ? { subcategory: orig.subcategory } : null;
  if (!scope) return [];
  const words = descriptionWords(orig.description);
  const jobs = [];
  if (words.length) {
    jobs.push(
      col
        .find({ ...scope, $text: { $search: words.join(" ") } }, { projection: { ...PROJECTION, score: { $meta: "textScore" } } })
        .sort({ score: { $meta: "textScore" } })
        .limit(POOL_LIMIT)
        .toArray()
    );
  }
  // Second sources keep the core number (STM806 ↔ MAX806).
  const core = coreNumber(orig.mpn);
  if (core) jobs.push(col.find({ ...scope, mpn: { $regex: `^[A-Z]{1,5}${core}(?![0-9])` } }, { projection: PROJECTION }).limit(300).toArray());
  const seen = new Set();
  const out = [];
  for (const list of await Promise.all(jobs)) for (const d of list) if (!seen.has(d._id)) (seen.add(d._id), out.push(fromMongo(d)));
  return out;
}

// ---------------------------------------------------------------- live rocelec.com API

const ORIGIN = "https://www.rocelec.com";
const WEBSTORE = process.env.ROCHESTER_WEBSTORE_ID || "0ZE4w0000008UotGAE";
const ROOT_CATEGORY = "0ZG4w0000008VRGGA2"; // "Products" (all parts)
const SEARCH_URL = `${ORIGIN}/webruntime/api/services/data/v68.0/commerce/webstores/${WEBSTORE}/search/product-search?language=en-US&asGuest=true&htmlEncode=false`;
const LIVE_DETAIL_LIMIT = Number(process.env.ROCHESTER_LIVE_DETAIL_LIMIT || 40);

async function liveSearch({ searchTerm = "", group = "", pageSize = 200, page = 0 } = {}) {
  const body = { categoryId: ROOT_CATEGORY, page, pageSize, includePrices: false };
  if (searchTerm) body.searchTerm = searchTerm;
  if (group) body.refinements = [{ nameOrId: "TechnologyGroup__c", type: "DistinctValue", attributeType: "Custom", values: [group] }];
  const res = await fetch(SEARCH_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": "Mozilla/5.0 (Rochester assistant)" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Number(process.env.ROCHESTER_LIVE_SEARCH_TIMEOUT_MS || 12_000)),
  });
  const data = await res.json().catch(() => null);
  if (!data || Array.isArray(data)) return [];
  const v = (x) => (x && typeof x === "object" && "value" in x ? x.value : x) ?? "";
  return (data.productsPage?.products || []).map((p) => ({
    productId: p.id,
    mpn: String(v(p.fields?.ProductCode) || p.name || ""),
    description: String(v(p.fields?.Description) || ""),
  }));
}

/** Full catalogue profiles (group, package, manufacturer …) for a shortlist of ids. */
async function liveProfiles(ids, clientConfig) {
  if (!ids.length) return [];
  const [{ catalogConfig }, { crawlCommerceBulkProducts }] = await Promise.all([import("../catalog/rochesterCatalog.js"), import("../catalog/rochesterDynamicCrawler.js")]);
  const cfg = catalogConfig(clientConfig || {});
  const chunks = [];
  for (let i = 0; i < ids.length; i += 20) chunks.push(ids.slice(i, i + 20));
  const lists = await Promise.all(chunks.map((c) => crawlCommerceBulkProducts(cfg, c, fetch, 15_000).catch(() => [])));
  return lists.flat().map((p) => withDocs({ ...profileFromCatalogProduct(p), onHandSnapshot: 0, active: true }));
}

async function liveProfile(part, clientConfig) {
  const { fetchRochesterCatalogProducts } = await import("../catalog/rochesterCatalog.js");
  const live = await fetchRochesterCatalogProducts({ query: part, clientConfig }).catch(() => []);
  const exact = pickLiveProduct(live, part);
  return exact ? withDocs(profileFromCatalogProduct(exact)) : null;
}

async function liveRequirementPool(q, clientConfig) {
  const device = (q.deviceTerms || []).filter(Boolean);
  const must = (q.mustTerms || []).filter(Boolean);
  const term = [...new Set([device[0], ...must].filter(Boolean))].join(" ");
  const docs = loadPartMeta().docs || {};
  const pages = q.requireDocs ? 2 : 1;
  const jobs = [];
  for (const g of (q.groups || []).slice(0, 2)) for (let page = 0; page < pages; page++) jobs.push(liveSearch({ searchTerm: term, group: g, page }));
  if (!q.groups?.length || !jobs.length) for (let page = 0; page < pages; page++) jobs.push(liveSearch({ searchTerm: term, page }));
  const hits = new Map();
  for (const list of await Promise.all(jobs.map((j) => j.catch(() => [])))) for (const h of list) if (h.productId && !hits.has(h.productId)) hits.set(h.productId, h);
  // Shortlist on the search snippet before fetching details.
  const short = [...hits.values()]
    .filter((h) => !q.requireDocs || docs[h.productId])
    .filter((h) => must.every((m) => phraseIn(h.description, m)))
    .map((h) => ({ h, s: device.some((d) => phraseIn(h.description, d)) ? 2 : 0 }))
    .sort((a, b) => b.s - a.s)
    .slice(0, LIVE_DETAIL_LIMIT)
    .map((x) => x.h.productId);
  return liveProfiles(short, clientConfig);
}

async function liveReplacementPool(orig, clientConfig) {
  const words = descriptionWords(orig.description, 6);
  if (!words.length && !orig.group) return [];
  const core = coreNumber(orig.mpn);
  // Description words find the same function; the core number ("806") finds second sources (MAX806 for STM806).
  const lists = await Promise.all([
    liveSearch({ searchTerm: words.join(" "), group: orig.group || "" }).catch(() => []),
    core ? liveSearch({ searchTerm: core, group: orig.group || "" }).catch(() => []) : [],
  ]);
  const seen = new Set();
  const hits = lists.flat().filter((h) => h.productId && !seen.has(h.productId) && seen.add(h.productId));
  const origWords = new Set(descriptionWords(orig.description, 30));
  const short = hits
    .filter((h) => partKey(h.mpn) !== partKey(orig.mpn))
    .map((h) => {
      const w = textTokens(h.description);
      let shared = 0;
      for (const x of origWords) if (w.has(x)) shared++;
      return { h, s: shared / Math.max(1, origWords.size) + (core && coreNumber(h.mpn) === core ? 1 : 0) };
    })
    .sort((a, b) => b.s - a.s)
    .slice(0, LIVE_DETAIL_LIMIT)
    .map((x) => x.h.productId);
  return liveProfiles(short, clientConfig);
}

// ---------------------------------------------------------------- public API (all modes)

async function withFallback(label, mongoFn, liveFn) {
  const mode = partSourceMode();
  if (mode === "mongo") {
    try {
      return await mongoFn();
    } catch (err) {
      console.warn(`[part source] MongoDB ${label} failed, using live API:`, err?.message || err);
    }
  }
  return liveFn();
}

/** Catalogue profile of a part (exact MPN / SKU, else the closest spelling). */
export async function getPartProfile(part = "", { clientConfig } = {}) {
  if (!part) return null;
  if (partSourceMode() === "file") return findPartProfile(part);
  return withFallback("profile", () => mongoProfile(part), () => liveProfile(part, clientConfig));
}

/** findPartsByRequirement over the current source's candidate pool. */
async function requirementCandidatesOnce(q, clientConfig) {
  if (partSourceMode() === "file") return findPartsByRequirement(q);
  const pool = await withFallback("requirement pool", () => mongoRequirementPool(q), () => liveRequirementPool(q, clientConfig));
  const docRelevance = q.docRelevance || (await queryDocRelevance(q, pool));
  const out = findPartsByRequirement({ ...q, profiles: pool, docRelevance });
  return Object.assign(out, { _pool: pool.length, _docRelevance: docRelevance });
}

/**
 * How well each candidate's datasheet matches the user's own words (Milvus hybrid
 * search scoped to the documents of the parts that pass group / manufacturer).
 * Without it, ranking inside a group was the stock snapshot: "2 terminal temp
 * sensors" listed ADM1032 / TMP36 (1.8M / 389k pcs) and never AD590 / AD592.
 * ROCHESTER_FINDER_RELEVANCE=0 disables.
 */
const SEARCH_MILVUS_URL = new URL("../../pipeline/src/rag/milvus/searchMilvus.js", import.meta.url).href;
async function queryDocRelevance(q, pool) {
  if (!q.relevanceQuery || process.env.ROCHESTER_FINDER_RELEVANCE === "0") return null;
  const t0 = Date.now();
  try {
    const gated = findPartsByRequirement({ ...q, profiles: pool, limit: 100_000, perFamily: 1_000, docRelevance: null });
    const docs = [...new Set(gated.flatMap((p) => p.documentIds || []))];
    if (!docs.length) return null;
    const { rankDocumentsByQueryMilvus } = await import(SEARCH_MILVUS_URL);
    const rel = await rankDocumentsByQueryMilvus(q.relevanceQuery, docs, { target: "rochester" });
    console.info(`[part source] relevance: ${gated.length} parts, ${docs.length} docs → ${rel.size} ranked (${Date.now() - t0} ms)`);
    return rel;
  } catch (err) {
    console.warn("[part source] relevance ranking skipped:", err?.message || err);
    return null;
  }
}

/**
 * Resolver must-terms are often words the catalogue never uses ("low offset",
 * "high-speed", "load-dump", "analog"): as a hard AND they emptied the pool and the
 * answer said "nothing listed" although 74HC4067 / KTY81 / 6N137 are in stock.
 * Tier 1: every term filters. Too few parts → tier 2: family / architecture terms
 * (68000, 80C186, ADSP-21xx, ARM) filter, the rest only rank (anyTerms).
 */
const MIN_STRICT_RESULTS = Number(process.env.ROCHESTER_FINDER_MIN_STRICT || 6);
export async function requirementCandidates(q = {}, { clientConfig } = {}) {
  const t0 = Date.now();
  const must = (q.mustTerms || []).filter(Boolean);
  let out = await requirementCandidatesOnce(q, clientConfig);
  let tier = "strict";
  if (must.length && out.length < MIN_STRICT_RESULTS) {
    const hard = must.filter((t) => isIdentifierTerm(t));
    const soft = must.filter((t) => !isIdentifierTerm(t));
    if (soft.length) {
      const relaxed = await requirementCandidatesOnce(
        { ...q, mustTerms: hard, anyTerms: [...new Set([...(q.anyTerms || []), ...soft])], anyWeight: 3 },
        clientConfig
      );
      if (relaxed.length > out.length) {
        // strict matches first, then the relaxed ones
        const seen = new Set(out.map((p) => partKey(p.mpn)));
        out = Object.assign([...out, ...relaxed.filter((p) => !seen.has(partKey(p.mpn)))].slice(0, q.limit || 30), { _pool: relaxed._pool, _relaxedSoft: soft });
        tier = `relaxed(hard=${JSON.stringify(hard)} soft=${JSON.stringify(soft)})`;
      }
    }
  }
  console.info(`[part source] ${partSourceMode()} requirement pool ${out._pool ?? "-"} → ${out.length} ${tier} (${Date.now() - t0} ms)`);
  return out;
}

/** findReplacementCandidates over the current source's candidate pool. */
export async function replacementCandidates(part = "", opts = {}, { clientConfig } = {}) {
  const t0 = Date.now();
  if (partSourceMode() === "file") return findReplacementCandidates(part, opts);
  const orig = opts.originalProfile || (await getPartProfile(part, { clientConfig }));
  if (!orig) return { original: null, candidates: [] };
  const pool = await withFallback("replacement pool", () => mongoReplacementPool(orig), () => liveReplacementPool(orig, clientConfig));
  const out = findReplacementCandidates(part, { ...opts, originalProfile: orig, profiles: pool });
  console.info(`[part source] ${partSourceMode()} replacement pool ${pool.length} → ${out.candidates.length} (${Date.now() - t0} ms)`);
  return out;
}
