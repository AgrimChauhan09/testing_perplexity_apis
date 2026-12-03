/**
 * Advanced Energy cross reference for a COMPETITOR part (Cosel LFA150F-15-SJ1, TDK
 * PFE500SA-28, Mean Well GST25A12-P1J …) on the Pro RAG tier — the same call budget as
 * before: ONE Perplexity Search API call + ONE extraction LLM call here, then the normal
 * RAG retrieval + writer.
 *
 * Review that drove this (2026-12-02, 8 competitor parts, avg 3.9/10): open-frame parts
 * offered for an adapter, DIN rail for a conduction-cooled brick, AC input for a -48 V
 * cross, 5 V offered for 9 V, forced-air watts read as convection watts, 3 kW for 504 W,
 * invented "remote ON/OFF", competitor lifecycle never stated, unrelated citations.
 *   1. competitorProfile: Perplexity Search API (1 query) + Mouser / DigiKey listings (free
 *      APIs: lifecycle, stock, price) → LLM extracts ONLY stated specs, each with a verbatim
 *      quote checked against the source text (no quote → value dropped).
 *   2. aeCompetitorShortlist: the WHOLE AE catalogue (server/data/ae_product_pages.json)
 *      filtered in code, fixed order: category → input → cooling → output voltage → power at
 *      the competitor's cooling (≥ competitor, ≤ ~2×), CRPS form factor; datasheet text from
 *      Milvus checked by regex (convection rating, voltage model). No LLM.
 *   3. The RAG writer answers from the shortlisted series' datasheets (competitorWriterBlock,
 *      binding order + rules); renderCompetitorShortlist is prepended.
 */
import { aeDocumentsForModel } from "./aeConversation.js";
import { docsForPage, datasheetText } from "./aeProductFinder.js";
import { allProductPages, productPageText } from "./aeProductPages.js";
import { buildSynthesisRequestHeaders, normalizeOpenAiChatCompletionsPayload, resolveLlmApiKey, resolveRochesterSynthesisConfig } from "./llmProviderConfig.js";
import { getMarketAvailability } from "./marketPricingProviders.js";
import { currentRagProfile } from "./ragProfile.js";

const readEnv = (k) => process.env[k];
const CACHE_MS = 6 * 3600 * 1000;
const profileCache = new Map();

// ── vocabulary ──────────────────────────────────────────────────────────────
export const CATEGORY_LABEL = {
  adapter: "External adapter",
  open_frame: "Open frame (chassis / PCB-standoff mount)",
  enclosed: "Enclosed (chassis mount)",
  din_rail: "DIN rail",
  brick: "Brick / baseplate-cooled PCB-mount module",
  front_end: "Front-end / CRPS rack PSU",
  conduction_enclosed: "Conduction-cooled sealed PSU",
  configurable: "Configurable / modular PSU",
  shelf: "Power shelf",
  pcb_dcdc: "PCB-mount DC-DC converter",
  compactpci: "CompactPCI PSU",
  other: "Other",
};
const INPUT_LABEL = { ac: "AC", dc_48: "-48 VDC telecom", dc_hvdc: "300–400 VDC (HVDC)", dc_other: "DC (other range)" };
const COOLING_LABEL = { convection: "Convection", forced_air: "Forced air", conduction: "Conduction (baseplate)" };

/** AE series → category / input / cooling from its catalogue path (not from text). */
export function aeKind(page = {}) {
  const path = (page.categoryPath || []).join("/");
  const text = `${page.name} ${page.tagline} ${(page.features || []).join(" ")} ${(page.specifications || []).map((s) => s.join(" ")).join(" ")}`;
  const style = /wall[-\s]?(?:mount|plug)|interchangeable\s+(?:ac\s+)?plug|plug[-\s]in/i.test(text) ? "wall" : /desktop/i.test(text) ? "desktop" : "";
  const inMin = Number(spec(page, "Minimum Input Voltage (V)"));
  const dcInput = (fallback) => (inMin < 0 ? "dc_48" : Number.isFinite(inMin) && inMin >= 180 ? "dc_hvdc" : fallback);
  if (/external-adapters/.test(path)) return { category: "adapter", input: "ac", cooling: "convection", style };
  if (/open-frame-low-power-psus/.test(path)) return { category: "open_frame", input: "ac", linear: /linear-type/.test(path) };
  if (/conduction-cooled-ip-sealed/.test(path)) return { category: "conduction_enclosed", input: "ac", cooling: "conduction" };
  if (/enclosed-psus/.test(path)) return { category: "enclosed", input: "ac" };
  if (/din-rail-psus/.test(path)) return { category: "din_rail", input: "ac" };
  if (/configurable-modular-psus/.test(path)) return { category: "configurable", input: "ac" };
  // DS760SL is filed under dc-dc-front-end-psu but its page says 90–264 V input: the numbers decide.
  const crps = /m-?crps|m-csrps/i.test(`${path} ${text}`) ? "M-CRPS" : /\bcrps/i.test(`${path} ${text}`) ? "CRPS" : "";
  const feInput = inMin < 0 ? "dc_48" : Number.isFinite(inMin) && inMin >= 80 && inMin <= 200 ? "ac" : Number.isFinite(inMin) && inMin > 200 ? "dc_hvdc" : "";
  if (/dc-dc-front-end-psu/.test(path)) return { category: "front_end", input: feInput || "dc_48", crps, cooling: "forced_air" };
  if (/ac-dc-front-end-psus/.test(path)) return { category: "front_end", input: feInput || "ac", crps, cooling: "forced_air" };
  if (/power-shelves|bulk-power-shelves/.test(path)) return { category: "shelf", input: "ac", cooling: "forced_air" };
  if (/encapsulated-pcb-mount\/(?:acdc-bmp|pfc-bmp)/.test(path)) return { category: "brick", input: "ac", cooling: "conduction" };
  if (/400vdc-in-bmp/.test(path)) return { category: "brick", input: "dc_hvdc", cooling: "conduction" };
  if (/telecom-48v-input-pcb-mount-bricks/.test(path)) return { category: "brick", input: "dc_48", cooling: "conduction" };
  if (/(?:industrial|medical|railway)-dc-dc-pcb-mount|non-isolated-pcb-mount/.test(path)) return { category: "pcb_dcdc", input: dcInput("dc_other") };
  return null;
}

/** Competitor input range and the AE page's input range share at least half of the competitor's span. */
function inputOverlaps(f, page) {
  const a = [f.input_min_v?.v, f.input_max_v?.v].map((x) => Math.abs(Number(x)));
  const b = [spec(page, "Minimum Input Voltage (V)"), spec(page, "Maximum Input Voltage (V)")].map((x) => Math.abs(Number(x)));
  if (![...a, ...b].every((x) => Number.isFinite(x) && x > 0)) return false;
  const [lo, hi] = [Math.max(Math.min(...a), Math.min(...b)), Math.min(Math.max(...a), Math.max(...b))];
  return hi - lo >= 0.5 * (Math.max(...a) - Math.min(...a));
}

function spec(page, key) {
  return ((page.specifications || []).find((s) => s[0] === key) || [])[1];
}
const isAccessory = (p) => /\b(?:kits?|accessor\w*|cables?|brackets?|eval)\b/i.test(`${p.name}`) || /accessories/.test((p.categoryPath || []).join("/"));

function voltageRange(page) {
  const m = String(spec(page, "Output Voltage Range (V)") || "").match(/(-?\d+(?:\.\d+)?)\s*V?\s*(?:to|-|–)\s*(-?\d+(?:\.\d+)?)/i);
  return m ? [Math.min(+m[1], +m[2]), Math.max(+m[1], +m[2])] : null;
}

