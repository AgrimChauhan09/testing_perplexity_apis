/**
 * Advanced Energy product (series) pages as official evidence.
 *
 * Failure this fixes (2026-12-01): "Cross reference: SLE100 … verify USB-C PD, GaN,
 * medical isolation, efficiency class" answered "GaN / PD not verified", called the
 * 4000 VAC hipot "medical isolation" and gave no classification — the RAG held only
 * PDFs, and the SLE100 product page (Active, "GaN Based 100 W USB-C PD3.0 With Level VII
 * Compliance", dual MOPP, Type BF, PD3.0 / QC3.0 / PPS) never reached the writer.
 *
 * Data: server/data/ae_product_pages.json, built by
 * perplexity/rochester/pipeline/src/advancedEnergy/crawl_ae_product_pages.py +
 * buildAeSiteDocs.js (the same pages are in Milvus, manufacturer_key
 * "advanced_energy_product_page"). Generic for every AE series page.
 * Kill switch: AE_PRODUCT_PAGES=0.
 */
import fs from "node:fs";

import { aeDocumentsForModel, aeModelMentions } from "./aeConversation.js";
import { findEolRecords } from "./aeEolLookup.js";
import { currentRagProfile } from "./ragProfile.js";

const DATA_URL = new URL("./data/ae_product_pages.json", import.meta.url);
const keyOf = (s) => String(s || "").toLowerCase().replace(/[-/\s]/g, "");

export function aeProductPagesEnabled(env = process.env) {
  return !/^(0|false|off|no)$/i.test(String(env.AE_PRODUCT_PAGES ?? "1").trim());
}

let cache = { mtime: 0, pages: [], byKey: new Map(), byUrl: new Map() };
function index() {
  let mtime = 0;
  try {
    mtime = fs.statSync(DATA_URL).mtimeMs;
  } catch {
    return cache;
  }
  if (cache.mtime === mtime) return cache;
  try {
    const pages = JSON.parse(fs.readFileSync(DATA_URL, "utf8")).pages || [];
    const byKey = new Map();
    const byUrl = new Map();
    for (const p of pages) {
      byUrl.set(String(p.url).replace(/\/$/, "").toLowerCase(), p);
      for (const k of p.keys || []) if (!byKey.has(k)) byKey.set(k, p);
    }
    cache = { mtime, pages, byKey, byUrl };
  } catch (err) {
    console.warn("[AE product pages] unavailable:", err?.message || err);
  }
  return cache;
}

/**
 * Product page of a model: exact key ("SLE100"), the longest page key the model starts
 * with ("SLE100SPD9N01" → SLE100, "NGB250S24C" → NGB250), else the crawler mapping's
 * product URL for that model. → { page, exact } | null
 */
export function productPageFor(model = "") {
  const want = keyOf(model);
  if (want.length < 3) return null;
  const { byKey, byUrl } = index();
  if (byKey.has(want)) return { page: byKey.get(want), exact: true };
  let best = null;
  for (const [k, p] of byKey) if (want.startsWith(k) && k.length >= 4 && (!best || k.length > best.k.length)) best = { k, p };
  if (best) return { page: best.p, exact: false };
  for (const d of aeDocumentsForModel(model).docs || []) {
    for (const u of [d.productUrl, ...(d.relatedProductUrls || [])]) {
      const p = byUrl.get(String(u || "").replace(/\/$/, "").toLowerCase());
      if (p) return { page: p, exact: false };
    }
  }
  return null;
}

/** Every crawled AE series page (competitor cross reference filters the whole catalogue). */
export function allProductPages() {
  return aeProductPagesEnabled() ? index().pages : [];
}

