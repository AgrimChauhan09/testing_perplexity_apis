/**
 * Advanced Energy End-of-Life (EOL) Product Support database → cross reference.
 *
 * "Cross reference: F1109 …" was answered from datasheet chunks ("replacement not
 * named in the sources") although AE's own EOL table lists F1109 → 2505A. The table
 * (advancedenergy.com/en-us/support/end-of-life-product-support/, 5,307 models, CSV
 * export) is built into server/data/ae_eol_products.json by
 * perplexity/rochester/pipeline/src/advancedEnergy/buildAeSiteDocs.js (same rows are
 * also in Milvus, manufacturer_key "advanced_energy_eol").
 *
 * An AE turn that names a listed model AND asks about replacement / EOL / cross
 * reference (or runs in the cross_reference tool mode) is answered here, server-side,
 * with no LLM: the record verbatim, a classification derived only from AE's own
 * "Replacement Info" text, and the replacement's AE documents from the crawler
 * mapping. Nothing is invented: an empty field is shown as "Not published".
 * Kill switch: AE_EOL_LOOKUP=0.
 */
import fs from "node:fs";

import { aeDocumentsForModel } from "./aeConversation.js";
import { currentRagProfile } from "./ragProfile.js";

export const AE_EOL_PAGE_URL = "https://www.advancedenergy.com/en-us/support/end-of-life-product-support/";
const DATA_URL = new URL("./data/ae_eol_products.json", import.meta.url);

const keyOf = (s) => String(s || "").toLowerCase().replace(/[-/\s]/g, "");

let cache = { mtime: 0, byKey: null, rows: [] };

function eolIndex() {
  let mtime = 0;
  try {
    mtime = fs.statSync(DATA_URL).mtimeMs;
  } catch {
    return cache.byKey ? cache : { byKey: new Map(), rows: [] };
  }
  if (cache.byKey && cache.mtime === mtime) return cache;
  try {
    const rows = JSON.parse(fs.readFileSync(DATA_URL, "utf8")).rows || [];
    const byKey = new Map();
    for (const r of rows) {
      const k = keyOf(r.model);
      if (!k) continue;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(r);
    }
    cache = { mtime, byKey, rows };
  } catch (err) {
    console.warn("[AE EOL] database unavailable:", err?.message || err);
  }
  return cache.byKey ? cache : { byKey: new Map(), rows: [] };
}

export function aeEolLookupEnabled(env = process.env) {
  return !/^(0|false|off|no)$/i.test(String(env.AE_EOL_LOOKUP ?? "1").trim());
}

/**
 * EOL records of the models a text names: single tokens ("F1109", "LPT42-M",
 * "73-536-002") and 2–3 word names ("NAVIO MATCH NETWORK"). Exact model keys only.
 */
const UNIT_WORD = /^(?:k?w|watts?|m?a|amps?|v|vac|vdc|volts?|mv|hz|khz|mhz|mm|cm|in|inch(?:es)?|°?c|°?f|%|lfm|cfm|ms|g|kg|years?)$/i;