// ── LLM extraction with quote validation ────────────────────────────────────
const FIELDS = {
  manufacturer: "string",
  description: "string — what the part is, one line",
  category: `one of ${Object.keys(CATEGORY_LABEL).join(" | ")}. adapter = external AC adapter in its own case with a DC output cable / plug, desktop or wall plug (desktop, external, AC adapter, wall mount, IEC inlet + DC barrel plug) — never "enclosed"; open_frame = PCB/chassis open frame or U-channel board; enclosed = metal-case chassis-mount PSU with screw terminals, built into the equipment; brick = PCB-mount encapsulated / baseplate-cooled module (full/half/quarter brick, PFC or AC-DC module); front_end = hot-swap rack / server / CRPS / telecom rectifier module`,
  adapter_style: "wall | desktop (adapters only)",
  category_also: "a second category ONLY when this series is sold as both (e.g. an \"open frame / enclosed type\" series whose suffix adds a chassis / cover) — same values as category",
  form_factor: "string, e.g. CRPS, M-CRPS, 1U, full brick, 3x5 in, U-channel",
  input_type: `one of ${Object.keys(INPUT_LABEL).join(" | ")}`,
  input_min_v: "number — lowest operating input voltage (magnitude, V)",
  input_max_v: "number — highest operating input voltage (magnitude, V)",
  output_v: "number — nominal main output voltage of THIS part / ordering code",
  output_adj_min_v: "number — lowest settable main output voltage",
  output_adj_max_v: "number — highest settable main output voltage",
  cooling: "convection | forced_air | conduction — the cooling method the headline rating is specified for (e.g. \"Cooling method: Convection\", \"with 10 CFM\", \"baseplate\")",
  power_rated_w: "number — headline rated output power",
  power_convection_w: "number — continuous power with convection / natural cooling (no fan). Adapters: their rating",
  power_forced_w: "number — power with forced air / fan / LFM airflow",
  airflow: "string — airflow condition for power_forced_w, e.g. 10 CFM, 200 LFM",
  power_conduction_w: "number — power with baseplate / conduction cooling",
  power_lowline_w: "number — output power at low-line AC input (e.g. 90–132 / 100–127 VAC) when it is lower than full rating",
  lowline_range: "string — the low-line input range for power_lowline_w",
  temp_min_c: "number — minimum operating ambient (°C)",
  temp_max_c: "number — maximum operating ambient (°C), the full-range value (with derating) as stated",
  connector: "string — output connector / DC plug (barrel size e.g. 2.1 mm x 5.5 mm, Molex Mini-Fit, DIN, terminal block, card-edge)",
  ac_plug: "string — AC inlet / plug type (IEC C14, C8, US/EU/UK plug, interchangeable clips)",
  remote_on_off: "boolean — remote ON/OFF / inhibit / PS_ON control is available on THIS exact ordering code (standard, or selected by an option letter that IS in this part number; an option this part number does not carry is not available)",
  standby: "string — standby / auxiliary OUTPUT rail with volts and amps, e.g. 12 VSB 3 A, 5 V 0.5 A housekeeping (never no-load / standby power consumption)",
  safety: "string — safety standards / approvals as listed (IEC 62368-1, IEC 60601-1, 2 x MOPP, UL …)",
  medical: "boolean — medical safety approval (IEC/UL/EN 60601-1)",
  efficiency_pct: "number — typical / peak efficiency %",
  dimensions: "string — size as stated with units",
  lifecycle: "string — Active / NRND / Not for new designs / Obsolete / Discontinued / Last time buy, ONLY when a source states it for this part",
};

const SYSTEM = () => `You extract specifications of ONE competitor power-supply part from the numbered SOURCES. Facts must be about exactly this part number (or its series when the source clearly lists this ordering code in it).
Rules:
- Use ONLY what the sources state. Never guess, never use general knowledge, never write "typically".
- Every value needs "q": a SHORT verbatim quote (copy-paste, ≤ 90 chars, only the words that state the value) from the source that states it, and "s": the source number.
- Omit a field that no source states. Booleans only when a source states it.
- Power ratings: keep convection, forced-air and baseplate/conduction values apart — a rating "with 10 CFM" / "with fan" / "LFM" is forced air, never convection.
- -48 V telecom input is "dc_48", not HVDC.
Return ONLY JSON:
{"found": true|false,
 "fields": {"<field>": {"v": <value>, "q": "<quote>", "s": <n>}},
 "suffix_features": [{"suffix": "<part-number suffix, e.g. -R, -SJ1, -P1J, -EU, -Z01A>", "feature": "<what it selects>", "q": "<quote from the ordering information>", "s": <n>}],
 "found_note": "<why not found, if not found>"}
FIELDS:
${Object.entries(FIELDS)
  .map(([k, d]) => `- ${k}: ${d}`)
  .join("\n")}`;

const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[–—]/g, "-")
    .replace(/[^a-z0-9.%°+-]+/g, " ")
    // "Maximum Output Power- 504W" ↔ "|Maximum Output Power|504W|": a hyphen next to a word or a space is punctuation.
    .replace(/-(?=[a-z\s]|$)|(?<=[a-z])-/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** A quote is accepted when it is in the source (verbatim after normalising, or ≥ 85 % of its words incl. every number). */
export function quoteInSource(quote = "", source = "") {
  const q = norm(quote);
  if (q.length < 3) return false;
  const s = norm(source);
  if (s.includes(q)) return true;
  const words = new Set(s.split(" "));
  const toks = q.split(" ").filter((t) => t.length >= 2);
  if (!toks.length) return false;
  const nums = toks.filter((t) => /\d/.test(t));
  if (nums.some((t) => !words.has(t) && !s.includes(t))) return false;
  return toks.filter((t) => words.has(t)).length / toks.length >= 0.85;
}

/** The value's number must be printed in its quote (kW ↔ W, signs ignored). */
function numberInQuote(v, quote) {
  const n = Math.abs(Number(v));
  if (!Number.isFinite(n)) return false;
  const nums = [...String(quote).replace(/,/g, "").matchAll(/(\d+(?:\.\d+)?)\s*(k)?/gi)].flatMap((m) => (m[2] ? [Number(m[1]), Number(m[1]) * 1000] : [Number(m[1])]));
  return nums.some((x) => Math.abs(x - n) <= 0.011 * Math.max(1, n));
}

async function llmJson(system, user, { maxTokens = 3000, temperature = 0 } = {}) {
  const cfg = resolveRochesterSynthesisConfig(readEnv, {});
  if (!cfg.url || !cfg.apiKey) throw new Error("LLM not configured");
  const payload = normalizeOpenAiChatCompletionsPayload(
    { model: cfg.model, temperature, max_tokens: maxTokens, response_format: { type: "json_object" }, messages: [{ role: "system", content: system }, { role: "user", content: user }] },
    { chatUrl: cfg.url, model: cfg.model }
  );
  const res = await fetch(cfg.url, { method: "POST", headers: buildSynthesisRequestHeaders(cfg.apiKey, cfg.url), body: JSON.stringify(payload), signal: AbortSignal.timeout(45_000) });
  if (!res.ok) throw new Error(`LLM ${res.status}`);
  const data = await res.json();
  const raw = (String(data?.choices?.[0]?.message?.content || "").match(/\{[\s\S]*\}/) || ["{}"])[0];
  try {
    return JSON.parse(raw);
  } catch (err) {
    // Inch marks copied from datasheets ("3" x 5"", "1.5" height") break the JSON string:
    // a quote after a digit that is followed by a letter / "x 5" is an inch mark, never a
    // closing quote (those are followed by , } ] or :).
    const repaired = raw.replace(/(\d)"(?=\s*(?:[x×X]\s*\d|[A-Za-z(])|")/g, '$1\\"');
    // JSON mode sometimes stops mid-object (or runs into whitespace until the token limit):
    // keep every complete field and close the open braces (LDA150W-12-R failed every time).
    const close = (t) => {
      const body = t.replace(/,\s*$/, "");
      let depth = 0;
      let inStr = false;
      for (let i = 0; i < body.length; i++) {
        const ch = body[i];
        if (ch === "\\") i++;
        else if (ch === '"') inStr = !inStr;
        else if (!inStr && ch === "{") depth++;
        else if (!inStr && ch === "}") depth--;
      }
      return depth > 0 && !inStr ? body + "}".repeat(depth) : body;
    };
    for (const t of [repaired, close(repaired)]) {
      try {
        const obj = JSON.parse(t);
        // salvaged: the caller may ask once more (a cut-off object lost the power fields)
        if (t !== raw) Object.defineProperty(obj, "__salvaged", { value: true });
        return obj;
      } catch {
        /* next */
      }
    }
    try {
      return JSON.parse(close(repaired));
    } catch {
      const at = Number((String(err.message).match(/position (\d+)/) || [])[1] || 0);
      console.warn(`[AE competitor xref] bad JSON near: ${JSON.stringify(raw.slice(Math.max(0, at - 80), at + 40))}`);
      throw err;
    }
  }
}