/** Product page as plain evidence text (the same layout as its Milvus chunk). */
export function productPageText(p) {
  return [
    `Advanced Energy product: ${p.name}${p.status ? ` — lifecycle status on advancedenergy.com: ${p.status}` : ""}`,
    p.tagline ? `Tagline: ${p.tagline}` : "",
    p.overview ? `Overview: ${p.overview}` : "",
    p.features?.length ? `Features:\n${p.features.map((f) => `- ${f}`).join("\n")}` : "",
    p.benefits?.length ? `Benefits:\n${p.benefits.map((f) => `- ${f}`).join("\n")}` : "",
    p.specifications?.length ? `Key specifications (product page):\n${p.specifications.map(([k, v]) => `- ${k}: ${v}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Evidence row (aeMilvusRowToSearchResult shape) for one product page. */
export function productPageRow(p) {
  const docName = `${p.name} product page`;
  return {
    title: `${docName} — advancedenergy.com`,
    docName,
    where: "",
    productUrl: "",
    url: p.url,
    snippet: `[${docName} | Advanced Energy | advancedenergy.com]\n${productPageText(p)}`,
    sourceType: "official_page",
    officialTechnicalPdf: false,
    aeMilvus: true,
    aeSitePage: true,
    isPdf: false,
    retrievalBackend: "product_page",
    documentId: p.documentId || null,
    chunkId: `pp-${p.documentId || p.url}`,
    page: null,
    series: p.name,
    isTable: false,
    score: null,
  };
}

/** Product pages of the models a turn is about (classifier products first, then the text). */
export function productPagesForTurn(query = "", products = []) {
  if (!aeProductPagesEnabled() || currentRagProfile()?.id !== "ae") return [];
  const names = [...(products || []), ...aeModelMentions(String(query || ""))];
  const out = [];
  for (const n of names) {
    const hit = productPageFor(n);
    if (hit && !out.some((x) => x.page.url === hit.page.url)) out.push({ ...hit, asked: n });
    if (out.length >= 3) break;
  }
  return out;
}

export const AE_OFFICIAL_SOURCES_RULES =
  "OFFICIAL SOURCES = the Advanced Energy PRODUCT PAGE (source titled \"… product page\") AND the datasheet(s). " +
  "Product-page statements (tagline, overview, features, benefits, key specifications, lifecycle status) are official AE claims: use them for product-level facts — technology (e.g. GaN), USB-C / USB PD version and charging protocols (PD3.0, QC3.0, PPS), isolation class (2×MOPP / 1×MOPP, Type B / BF / CF, leakage), efficiency class (e.g. DoE Level VI / VII, 80 PLUS Titanium), safety approvals, rated output power and output voltage range, lifecycle status. " +
  "Use the datasheet for detailed electrical values and ordering-code variants. Never write that a feature is \"not stated\", \"not verified\", \"not mentioned\" or \"not documented\" when either the product page or the datasheet states it — cite the one that does. " +
  "Keep PRODUCT-LEVEL specifications (product page: e.g. up to 100 W, 5 V to 20 V, 5 A max) separate from DATASHEET ORDERING-CODE VARIANTS (per-code fixed outputs and their power): never present a variant table as the product's rating. " +
  "Dielectric withstand (hi-pot) voltage and insulation resistance are test values, NOT the medical isolation class — report the isolation class exactly as the sources state it (e.g. dual MOPP, Type BF, < 100 µA leakage). " +
  "Do not add speculation such as \"the power supply is not classified as medical equipment\"; if relevant, say only that final medical-device compliance depends on the complete end-product system.";

const CROSS_REF_RE = /\bcross[-\s]?ref\w*|\b(?:equivalent|alternative|replacement|substitute)\s+(?:for|to|of)\b/i;

/**
 * Cross reference of a part that IS a listed AE product (not in the EOL database):
 * server header with the classification, lifecycle and "Not published" commerce fields,
 * plus writer rules. → { header, instructions, page } | null
 */
export function aeExactCrossReference(query = "", { toolMode = "", products = [] } = {}) {
  if (!aeProductPagesEnabled() || currentRagProfile()?.id !== "ae") return null;
  if (toolMode !== "cross_reference" && !CROSS_REF_RE.test(String(query))) return null;
  if (findEolRecords(query).length) return null; // EOL database answers those (aeEolLookup.js)
  const hits = productPagesForTurn(query, products);
  const hit = hits[0];
  if (!hit) return null;
  const p = hit.page;
  const asked = hit.asked || p.name;
  const active = /^active$/i.test(p.status || "");
  const label = active
    ? "Drop-in / exact current AE product match"
    : `Exact AE product (lifecycle: ${p.status || "Not published"})`;
  // An ordering code ("NGB250S24C") resolves to its series page by prefix — the code
  // itself must still be confirmed in the datasheet ordering table (no invented codes).
  const variant = hit.exact ? "" : ` (series ${p.name}; ordering code to be confirmed in the datasheet ordering table)`;
  const cat = (p.categoryPath || [])
    .slice(0, 2)
    .map((s) =>
      s
        .replace(/-/g, " ")
        .replace(/\b(ac|dc|rf|hv|psus?|pcb)\b/gi, (m) => m.toUpperCase().replace(/PSUS/, "PSUs"))
        .replace(/\bAC DC\b/g, "AC-DC")
        .replace(/\bDC DC\b/g, "DC-DC")
        .replace(/\b[a-z]/g, (c) => c.toUpperCase())
    )
    .join(" / ");
  const lines = [
    active
      ? `**${asked} is a current Advanced Energy product${variant} — classification: ${label}.** No replacement is required.`
      : `**${asked} is an Advanced Energy product${variant}; its lifecycle status on advancedenergy.com is "${p.status || "Not published"}".** No replacement model is listed for it in AE's End-of-Life database.`,
    "",
    "| Field | Value |",
    "|---|---|",
    `| Requested part | ${asked} |`,
    `| Advanced Energy product | Yes — ${p.name}${cat ? ` (${cat})` : ""} |`,
    `| Lifecycle status (advancedenergy.com) | ${p.status || "Not published"} |`,
    `| Classification | **${label}** |`,
    `| Replacement | ${active ? "Not required — the requested part is a current AE product" : "Not listed in the AE EOL database"} |`,
    p.tagline ? `| Product page summary | ${p.tagline.replace(/[|[\]]/g, "/")} |` : null,
    "| Published price | Not published |",
    "| Published availability | Not published |",
  ].filter((l) => l !== null);
  const instructions =
    `CROSS REFERENCE OF AN EXACT AE PRODUCT: the server header above your text already states that ${asked} is the AE product ${p.name} (${label}). ` +
    (hit.exact
      ? ""
      : `${asked} is an ordering code of the ${p.name} series: first check that the datasheet ordering table lists exactly "${asked}" and say so (with page); if it does not, say the ordering code is not listed in the AE datasheet and give the listed codes of the series instead. `) +
    "Do not search for or suggest a replacement and do not write \"no equivalent documented\". Verify each feature the user asked about (one row per check: Requested check | Result | Source) from the product page and the datasheet, then give the key product-level specifications. Price and availability: \"Not published\". " +
    AE_OFFICIAL_SOURCES_RULES;
  return { header: lines.join("\n"), instructions, page: p, label };
}