export function findEolRecords(text = "") {
  const { byKey } = eolIndex();
  if (!byKey.size) return [];
  const words = String(text || "")
    .replace(/[“”"'`*_()[\]{}<>,;:!?]+/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^[.]+|[.]+$/g, ""))
    .filter(Boolean);
  const found = [];
  const seen = new Set();
  const add = (k) => {
    if (seen.has(k) || !byKey.has(k)) return;
    seen.add(k);
    found.push(...byKey.get(k));
  };
  for (let n = 3; n >= 1; n--) {
    for (let i = 0; i + n <= words.length; i++) {
      const slice = words.slice(i, i + n);
      const k = keyOf(slice.join(""));
      // a bare number followed by a unit is a rating, not a model ("120 W", "24 V", "85 VAC")
      // (also "power convection w: 120" — the unit right before the number)
      if (n === 1 && /^\d+(?:\.\d+)?$/.test(slice[0]) && (UNIT_WORD.test(words[i + 1] || "") || UNIT_WORD.test(words[i - 1] || ""))) continue;
      // single tokens need a digit (no plain English word is a model); multi-word names are long
      if (n === 1 ? /\d/.test(k) && k.length >= 3 : k.length >= 10 && /[a-z]/.test(k)) add(k);
    }
  }
  return found;
}

/** Other EOL rows of the same base model ("F1109" → F1109H), for context. */
export function relatedEolRecords(record, limit = 6) {
  const { rows } = eolIndex();
  const base = keyOf(record?.model);
  if (base.length < 4) return [];
  return rows.filter((r) => keyOf(r.model) !== base && keyOf(r.model).startsWith(base)).slice(0, limit);
}

const NO_MODEL_RE = /^(?:consult(?:\s+factory)?|contact\b.*|no\s+replacement.*|n\/?a|none|tbd)$/i;

/**
 * Classification from AE's own replacement fields only:
 *   Drop-in               AE says direct / drop-in replacement, same footprint, or only the
 *                         orderable number / RoHS version changed
 *   Functional equivalent AE names a replacement model without a drop-in statement, or says
 *                         it is electrically / functionally equivalent in another form factor
 *   Similar               AE says "not a direct / drop-in replacement", or points to a series
 *                         / closest alternative for new designs
 *   No replacement        no model and no alternative named
 */
export function classifyEolRecord(r = {}) {
  const replacement = String(r.replacement || "").trim();
  const info = String(r.info || "").trim();
  const named = replacement && !NO_MODEL_RE.test(replacement);
  const notDirect = /\bnot\s+(?:a\s+)?(?:direct|drop[- ]?in)\b|\bno\s+(?:direct\s+replacement|form\/fit\/function)|there\s+is\s+no\s+direct/i;
  const functional = /function(?:al)?\s+equivalent|electrical\s+function|similar\s+conversion\s+function/i;
  const dropIn = /\bdirect\s+replacement|\bdrop[- ]?in\b|same\s+footprint|fits\s+on\s+the\s+.{0,20}footprint|rohs-?\d?\s+version\s+of\s+the\s+original|orderable\s+part\s+no\.?\s+changed/i;
  const pointer = /\bsee\s+\S+|planned\s+for|footprint|\breplacements\b|newer\s+alternative|new\s+designs|alternat(?:e|ive)\s+product|closest|close\s+equivalent|proposed\s+alternate|recommend|use\s+\S+/i;
  if (!named) {
    if (info && /\bdirect\s+replacement/i.test(info) && !notDirect.test(info)) return { label: "Drop-in", basis: `AE replacement info: "${info}"` };
    if (info && /\bcontact\s+ae|consult/i.test(info + " " + replacement)) return { label: "No replacement", basis: `No replacement model named — AE says: "${info || replacement}"` };
    if (info && pointer.test(info) && !/^no\s+replacement/i.test(info)) return { label: "Similar", basis: `No replacement model named; AE points to: "${info}"` };
    return { label: "No replacement", basis: info ? `AE replacement info: "${info}"` : "AE lists no replacement model for this product" };
  }
  if (functional.test(info)) return { label: "Functional equivalent", basis: `AE replacement info: "${info}"` };
  if (notDirect.test(info)) return { label: "Similar", basis: `AE replacement info: "${info}"` };
  if (dropIn.test(info)) return { label: "Drop-in", basis: `AE replacement info: "${info}"` };
  if (info && pointer.test(info)) return { label: "Similar", basis: `AE replacement info: "${info}"` };
  if (!info) {
    return {
      label: "Functional equivalent",
      basis: "AE names this model as the designated replacement but does not state drop-in (form-fit-function) compatibility",
    };
  }
  return { label: "Functional equivalent", basis: `AE-designated replacement; AE replacement info: "${info}"` };
}

const show = (v) => (String(v || "").trim() ? String(v).trim() : "Not published");
const safeUrl = (u) => String(u || "").replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20");
const cell = (v) => String(v || "").replace(/\|/g, "/").replace(/\s+/g, " ").trim();

/** AE documents (datasheet first) for a model, from the crawler mapping. */
function modelDocs(model = "") {
  if (!model || NO_MODEL_RE.test(model)) return { series: "", productUrl: "", docs: [] };
  const first = String(model).split(/\s+or\s+|,|\//i)[0].trim();
  const found = aeDocumentsForModel(first).docs || [];
  const order = { DataSheet: 0, TechnicalReference: 1, Manual: 2 };
  const docs = [...found].sort((a, b) => (order[a.documentType] ?? 5) - (order[b.documentType] ?? 5)).slice(0, 3);
  const top = docs[0] || {};
  return { series: top.seriesTitle || top.series || "", productUrl: top.productUrl || "", description: top.description || "", docs };
}

const docLabel = (d) => {
  const kind = String(d.documentType || "document").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return `${d.documentTitle || d.series || "AE document"} (${kind}, PDF)`;
};

/** Markdown answer for one EOL record (no LLM). */
export function renderEolAnswer(record, { userQuery = "" } = {}) {
  const brand = currentRagProfile()?.brand || "Advanced Energy";
  const cls = classifyEolRecord(record);
  const named = record.replacement && !NO_MODEL_RE.test(record.replacement);
  const repl = named ? modelDocs(record.replacement) : { docs: [] };
  const orig = modelDocs(record.model);
  const related = relatedEolRecords(record);
  const lines = [];

  // Verdict first — answers "is X the replacement of Y?" challenges too.
  const asked = named && keyOf(userQuery).includes(keyOf(record.replacement)) && keyOf(record.replacement).length >= 3;
  if (named) {
    lines.push(
      `${asked ? `**${record.replacement} is ${brand}'s listed replacement for ${record.model}.** ` : ""}**${record.model}** is an ${brand} product listed in ${brand}'s End-of-Life (EOL) Product Support database, and ${brand} names **${record.replacement}** as its replacement — classified here as **${cls.label}**.`
    );
  } else if (cls.label === "Similar") {
    lines.push(`**${record.model}** is an ${brand} product listed in ${brand}'s End-of-Life (EOL) Product Support database. No replacement model is named; ${brand} points to an alternative (see Replacement information) — classified as **Similar**.`);
  } else if (cls.label === "Drop-in") {
    lines.push(`**${record.model}** is an ${brand} product listed in ${brand}'s End-of-Life (EOL) Product Support database. ${brand}'s replacement information names a direct replacement (see below) — classified as **Drop-in**.`);
  } else {
    lines.push(`**${record.model}** is an ${brand} product listed in ${brand}'s End-of-Life (EOL) Product Support database. ${brand} lists **no replacement model** for it.`);
  }
  lines.push("");
  lines.push("| Field | Value |", "|---|---|");
  lines.push(`| Requested model | ${cell(record.model)} |`);
  lines.push(`| ${brand} product | Yes — ${cell(brand)} EOL database${record.category ? ` (${cell(record.category)})` : ""} |`);
  lines.push(`| Lifecycle status | ${cell(show(record.status))} |`);
  lines.push(`| Replacement model | ${named ? `**${cell(record.replacement)}**` : record.replacement ? cell(record.replacement) : "None listed"} |`);
  lines.push(`| Replacement information | ${cell(show(record.info))} |`);
  lines.push(`| Classification | **${cls.label}** |`);
  lines.push(`| Basis | ${cell(cls.basis)} |`);
  lines.push(`| EOL date | ${cell(show(record.date))} |`);
  lines.push(`| Last-time-buy (LTB) period | ${cell(show(record.ltb))} |`);
  if (named) {
    lines.push("");
    lines.push(`## Replacement: ${record.replacement}`);
    if (repl.series) lines.push(`- **Series:** ${repl.series}`);
    if (repl.description) lines.push(`- **${brand} description:** ${String(repl.description).replace(/\s+/g, " ").trim().slice(0, 400)}`);
    if (!repl.docs.length) lines.push(`- No ${brand} datasheet for ${record.replacement} is in the indexed document set — confirm availability with ${brand}.`);
    if (cls.label !== "Drop-in") {
      lines.push(
        `- **Before design-in:** ${brand} does not state drop-in compatibility${record.info ? ` ("${record.info}")` : ""}. Compare connector, frequency / power range, mounting and interface with the ${record.model} application using the ${record.replacement} datasheet.`
      );
    }
  }
  if (related.length) {
    lines.push("");
    lines.push(`## Related EOL entries`);
    for (const r of related) {
      const c = classifyEolRecord(r);
      lines.push(`- **${r.model}** — replacement: ${r.replacement && !NO_MODEL_RE.test(r.replacement) ? r.replacement : "none listed"}${r.info ? ` (${r.info})` : ""}; EOL ${show(r.date)}; ${c.label}`);
    }
  }
  const sources = [`- [${brand} End-of-Life Product Support](${AE_EOL_PAGE_URL}) — ${record.model}`];
  for (const d of repl.docs) sources.push(`- [${cell(docLabel(d))}](${safeUrl(d.datasheetUrl)}) — replacement ${record.replacement}`);
  if (repl.productUrl) sources.push(`- [${cell(repl.series || record.replacement)} series product page](${safeUrl(repl.productUrl)})`);
  for (const d of orig.docs.slice(0, 2)) sources.push(`- [${cell(docLabel(d))}](${safeUrl(d.datasheetUrl)}) — original ${record.model}`);
  lines.push("", "## Official sources", ...sources);
  return lines.join("\n");
}

// Replacement / lifecycle questions. A spec question about an EOL part ("F1109
// frequency range") stays on the datasheet RAG.
export const AE_EOL_INTENT_RE =
  /\b(?:cross[-\s]?ref\w*|replac\w*|repalc\w*|alt[a-z]*na[a-z]*tiv\w*|alternat\w*|equivalent|equivelent|substitut\w*|successor|eol|end[-\s]of[-\s]life|discontinu\w*|obsolete|last[-\s]time[-\s]buy|ltb|life\s*cycle|lifecycle|still\s+(?:available|active|in\s+production|made|sold)|status|drop[-\s]?in|migrat\w*|upgrade\s+path)\b/i;

/**
 * Deterministic EOL / cross-reference reply for an AE turn, or null.
 * toolMode "cross_reference" answers without the intent words.
 */
export function answerAeEolTurn(userQuery = "", { toolMode = "" } = {}) {
  if (!aeEolLookupEnabled() || currentRagProfile()?.id !== "ae") return null;
  const q = String(userQuery || "");
  if (toolMode !== "cross_reference" && !AE_EOL_INTENT_RE.test(q)) return null;
  const records = findEolRecords(q);
  if (!records.length) return null;
  // The model the question is about: the first listed one that is not just the
  // replacement of another listed model ("2505A is not alternative of F1109?").
  const replacementKeys = new Set(records.map((r) => keyOf(r.replacement)));
  const ordered = [...records.filter((r) => !replacementKeys.has(keyOf(r.model))), ...records.filter((r) => replacementKeys.has(keyOf(r.model)))];
  const uniq = [];
  const seen = new Set();
  for (const r of ordered) {
    const k = keyOf(r.model);
    if (!seen.has(k)) {
      seen.add(k);
      uniq.push(r);
    }
  }
  const parts = uniq.slice(0, 3).map((r) => renderEolAnswer(r, { userQuery: q }));
  const reply =
    parts.length === 1
      ? parts[0]
      : parts
          .map((p, i) => `### ${uniq[i].model}\n\n${p.replace(/\n## Official sources[\s\S]*$/, "")}`)
          .join("\n\n") + `\n\n## Official sources\n- [Advanced Energy End-of-Life Product Support](${AE_EOL_PAGE_URL})`;
  return { reply, records: uniq.slice(0, 3), classification: classifyEolRecord(uniq[0]).label };
}

/** True when the text names a model of the AE EOL database (middleware routing). */
export function mentionsEolModel(text = "") {
  return aeEolLookupEnabled() && findEolRecords(text).length > 0;
}