const NUMERIC = new Set(Object.entries(FIELDS).filter(([, d]) => d.startsWith("number")).map(([k]) => k));
const BOOL = new Set(Object.entries(FIELDS).filter(([, d]) => d.startsWith("boolean")).map(([k]) => k));
const ENUMS = { category: Object.keys(CATEGORY_LABEL), category_also: Object.keys(CATEGORY_LABEL), input_type: Object.keys(INPUT_LABEL), adapter_style: ["wall", "desktop"], cooling: ["convection", "forced_air", "conduction"] };

/** Validated fields: { key: { v, q, s } } — values without a source quote are dropped. */
function validateFields(obj, sources) {
  const out = {};
  const rejected = [];
  for (const [k, f] of Object.entries(obj?.fields || {})) {
    if (!(k in FIELDS) || f == null || f.v == null || f.v === "") continue;
    const src = sources[Number(f.s)] ?? null;
    const text = src ? src.text : sources.map((x) => x.text).join("\n");
    let v = f.v;
    if (NUMERIC.has(k)) {
      v = Number(String(v).replace(/[^\d.-]/g, ""));
      if (!Number.isFinite(v)) continue;
      // Input voltages are magnitudes (-48 V telecom → 48); temperatures keep their sign.
      if (!/^temp_/.test(k)) v = Math.abs(v);
    }
    if (BOOL.has(k)) v = v === true || /^(true|yes)$/i.test(String(v));
    if (ENUMS[k] && !ENUMS[k].includes(String(v))) continue;
    // Category / input type are classifications: the quote supports them, it does not print them.
    const quoteOk = quoteInSource(f.q, text) || quoteInSource(f.q, sources.map((x) => x.text).join("\n"));
    // Adjustment stated as "±10 %" / "+/-5% from nominal": the value must be nominal ± that percentage.
    const pct = /^output_adj_/.test(k) && String(f.q).match(/(?:±|\+\s*\/\s*-)\s*(\d+(?:\.\d+)?)\s*%/);
    const nominal = Number(obj?.fields?.output_v?.v);
    const pctOk = Boolean(pct) && Number.isFinite(nominal) && Math.abs(Math.abs(v - nominal) - (nominal * Number(pct[1])) / 100) <= 0.02 * nominal;
    const valueOk = !NUMERIC.has(k) || numberInQuote(v, f.q) || pctOk;
    if (!quoteOk || !valueOk) {
      rejected.push(k);
      if (process.env.AE_XREF_DEBUG === "1") console.info(`[AE competitor xref] rejected ${k}=${JSON.stringify(f.v)} quoteOk=${quoteOk} valueOk=${valueOk} q=${JSON.stringify(f.q)} s=${f.s}`);
      continue;
    }
    if (k === "standby" && (/no[-\s]?load|consumption|standby\s+power\b/i.test(`${v} ${f.q}`) || !/\d\s*v/i.test(String(v)))) continue;
    // "180 W @ 90 to 264 VAC" is the full-range rating, not a low-line rating.
    if (k === "power_lowline_w" && Math.max(0, ...[...String(obj?.fields?.lowline_range?.v || f.q).matchAll(/(\d{2,3})\s*V/gi)].map((m) => Number(m[1]))) > 150) continue;
    out[k] = { v, q: String(f.q).replace(/\s+/g, " ").trim().slice(0, 160), s: Number(f.s) };
  }
  return { fields: out, rejected };
}

// ── competitor profile ──────────────────────────────────────────────────────
async function perplexitySearch(query, apiKey) {
  const res = await fetch(process.env.ROCHESTER_SPEC_SEARCH_URL || "https://api.perplexity.ai/search", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, max_results: 10 }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Perplexity Search API ${res.status}`);
  const data = await res.json();
  return (Array.isArray(data.results) ? data.results : []).map((r) => ({
    title: String(r.title || "").slice(0, 160),
    url: String(r.url || ""),
    text: String(r.snippet || r.content || "").replace(/\s+/g, " ").slice(0, 2500),
  }));
}

const LIFECYCLE_RANK = (s = "") =>
  /obsolete|discontinu|end\s*of\s*life|\beol\b|last\s+time/i.test(s) ? "Obsolete / discontinued" : /nrnd|not\s+recommended|not\s+for\s+new/i.test(s) ? "NRND (not recommended for new designs)" : /active|production|new\s+product/i.test(s) ? "Active" : s;

/** Distributor facts for the exact MPN: lifecycle, stock, qty-1 price, description. */
function marketFacts(market, part) {
  const exact = (market?.listings || []).filter((l) => l.matchStatus === "exact");
  if (!exact.length) return { listings: [], lifecycle: "", text: "" };
  const lifecycle = exact.map((l) => l.lifecycle).find(Boolean) || "";
  const rows = exact.map((l) => {
    const p1 = (l.priceBreaks || []).slice().sort((a, b) => a.quantity - b.quantity)[0];
    return {
      distributor: l.distributor,
      url: l.url,
      lifecycle: l.lifecycle || "",
      stock: l.inStock,
      price: p1 ? `${p1.currency || "USD"} ${p1.price.toFixed(p1.price < 1 ? 4 : 2)} (qty ${p1.quantity})` : "",
      leadTime: l.leadTime || "",
      description: l.description || "",
      manufacturer: l.manufacturer || "",
    };
  });
  const text = rows.map((r) => `${r.distributor} listing of ${part} (${r.manufacturer}): ${r.description}. Lifecycle: ${r.lifecycle || "not stated"}.`).join("\n");
  return { listings: rows, lifecycle, text };
}

const alnum = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
/** Series stem of an ordering code: "LFA150F-15-SJ1" → LFA150F, "DT150PW160D" → DT150PW160D. */
export function seriesStem(part = "") {
  const first = String(part).toUpperCase().split(/[-_/\s,]/)[0];
  return first.length >= 4 ? first : alnum(part);
}
export function sourcesForPart(results = [], part = "") {
  const stem = alnum(seriesStem(part));
  const short = (alnum(part).match(/^[A-Z]+\d+/) || [""])[0];
  const has = (r, k) => k && alnum(`${r.title} ${r.url} ${r.text}`).includes(k);
  const strict = results.filter((r) => has(r, stem));
  return strict.length >= 2 || !short || short.length < 4 ? strict : results.filter((r) => has(r, short));
}

/**
 * Category facts the LLM sometimes misses (DT150PW160D "Desktop AC Adapters" → "enclosed"):
 * distributor categories and the manufacturer's own type line decide.
 */
export function categoryOverrides(fields, sources = [], mf = { listings: [] }) {
  const distributor = mf.listings.map((l) => l.description).join(" ");
  const all = `${distributor} ${sources.map((s) => `${s.title} ${s.text}`).join(" ")}`;
  const quote = (re, t) => (String(t).match(re) || [""])[0];
  const setCat = (v, q, also = "") => {
    fields.category = { v, q: q || fields.category?.q || "", s: fields.category?.s ?? 0 };
    if (also) fields.category_also = { v: also, q: q || "", s: fields.category?.s ?? 0 };
  };
  const adapterRe = /desktop\s+(?:ac\s+)?adapters?|wall\s+(?:mount\s+)?(?:ac\s+)?adapters?|external\s+(?:ac[-\s]dc\s+)?power\s+suppl(?:y|ies)|\bac\s+adapters?\b|plug[-\s]in\s+adapters?/i;
  if (adapterRe.test(distributor) || (fields.category?.v !== "adapter" && adapterRe.test(all) && /desktop|wall|external/i.test(`${fields.description?.v || ""} ${distributor}`))) {
    setCat("adapter", quote(adapterRe, distributor) || quote(adapterRe, all));
    const style = /wall\s+(?:mount|plug)|plug[-\s]in/i.test(`${distributor} ${fields.description?.v || ""}`) ? "wall" : /desktop/i.test(`${distributor} ${all}`) ? "desktop" : "";
    if (style && !fields.adapter_style) fields.adapter_style = { v: style, q: quote(/desktop|wall\s+(?:mount|plug)|plug[-\s]in/i, all), s: 0 };
  } else if (/open\s*frame\s*\/\s*enclosed|enclosed\s*\/\s*open\s*frame/i.test(all) && ["open_frame", "enclosed"].includes(fields.category?.v)) {
    // "Open Frame/Enclosed type" series: the suffix selects the cover — both AE categories apply.
    const primary = fields.category.v;
    setCat(primary, quote(/open\s*frame\s*\/\s*enclosed|enclosed\s*\/\s*open\s*frame/i, all), primary === "open_frame" ? "enclosed" : "open_frame");
  }
  // Low-power encapsulated / PCB-mount AC-DC modules (MPM-30, IRM-…): AE's equivalents are
  // the small open-frame boards with PCB pins — not chassis-mount enclosed PSUs (MPM-30-12 →
  // LCM300, 10× the power) and not the 500 W+ AC-DC bricks.
  const own = `${fields.description?.v || ""} ${fields.form_factor?.v || ""} ${distributor}`;
  const watts = fields.power_rated_w?.v ?? fields.power_convection_w?.v;
  const encapsulated = /encapsulat|pcb[\s-]*mount|board[\s-]*mount|on[\s-]*board\s+(?:type|module)|module\s+type/i;
  if (["enclosed", "brick"].includes(fields.category?.v) && (fields.input_type?.v || "ac") === "ac" && watts && watts <= 150 && encapsulated.test(own)) {
    setCat("open_frame", quote(encapsulated, own));
    if (fields.cooling?.v === "conduction") fields.cooling = { ...fields.cooling, v: "convection" };
  }
}

export async function competitorProfile(part = "") {
  const key = String(part).toUpperCase();
  const hit = profileCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const pplx = resolveLlmApiKey(readEnv, {}, "perplexity");
  // ONE Perplexity Search API call (the call this turn always made) + free distributor APIs.
  const [r1, market] = await Promise.all([
    pplx ? perplexitySearch(`${part} power supply datasheet specifications convection forced air output power temperature connector`, pplx).catch(() => []) : [],
    getMarketAvailability(part).catch(() => null),
  ]);
  // Only results about THIS series: "LFA15F" (15 W) results came back for LFA150F-15-SJ1
  // and their temperature range was used. The result must print the series stem.
  const all = r1.filter((r, i, a) => r.text && a.findIndex((x) => x.url === r.url) === i);
  const web = sourcesForPart(all, part).slice(0, 9);
  const mf = marketFacts(market, part);
  const sources = [...web, ...(mf.text ? [{ title: "Distributor listings (Mouser / DigiKey API)", url: mf.listings[0]?.url || "", text: mf.text }] : [])];
  let value = null;
  if (sources.length) {
    const ask = (opts = {}) => llmJson(SYSTEM(), JSON.stringify({ part_number: part, sources: sources.map((s, i) => ({ n: i, title: s.title, url: s.url, text: s.text })) }), opts);
    // One retry, only when the call itself failed (a 45 s timeout under load left
    // ETSA160938U without a profile → a "no data" answer).
    let obj = await ask()
      .catch(() => ask({ temperature: 0.3 }))
      .catch((err) => {
        console.warn(`[AE competitor xref] extraction failed for ${part}:`, err?.message || err);
        return { found: false, failed: true };
      });
    // A cut-off JSON (salvaged) or one without any power rating: one more call at a slightly
    // different temperature (temperature 0 repeats the same cut) — keep the fuller answer.
    const hasPower = (o) => ["power_rated_w", "power_convection_w", "power_forced_w", "power_conduction_w"].some((k) => o?.[k] != null);
    if (obj.found !== false && (obj.__salvaged || !hasPower(obj))) {
      const again = await ask({ temperature: 0.3 }).catch(() => null);
      if (again && again.found !== false && (hasPower(again) && !hasPower(obj) || Object.keys(again).length > Object.keys(obj).length)) obj = again;
    }
    if (obj.found !== false) {
      const { fields, rejected } = validateFields(obj, sources);
      const suffixFeatures = (Array.isArray(obj.suffix_features) ? obj.suffix_features : [])
        .filter((x) => x?.suffix && x?.feature && String(part).toUpperCase().includes(String(x.suffix).replace(/^-/, "").toUpperCase()))
        .filter((x) => quoteInSource(x.q, sources.map((s) => s.text).join("\n")))
        .map((x) => ({ suffix: String(x.suffix).slice(0, 12), feature: String(x.feature).slice(0, 90), s: Number(x.s) }))
        .filter((x, _, all) => !all.some((y) => y !== x && norm(y.feature) === norm(x.feature) && y.suffix.length > x.suffix.length))
        .slice(0, 5);
      categoryOverrides(fields, sources, mf);
      // An option the ordering code does not carry ("R: with Remote ON/OFF" for LFA150F-15-SJ1).
      if (fields.remote_on_off?.v === true && /option|optional/i.test(fields.remote_on_off.q) && !suffixFeatures.some((x) => REMOTE_RE.test(x.feature))) delete fields.remote_on_off;
      // The headline rating under the stated cooling method ("Cooling method: Convection" + 150 W).
      if (fields.cooling?.v && fields.power_rated_w) {
        const k = { convection: "power_convection_w", forced_air: "power_forced_w", conduction: "power_conduction_w" }[fields.cooling.v];
        if (!fields[k]) fields[k] = { ...fields.power_rated_w, q: `${fields.power_rated_w.q} / ${fields.cooling.q}`.slice(0, 200) };
      }
      // A "convection" figure above the rated power is a peak rating (LDA150W-12-R: 150 W rated,
      // 204 W peak read as convection → the filter asked AE parts for 204 W).
      if (fields.power_rated_w && fields.power_convection_w && fields.power_convection_w.v > fields.power_rated_w.v * 1.05) fields.power_convection_w = { ...fields.power_rated_w };
      // Adapters are convection devices: their rating is the convection rating.
      if (fields.category?.v === "adapter" && !fields.power_convection_w && fields.power_rated_w) fields.power_convection_w = { ...fields.power_rated_w };
      if (fields.category?.v === "brick" && !fields.power_conduction_w && fields.power_rated_w) fields.power_conduction_w = { ...fields.power_rated_w };
      if (Object.keys(fields).length >= 3) value = { part, fields, suffixFeatures, rejected, sources, market: mf };
    }
  }
  console.info(`[AE competitor xref] profile ${part}: ${value ? `${value.fields.category?.v || "?"} ${value.fields.output_v?.v ?? "?"} V ${value.fields.power_rated_w?.v ?? "?"} W (${Object.keys(value.fields).length} fields, rejected ${value.rejected.join(",") || "none"})` : "not found"}; web ${web.length}, distributor ${mf.listings.length}`);
  if (value || !web.length) profileCache.set(key, { at: Date.now(), value });
  return value;
}

/** The competitor's cooling method and the power rated under it. */
export function competitorCooling(f = {}) {
  // Front ends / CRPS / rectifiers / shelves carry their own fans: always a forced-air rating
  // (the extraction once read PEC550's "convection" wording as its cooling method).
  if (["front_end", "shelf"].includes(f.category?.v)) return { cooling: "forced_air", watts: f.power_forced_w?.v ?? f.power_rated_w?.v ?? f.power_convection_w?.v ?? null };
  if (f.category?.v === "brick" || (f.power_conduction_w && !f.power_convection_w)) return { cooling: "conduction", watts: f.power_conduction_w?.v ?? f.power_rated_w?.v ?? null };
  if (f.power_convection_w) return { cooling: "convection", watts: f.power_convection_w.v };
  // Front ends / rectifiers / shelves have their own fans: the headline rating is a forced-air rating.
  if (["front_end", "shelf"].includes(f.category?.v) && !f.power_forced_w && f.power_rated_w) return { cooling: "forced_air", watts: f.power_rated_w.v };
  if (f.power_forced_w) return { cooling: "forced_air", watts: f.power_forced_w.v };
  return { cooling: "", watts: f.power_rated_w?.v ?? null };
}

// ── AE candidate filter (fixed order) ───────────────────────────────────────

const crpsOf = (t = "") => (/m-?crps|m-csrps/i.test(t) ? "M-CRPS" : /\bcrps\b/i.test(t) ? "CRPS" : "");

/** Near misses: the least severe failure first (voltage / form factor < power < cooling), then the power class closest above the competitor's. */
const FAIL_WEIGHT = { voltage: 1, "form factor": 1, power: 3, cooling: 4 };
const nearOrder = (info) => (a, b) => {
  const w = (r) => r.fails.reduce((n, f) => n + (FAIL_WEIGHT[f] || 5), 0);
  const gap = (r) => (r.pmax == null || !info.watts ? 1e9 : r.pmax >= info.watts ? r.pmax - info.watts : 1e6 + info.watts - r.pmax);
  return w(a) - w(b) || gap(a) - gap(b);
};

/** Series-level filter of the whole AE catalogue → { pass[], near[], checked[] }. */
export function filterAeCatalogue(comp, pages = allProductPages()) {
  const f = comp.fields;
  const cat = f.category?.v;
  const inType = f.input_type?.v || (cat && cat !== "pcb_dcdc" && cat !== "brick" ? "ac" : "");
  const { cooling, watts } = competitorCooling(f);
  const v = f.output_v?.v;
  const checked = [];
  const pass = [];
  const near = [];
  const compCrps = cat === "front_end" ? crpsOf(`${f.form_factor?.v || ""} ${f.description?.v || ""}`) : "";
  for (const page of pages) {
    if (isAccessory(page)) continue;
    const kind = aeKind(page);
    if (!kind) continue;
    const fails = [];
    // Linear (50 Hz transformer) supplies are not a switch-mode open frame's equivalent.
    // Only the "open frame / enclosed type" pair is a real dual category (an adapter is never enclosed).
    const alsoCat = f.category_also?.v && f.category_also.v !== cat && ["open_frame", "enclosed"].includes(cat) && ["open_frame", "enclosed"].includes(f.category_also.v) ? f.category_also.v : "";
    if ((kind.category !== cat && kind.category !== alsoCat) || (kind.linear && !/\blinear\b/i.test(f.description?.v || ""))) fails.push("category");
    else checked.push(page);
    // CRPS ≠ M-CRPS ≠ a plain 1U front end: a different form factor is a mechanical change.
    if (compCrps && kind.category === "front_end" && kind.crps !== compCrps) fails.push("form factor");
    if (inType && kind.input !== inType) fails.push("input");
    if (kind.category === "adapter" && f.adapter_style?.v && kind.style && kind.style !== f.adapter_style.v) fails.push("category");
    if (cooling && kind.cooling && kind.cooling !== cooling) fails.push("cooling");
    const vr = voltageRange(page);
    if (v && vr && !(v >= vr[0] * 0.9 && v <= vr[1] * 1.1)) fails.push("voltage");
    const pmax = Number(spec(page, "Maximum Output Power (W)") || spec(page, "Output Power (W)"));
    let oversized = false;
    if (watts && Number.isFinite(pmax) && pmax > 0) {
      // 2 % tolerance: series pages round (AIF-500 "500 W" page, AIF18RAC model 504 W). The
      // competitor's own construction is ranked first, so a 500 W open frame no longer leads
      // for a 504 W enclosed RSP-500-24.
      if (pmax < watts * 0.98) fails.push("power");
      else if (pmax > watts * 2.5) oversized = true;
    }
    const row = { page, kind, fails: [...new Set(fails)], pmax: Number.isFinite(pmax) ? pmax : null, oversized, secondary: Boolean(alsoCat) && kind.category === alsoCat };
    if (!row.fails.length) pass.push(row);
    else if (!row.fails.includes("category") && !row.fails.includes("input") && row.fails.length === 1) near.push(row);
    // DC-input converters whose input class differs but whose range overlaps (180–400 VDC
    // competitor vs a 250–420 VDC AE brick): a real candidate that needs the input checked.
    else if (row.fails.length === 1 && row.fails[0] === "input" && /^dc/.test(inType) && /^dc/.test(kind.input || "") && inputOverlaps(f, page)) {
      near.push({ ...row, hint: `input ${Math.abs(spec(page, "Minimum Input Voltage (V)"))}–${Math.abs(spec(page, "Maximum Input Voltage (V)"))} V` });
    }
  }
  const byPower = (a, b) => Number(a.secondary) - Number(b.secondary) || Number(a.oversized) - Number(b.oversized) || (a.pmax ?? 1e9) - (b.pmax ?? 1e9) || a.page.name.localeCompare(b.page.name);
  pass.sort(byPower);
  near.sort(nearOrder({ watts }));
  return { pass, near, checked, cooling, watts, inType, cat };
}

/** A series' datasheets, the ones whose file name carries the series key first. */
function seriesDocs(page) {
  const docs = docsForPage({ datasheets: (page.datasheetGuids || []).map((guid) => ({ guid })) });
  const keys = (page.keys || []).map((k) => alnum(k)).filter((k) => k.length >= 3);
  const own = (d) => Number(keys.some((k) => alnum(String(d.datasheetUrl || "").split("/").pop()).includes(k)));
  return docs.slice().sort((a, b) => own(b) - own(a));
}

// ── cheap datasheet hints for every catalogue-filtered series ───────────────
// Nothing between the watts and "convection" may be another number or an airflow word:
// "150 W with 10 CFM forced air, 100 W convection" is 100 W convection, not 150 W.
const CONV_RES = [
  // "120 W convection", "120 Watts (Convection)" (NGB150)
  /(\d{2,5}(?:\.\d+)?)\s*(?:W|watts?)\b(?:(?!forced|cfm|lfm|\bfan|air\s*flow)[^\n.;\d]){0,30}?(?:convection|natural\s+(?:air|cooling)|free\s+air)/gi,
  /(?:convection|natural\s+(?:air\s+)?cool\w*|free\s+air)(?:(?!forced|cfm|lfm|\bfan|air\s*flow)[^\n.;\d]){0,30}?(\d{2,5}(?:\.\d+)?)\s*(?:W|watts?)\b/gi,
];
/** Highest power stated next to "convection" in the series' own text, or null. */
export function convectionWattsIn(text = "") {
  const ok = (w) => w > 0 && w < 1e5;
  // "120 W convection" first. "convection cooled and 175 W continuous with 200 LFM" puts the
  // forced-air figure AFTER the word: a trailing airflow mention disqualifies that match.
  const before = [...String(text).matchAll(CONV_RES[0])].map((m) => Number(m[1])).filter(ok);
  if (before.length) return Math.max(...before);
  const after = [...String(text).matchAll(CONV_RES[1])]
    .filter((m) => !/^[^\n.;]{0,40}?(?:lfm|cfm|\bfan|air\s*flow|w\/\s*air|with\s+air|forced)/i.test(String(text).slice(m.index + m[0].length)))
    .map((m) => Number(m[1]))
    .filter(ok);
  return after.length ? Math.max(...after) : null;
}
/** Does the series' text print the output voltage (ordering table / adjustment range covering it)? */
export function printsVoltage(text = "", v) {
  if (v == null) return true;
  return Boolean(voltageMatch(text, v));
}

/**
 * How the series reaches the competitor's voltage: { exact: true } when a model / range prints
 * it, { from: 15 } when a nominal model reaches it through the output adjustment ("15 V,
 * adjustable −5 % to +10 %" → 16 V, LPS364-M for a 16 V DT150PW160D), else null.
 */
export function voltageMatch(text = "", v) {
  const t = String(text);
  // A printed "16 V" beats an adjustment; a range that merely spans it ("12–24 V") is weakest.
  const ex = printsVoltageExact(t, v);
  if (ex === "literal") return { exact: true, literal: true };
  const viaAdjust = adjustmentMatch(t, v);
  if (viaAdjust) return viaAdjust;
  return ex === "range" ? { exact: true, literal: false } : null;
}

function adjustmentMatch(t, v) {
  // Datasheet / TRN wordings: "-5% to +10%", "±10%", "+10%/-5%", "-5%~+10%", and the TRN
  // table row "Adjust Range | LPS364-M | … | -5 | - | +10 | %".
  const N = String.raw`(\d+(?:\.\d+)?)`;
  const forms = [
    [new RegExp(String.raw`[-–]\s*${N}\s*%?\s*(?:to|\/|,|and|~)\s*\+\s*${N}\s*%`, "gi"), (m) => [m[1], m[2]]],
    [new RegExp(String.raw`[-–]\s*${N}\s*%\s*(?:to|\/|,|and|~)\s*\+?\s*${N}\s*%`, "gi"), (m) => [m[1], m[2]]],
    [new RegExp(String.raw`\+\s*${N}\s*%\s*\/\s*[-–]\s*${N}\s*%`, "gi"), (m) => [m[2], m[1]]],
    [new RegExp(String.raw`(?:±|\+\/-)\s*${N}\s*%`, "gi"), (m) => [m[1], m[1]]],
    [new RegExp(String.raw`[-–]\s*${N}\s*\|[^\n|]*\|?\s*\+\s*${N}\s*\|\s*%`, "gi"), (m) => [m[1], m[2]]],
  ];
  const adj = [];
  for (const ctx of t.matchAll(/(?:adjust\w*|trim\w*|set[\s-]?point)[^\n]{0,160}/gi)) {
    for (const [re, pick] of forms) for (const m of ctx[0].matchAll(re)) adj.push(pick(m).map(Number));
  }
  const ok = adj.filter(([lo, hi]) => lo >= 0 && hi > 0 && lo <= 25 && hi <= 25);
  adj.length = 0;
  adj.push(...ok);
  if (!adj.length) return null;
  const [lo, hi] = [Math.max(...adj.map((a) => a[0])), Math.max(...adj.map((a) => a[1]))];
  const nominals = [...new Set([...t.matchAll(/(?<![\d.])(\d{1,2}(?:\.\d+)?)\s*V(?:dc|out)?\b/gi)].map((m) => Number(m[1])))].filter((n) => n >= 3 && n !== v);
  const hit = nominals.filter((n) => n * (1 - lo / 100) <= v && v <= n * (1 + hi / 100)).sort((a, b) => Math.abs(a - v) - Math.abs(b - v))[0];
  return hit ? { from: hit } : null;
}

function printsVoltageExact(t, v) {
  if (new RegExp(`(?<![\\d.])\\+?${String(v).replace(".", "\\.")}(?:\\.0+)?\\s*V(?:dc|out)?\\b`, "i").test(t)) return "literal";
  for (const r of t.matchAll(/(\d+(?:\.\d+)?)\s*V?\s*(?:to|-|–)\s*(\d+(?:\.\d+)?)\s*V\b/gi)) {
    const [a, b] = [Math.min(+r[1], +r[2]), Math.max(+r[1], +r[2])];
    if (a <= v && v <= b && b - a <= Math.max(v, 3)) return "range";
  }
  return false;
}

/**
 * Demote catalogue-filtered series whose own datasheet already contradicts the cross:
 * a convection rating below the competitor's (CINT1150: "100 W convection" for a 150 W
 * convection part), or no model / adjustment range at the competitor's voltage.
 */
async function applyDatasheetHints(info, comp) {
  const v = comp.fields.output_v?.v;
  const rows = info.pass.slice(0, 40);
  const docsOf = (r) => seriesDocs(r.page).slice(0, 2);
  const allDocs = rows.flatMap(docsOf);
  if (allDocs.length) await datasheetText(allDocs); // one Milvus load, cached per document
  const keep = [];
  for (const r of rows) {
    const text = `${productPageText(r.page)}\n${allDocs.length ? await datasheetText(docsOf(r)) : ""}`;
    r.convW = convectionWattsIn(text);
    r.hasVoltage = printsVoltage(text, v);
    const fails = [];
    if (info.cooling === "convection" && r.convW != null && info.watts && r.convW < info.watts * 0.98) fails.push("power");
    if (!r.hasVoltage) fails.push("voltage");
    if (fails.length) info.near.push({ ...r, fails, hint: fails.includes("power") ? `${r.convW} W convection` : `no ${v} V model` });
    else keep.push(r);
  }
  // Series whose convection rating is confirmed ≥ the competitor's come first, smallest first.
  const conf = (r) => (info.cooling === "convection" && r.convW != null ? 0 : 1);
  const compMedical = comp.fields.medical?.v === true || /60601|mopp/i.test(comp.fields.safety?.v || "");
  const grade = (r) => Number(compMedical !== /medical|60601|mopp|\bbf\b|\bcf\b/i.test(`${r.page.name} ${r.page.tagline || ""}`));
  // the competitor's own construction first (enclosed RSP-500 → enclosed LCM600, not open-frame LU500)
  keep.sort((a, b) => Number(a.secondary) - Number(b.secondary) || Number(a.oversized) - Number(b.oversized) || conf(a) - conf(b) || grade(a) - grade(b) || (a.pmax ?? 1e9) - (b.pmax ?? 1e9));
  info.pass = [...keep, ...info.pass.slice(40)];
  info.near.sort(nearOrder(info));
}

// ── rendering helpers ─────────────────────────────────────────────────────────
const fmt = (x, u = "") => (x == null ? "" : `${Math.round(Number(x) * 100) / 100}${u}`);
const REMOTE_RE = /remote\s*(?:on\s*\/\s*off|control|inhibit|enable)|\binhibit\b|\bps[_\s-]?on\b|\bon\s*\/\s*off\s+control|enable\s+(?:pin|signal|input)/i;
const cell = (v) =>
  String(v ?? "")
    .replace(/[[\]<>`*_#~\\]/g, "")
    .replace(/\|/g, "/")
    .replace(/\$/g, "USD ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Cross-category fallback (only when nothing of the competitor's own type passed): AC-input
 * open-frame / enclosed series whose datasheet reaches the competitor's voltage (a model or
 * the output adjustment) with at least its power — at convection when the competitor is
 * convection-cooled. Smallest suitable first; confirmed convection ratings first.
 */
async function crossCategoryCandidates(comp, info, pages = allProductPages()) {
  const f = comp.fields;
  const v = f.output_v?.v;
  if (!v || !info.watts || info.inType !== "ac" || !["adapter", "open_frame", "enclosed"].includes(info.cat)) return [];
  const pool = [];
  for (const page of pages) {
    if (isAccessory(page)) continue;
    const kind = aeKind(page);
    if (!kind || !["open_frame", "enclosed"].includes(kind.category) || kind.category === info.cat || kind.input !== "ac" || kind.linear) continue;
    const vr = voltageRange(page);
    if (vr && !(v >= vr[0] * 0.9 && v <= vr[1] * 1.1)) continue;
    const pmax = Number(spec(page, "Maximum Output Power (W)") || spec(page, "Output Power (W)"));
    if (!Number.isFinite(pmax) || pmax < info.watts || pmax > info.watts * 3) continue;
    pool.push({ page, kind, fails: ["form factor"], pmax, oversized: pmax > info.watts * 2.5 });
  }
  pool.sort((a, b) => a.pmax - b.pmax || a.page.name.localeCompare(b.page.name));
  const rows = pool.slice(0, 30);
  const docsOf = (r) => seriesDocs(r.page).slice(0, 2);
  const allDocs = rows.flatMap(docsOf);
  if (allDocs.length) await datasheetText(allDocs);
  const out = [];
  for (const r of rows) {
    let text = `${productPageText(r.page)}\n${allDocs.length ? await datasheetText(docsOf(r)) : ""}`;
    let vm = voltageMatch(text, v);
    // The adjustment range is often only in the technical reference (LPS360-M: datasheet
    // says "Adjustable main output", the TRN gives "-5% / +10%").
    if (!vm && /adjust/i.test(text)) {
      const trn = aeDocumentsForModel(r.page.name.replace(/\s+Series$/i, "")).docs.filter((d) => d.sha256 && d.typeKey === "technicalreference").slice(0, 1);
      if (trn.length) {
        // only the adjustment range from the TRN: its notes print limits ("the maximum output
        // voltage of 12V model is 16Vdc", NCF250) that are not a 16 V model
        text += `\n${await datasheetText(trn).catch(() => "")}`;
        vm = adjustmentMatch(text, v);
      }
    }
    if (!vm) continue;
    r.convW = convectionWattsIn(text);
    // a convection-cooled competitor needs its power without a fan
    if (info.cooling === "convection" && r.convW != null && r.convW < info.watts) continue;
    r.adjFrom = vm.from || null;
    r.literal = Boolean(vm.literal);
    r.hint = `different form factor (${CATEGORY_LABEL[r.kind.category]}) — integration needed${r.adjFrom ? `; ${r.adjFrom} V model set to ${v} V with its output adjustment` : ""}`;
    out.push(r);
  }
  const conf = (r) => (info.cooling === "convection" ? (r.convW != null ? 0 : 1) : 0);
  // printed model voltage → reached by the stated adjustment → only inside a wide range
  const strength = (r) => (r.literal ? 0 : r.adjFrom ? 1 : 2);
  out.sort((a, b) => strength(a) - strength(b) || conf(a) - conf(b) || a.pmax - b.pmax);
  return out;
}

/**
 * Shortlist for a competitor part: code filter + datasheet regex hints (Milvus text, no LLM)
 * + distributor lifecycle / stock / price (Mouser / DigiKey APIs, free). → null when the
 * competitor category is unknown.
 */
export async function aeCompetitorShortlist(comp = null, { max = 3 } = {}) {
  if (!comp?.fields?.category || comp.fields.category.v === "other") return null;
  comp.lifecycleText = LIFECYCLE_RANK(comp.market.lifecycle || comp.fields.lifecycle?.v || "") || "";
  if (comp.lifecycleText) comp.lifecycleText += comp.market.lifecycle ? " (distributor listing)" : " (manufacturer / web source)";
  const info = filterAeCatalogue(comp);
  await applyDatasheetHints(info, comp);
  const ctx = { cooling: info.cooling, watts: info.watts, inType: info.inType, cat: info.cat };
  let cands = info.pass.slice(0, max).map((r) => ({ ...r, status: "pass" }));
  // Max's pattern: when no AE part of the competitor's own type has its voltage, the main
  // pick is the electrically matching part of another form factor (adjustable open frame /
  // enclosed), and the same-type part is "only if <its voltage> is acceptable".
  const altForm = !cands.length ? await crossCategoryCandidates(comp, info) : [];
  if (altForm.length) {
    cands = [...altForm.slice(0, 2).map((r) => ({ ...r, status: "alt_form" })), ...info.near.slice(0, 1).map((r) => ({ ...r, status: "near" }))].slice(0, max);
  } else if (cands.length < 2) cands = [...cands, ...info.near.slice(0, 3 - cands.length).map((r) => ({ ...r, status: "near" }))];
  for (const c of cands) c.docs = seriesDocs(c.page);
  return { comp, info, ctx, cands };
}


const f0 = (comp, k, suffix = "") => (comp?.fields?.[k] ? `${fmt(comp.fields[k].v)}${suffix}` : "");

/** Competitor facts, one "Label: value" line each — only values that exist (writer + grounding evidence). */
export function competitorFactLines(sl) {
  if (!sl?.comp?.fields) return [];
  const { comp, ctx } = sl;
  const f = comp.fields;
  const v = (k, u = "") => (f[k] ? `${fmt(f[k].v)}${u}` : "");
  const power = [
    f.power_convection_w && `${fmt(f.power_convection_w.v)} W convection`,
    f.power_forced_w && `${fmt(f.power_forced_w.v)} W forced air${f.airflow ? ` (${f.airflow.v})` : ""}`,
    f.power_conduction_w && `${fmt(f.power_conduction_w.v)} W baseplate / conduction`,
    !f.power_convection_w && !f.power_forced_w && !f.power_conduction_w && f.power_rated_w && `${fmt(f.power_rated_w.v)} W`,
  ].filter(Boolean).join("; ");
  const rows = [
    ["Manufacturer", f.manufacturer?.v],
    ["What it is", f.description?.v],
    ["Type", f.category ? `${CATEGORY_LABEL[f.category.v]}${f.adapter_style ? ` (${f.adapter_style.v})` : ""}` : ""],
    ["Form factor", f.form_factor?.v],
    ["Input", `${INPUT_LABEL[ctx?.inType] || ""}${f.input_min_v && f.input_max_v ? ` ${fmt(f.input_min_v.v)}–${fmt(f.input_max_v.v)} V` : ""}`.trim()],
    ["Output voltage", v("output_v", " V")],
    ["Output adjustment", f.output_adj_min_v && f.output_adj_max_v ? `${fmt(f.output_adj_min_v.v)}–${fmt(f.output_adj_max_v.v)} V` : ""],
    ["Output power", power],
    ["Low-line power", f.power_lowline_w ? `${fmt(f.power_lowline_w.v)} W${f.lowline_range ? ` at ${f.lowline_range.v}` : ""}` : ""],
    ["Standby output", f.standby?.v],
    ["Operating temperature", f.temp_min_c || f.temp_max_c ? `${f.temp_min_c ? `${fmt(f.temp_min_c.v)} °C` : ""}${f.temp_min_c && f.temp_max_c ? " to " : ""}${f.temp_max_c ? `${f.temp_max_c.v >= 0 && !f.temp_min_c ? "up to " : ""}${fmt(f.temp_max_c.v)} °C` : ""}` : ""],
    ["Output connector / DC plug", f.connector?.v],
    ["AC inlet / plug", f.ac_plug?.v],
    ["Remote ON/OFF", f.remote_on_off ? (f.remote_on_off.v ? "Yes" : "No") : ""],
    ["Safety approvals", f.safety?.v || (f.medical?.v ? "Medical (IEC 60601-1)" : "")],
    ["Efficiency", v("efficiency_pct", " %")],
    ["Dimensions", f.dimensions?.v],
    ["Ordering-code suffixes", (comp.suffixFeatures || []).map((s) => `${s.suffix} = ${s.feature}`).join("; ")],
    ["Lifecycle", comp.lifecycleText],
    ["Distributor stock", (comp.market?.listings || []).filter((l) => l.stock != null).map((l) => `${l.distributor} ${l.stock}`).join("; ")],
    ["Distributor price", (comp.market?.listings || []).filter((l) => l.price).map((l) => `${l.distributor} ${l.price}`).join("; ")],
  ];
  return rows.filter(([, val]) => String(val ?? "").trim()).map(([k, val]) => `${k}: ${cell(val)}`);
}

/** Competitor facts as evidence text: the grounding check must not blank the competitor's own values. */
export function competitorEvidenceText(sl) {
  const lines = competitorFactLines(sl);
  return lines.length ? `COMPETITOR ${sl.comp.part} (manufacturer / distributor sources):\n${lines.join("\n")}` : "";
}

/** Query for the structured spec rows (aeSpecGrounding.loadAeSpecRows) of each AE candidate. */
export function competitorSpecQuery(sl) {
  const f = sl?.comp?.fields || {};
  return [
    "output voltage output power output current input voltage efficiency operating temperature derating cooling convection dimensions safety approvals isolation",
    f.standby ? "standby output" : "",
    f.remote_on_off?.v ? "remote on/off inhibit" : "",
    f.connector ? "connector" : "",
    sl?.ctx?.cat === "front_end" ? "hold-up power factor" : "",
  ].filter(Boolean).join(" ");
}

/** The AE series names to load structured spec rows for (main pick first). */
export function competitorSpecProducts(sl, max = 3) {
  return (sl?.cands || []).slice(0, max).map((c) => c.page.name.replace(/\s+Series$/i, "").trim());
}

/**
 * Writer block: the shortlist is binding; the answer has the Agent API's structure
 * (verdict → model comparison table → main pick spec table → differences → alternatives).
 * Values that are not in the sources are left out — never a "—" / "Not verified" cell.
 */
export function competitorWriterBlock(sl) {
  if (!sl) return "";
  const { comp, ctx, cands } = sl;
  const coolingTxt = ctx.cooling ? COOLING_LABEL[ctx.cooling].toLowerCase() : "";
  const facts = competitorFactLines(sl);
  const candLine = (c, i) => {
    const notes = [
      CATEGORY_LABEL[c.kind.category],
      spec(c.page, "Output Voltage Range (V)") && `outputs ${spec(c.page, "Output Voltage Range (V)")}`,
      c.pmax && `series max ${c.pmax} W`,
      c.convW != null && `datasheet convection rating ${c.convW} W`,
      c.status === "alt_form"
        ? `ELECTRICAL MATCH IN A DIFFERENT FORM FACTOR — ${c.hint}`
        : c.status === "near"
          ? `REQUIRES MODIFICATION: ${c.fails.join(", ")}${c.hint ? ` — ${c.hint}` : ""}`
          : c.oversized
            ? "passes, oversized"
            : "passes the filter",
    ].filter(Boolean);
    return `${i + 1}. ${c.page.name} (${notes.join("; ")})`;
  };
  const altForm = cands.some((c) => c.status === "alt_form");
  const compType = CATEGORY_LABEL[ctx.cat] || "the competitor's type";
  // How the Agent API reasons (studied on DT150PW160D / RSP-500-24 / ETSA160938U): electrical
  // match first (exact voltage, power ≥ with some headroom, same cooling), then form factor;
  // an alternative of another construction is named with what it costs to use it.
  const reasoning = altForm
    ? `SELECTION LOGIC FOR THIS ANSWER: no Advanced Energy ${compType.toLowerCase()} has the competitor's ${f0(comp, "output_v", " V")} output. The main pick is the electrical match in a different form factor — say plainly that it is NOT a ${compType.toLowerCase()} and needs integration (enclosure, wiring, cooling${cands[0]?.adjFrom ? `, output set to ${f0(comp, "output_v", " V")} with the adjustment` : ""}). Give the ${compType.toLowerCase()} candidate only as "choose it only if <its voltage> is acceptable". Bottom line: the electrical cross for a redesign, and ask Advanced Energy about a custom ${f0(comp, "output_v", " V")} ${compType.toLowerCase()} if the original form factor must stay.`
    : `SELECTION LOGIC: the main pick matches the competitor's output voltage, its power at the same cooling with modest headroom, and its construction (${compType.toLowerCase()}); state the headroom (e.g. "600 W vs 504 W") and any temperature derating that eats it. An alternative of another construction (open frame vs enclosed, fanless vs fan) is named with what changes.`;
  return [
    "COMPETITOR CROSS REFERENCE — this structure REPLACES the generic answer structure above.",
    `COMPETITOR PART ${comp.part} — verified facts (manufacturer / distributor sources; use only these for the competitor):`,
    ...facts.map((l) => `- ${l}`),
    cands.length
      ? [
          "AE CANDIDATES (server filtered by category → input → cooling → output voltage → power" + (ctx.watts ? ` ≥ ${fmt(ctx.watts)} W${coolingTxt ? ` ${coolingTxt}` : ""}` : "") + "), in this order:",
          ...cands.map(candLine),
          "Name ONLY these AE series. The first is the main pick unless its own datasheet in the sources contradicts a requirement — then say why and use the next one.",
          reasoning,
        ].join("\n")
      : `NO AE series passed the filter. Then IGNORE the ANSWER STRUCTURE below and write instead: (1) opening paragraph: "No Advanced Energy product in the indexed catalogue is a verified cross for **${comp.part}**" + the deciding requirement(s) (${[CATEGORY_LABEL[ctx.cat], INPUT_LABEL[ctx.inType] && `${INPUT_LABEL[ctx.inType]} input`, f0(comp, "output_v", " V output"), ctx.watts && `${fmt(ctx.watts)} W`].filter(Boolean).join(", ")}); (2) ## Competitor requirements — short bullets from the competitor facts; (3) ## Next step — ask Advanced Energy for a legacy / custom configuration, or relax a requirement (name which). Do NOT call any AE product "closest cross", do NOT make a comparison table, and do not list products of another category / input type / output voltage.`,
    `ANSWER STRUCTURE (professional, like a field applications engineer; concise — about 350 words outside the tables, no repetition between sections):
1. Opening paragraph, no heading: "The closest Advanced Energy cross for **${comp.part}** is **<AE ordering code or series>**" — use the full ordering code when the datasheet's ordering / model table shows the model for the competitor's output voltage (e.g. a model-number row that prints that voltage), else the series name. In the same paragraph give the 2–3 facts that make it match (output, power at the competitor's cooling, input, form) and the verdict in bold: **drop-in replacement** only if electrical, mechanical, connector and approvals all match; otherwise **functional cross, not a drop-in replacement** plus the main reasons.
2. ## Cross comparison — ONE table, one row per model: first row = ${comp.part} (Reference), then each AE candidate (ordering code when known), at most 3 AE rows. Columns: Model | 3–4 key specs that the sources give for EVERY row (e.g. Output, Power at ${coolingTxt || "its rating"}, Input range, Form / connector) | Match and key differences. Pick only columns that have a value in every row; a detail known for one model only goes into its "Match and key differences" text.
3. ## Key specifications: <main pick> — table Specification | Detail with at most 10 rows, only rows its datasheet gives (output, power and cooling condition, input, efficiency, operating temperature + derating, protections, safety approvals, dimensions, connectors …).
4. ## Differences to check before substitution — 3–5 bullets with a **bold label**, each giving both numbers (competitor vs AE) and what to do (connector / DC plug size, input low-line limit, temperature derating, mounting, standby / remote control, approvals).
5. ## Alternatives — one short bullet per other candidate: "**<model>:** choose it if …" with the number that decides it.
6. One closing line: **Bottom line:** which model to request first and what to confirm with Advanced Energy (availability, configured ordering code). AE prices are not published — quote required.`,
    `RULES: Never write "—", "-", "N/A", "Not verified", "not stated", "Not specified", "Not explicitly stated", "typical", "~" or a guess in any cell or sentence: a value that is not in the sources is simply left out (drop the row, or the column). Only when the user explicitly asked about that parameter, say once that the ${"<series>"} datasheet does not list it. Compare power at the competitor's cooling method${coolingTxt ? ` (${coolingTxt})` : ""}: a rating "with fan / CFM / LFM" is forced air and never counts as convection. A different connector / DC plug size is a real difference (new cable / mating connector), never "minor". -48 V is telecom DC, not HVDC; open frame ≠ PCB mount; desktop ≠ wall-plug adapter; CRPS ≠ M-CRPS. Front ends: check low-line (90–132 VAC) power. Competitor values come only from the competitor facts above; AE values only from the AE sources. Do not write a filter description, "series checked" counts or internal notes.`,
  ].join("\n");
}

/** Evidence: each candidate's own datasheet chunks (aeProductFinder.aeFinderEvidence shape). */
export function shortlistAsFinderResult(sl) {
  if (!sl?.cands?.length) return null;
  const ranked = sl.cands.filter((c) => c.docs?.length).map((c) => ({ page: { seriesTitle: c.page.name, series: c.page.name }, docs: c.docs }));
  return ranked.length ? { best: ranked[0], ranked } : null;
}

/** One-line competitor facts for the RAG query / writer (replaces the old sonar paragraph). */
export function competitorSummaryText(comp) {
  if (!comp?.fields) return "";
  return Object.entries(comp.fields)
    .filter(([k]) => !["description"].includes(k))
    .map(([k, f]) => `${k.replace(/_/g, " ")}: ${f.v}`)
    .concat(comp.suffixFeatures.map((s) => `suffix ${s.suffix} = ${s.feature}`))
    .join("; ")
    .slice(0, 1200);
}
