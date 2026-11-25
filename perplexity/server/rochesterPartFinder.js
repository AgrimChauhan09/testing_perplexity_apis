/**
 * Part finder for Rochester chat turns resolved by the Conversational Query
 * Resolution Layer (rochesterIntentClassifier.js → intent.resolution):
 *   - task "find_parts"   "List some high side gate drivers with available stock"
 *   - task "replacement"  "I need a replacement for STM806SM6F"
 * Candidates come from the part-profile index (catalogue Technology Group /
 * Description / Package for every part with a datasheet in Milvus); stock and
 * price are always the LIVE catalogue values for the shortlisted ids. No web
 * search and no datasheet-chunk keyword guessing on these turns.
 */
import { fetchRochesterCatalogProducts, fetchRochesterCatalogRowsByIds } from "./rochesterCatalog.js";
import { partKey, profileFromCatalogProduct } from "./rochesterPartIndex.js";
import {
  deviceGroupPhrases,
  getPartProfile,
  partSourceMode,
  partSourceReady,
  replacementCandidates,
  requirementCandidates,
} from "./rochesterPartSource.js";
import { specRequirementText, verifySpecRequirements } from "./rochesterSpecVerify.js";

const pick = (snippet, label) => (String(snippet || "").match(new RegExp(`^${label}:\\s*(.+)$`, "mi")) || [])[1]?.trim() || "";

function liveFacts(row) {
  const s = row?.snippet || "";
  const stockTxt = pick(s, "Total inventory on hand");
  const stock = stockTxt === "" ? null : Number(String(stockTxt).replace(/[^0-9]/g, ""));
  return {
    mpn: pick(s, "Manufacturer OPN"),
    // "ANA; original manufacturer Analog" → "Analog"
    manufacturer: (() => {
      const m = pick(s, "Manufacturer");
      return (m.match(/original manufacturer\s+(.+)$/i) || [])[1]?.trim() || m;
    })(),
    description: pick(s, "Description"),
    package: pick(s, "Package"),
    availability: pick(s, "Availability"),
    stock: Number.isFinite(stock) ? stock : null,
    unitPrice: pick(s, "Unit price"),
    priceTiers: pick(s, "Price tiers"),
    url: row.url,
  };
}

const cell = (v) => String(v || "—").replace(/\|/g, "/").replace(/\s+/g, " ").trim().slice(0, 90) || "—";

/** Resolution usable by the finder (index loaded + enough to search on). */
export function partFinderApplies(intent) {
  const r = intent?.resolution;
  if (!r || process.env.ROCHESTER_PART_FINDER === "0") return false;
  // Candidate source: ROCHESTER_PART_INDEX=true (MongoDB) | false (live API) | file (in-memory).
  if (!partSourceReady()) return false;
  if (r.task === "replacement") return Boolean(r.replacementFor || intent.part);
  return Boolean(r.technologyGroups?.length || r.deviceType);
}

/**
 * @returns {Promise<null | { mode, rows, addendum, candidates: object[], original: object|null, requirements }>}
 */
/** Parts listed in the previous assistant answer (first column of its tables). */
export function partsShownInLastAnswer(messages = []) {
  const last = [...(Array.isArray(messages) ? messages : [])].reverse().find((m) => m?.role === "assistant");
  const text = typeof last?.content === "string" ? last.content : "";
  const out = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\|\s*\**([A-Z0-9][A-Z0-9#+/.\-]{3,40})\**\s*\|/);
    if (m && !/^(MPN|PART|---)/i.test(m[1])) out.push(m[1]);
  }
  return [...new Set(out)];
}

export async function runRochesterPartFinder({ intent, userQuery = "", clientConfig, messages = [] }) {
  if (!partFinderApplies(intent)) return null;
  const r = intent.resolution;
  const t0 = Date.now();
  // Follow-ups: "any other part?" / "from a different manufacturer?" exclude what was already shown.
  const shown = r.excludeShownParts || r.differentManufacturer ? partsShownInLastAnswer(messages) : [];
  const shownProfiles = (await Promise.all(shown.slice(0, 12).map((m) => getPartProfile(m, { clientConfig }).catch(() => null)))).filter(Boolean);
  const excludeKeys = shown;
  // A named manufacturer ("only from Texas Instruments") wins over "different manufacturer".
  const excludeManufacturers =
    r.differentManufacturer && !r.manufacturer ? [...new Set(shownProfiles.map((p) => p.manufacturer).filter(Boolean))] : [];
  let original = null;
  let pool = [];
  let specChecked = null;
  if (r.task === "replacement") {
    const target = r.replacementFor || intent.part;
    // The part to replace may have no datasheet in Milvus (not in the index): take its live catalogue record.
    let originalProfile = await getPartProfile(target, { clientConfig }).catch(() => null);
    if (!originalProfile || partKey(originalProfile.mpn) !== partKey(target)) {
      const live = await fetchRochesterCatalogProducts({ query: target, clientConfig }).catch(() => []);
      const exact = live.find((p) => partKey(p?.fields?.ProductCode?.value ?? p?.fields?.ProductCode) === partKey(target)) || live[0];
      if (exact) originalProfile = profileFromCatalogProduct(exact);
    }
    const out = await replacementCandidates(target, { limit: 14, originalProfile, excludeKeys, excludeManufacturers }, { clientConfig });
    original = out.original;
    pool = out.candidates;
    if (!original) return null;
  } else {
    pool = await requirementCandidates({
      groups: r.technologyGroups,
      // The resolver sometimes repeats the group name as device type: add the group's own description phrase.
      deviceTerms: [...new Set([...(r.deviceType ? [r.deviceType] : []), ...deviceGroupPhrases(r.technologyGroups)])],
      mustTerms: r.mustTerms,
      packageHint: r.packageHint,
      manufacturer: r.manufacturer,
      preferInStock: true,
      excludeKeys,
      excludeManufacturers,
      // Numeric requirements are checked in the datasheets: start from a wider pool.
      limit: r.specRequirements?.length ? 60 : 24,
      // 410k parts, only ~45k with a datasheet in Milvus: without this the 60-part pool
      // was mostly unverifiable parts (600V gate drivers: 10 verified → 1).
      requireDocs: Boolean(r.specRequirements?.length),
    }, { clientConfig });
    if (r.specRequirements?.length && pool.length) {
      const before = pool.length;
      pool = await verifySpecRequirements(pool, r.specRequirements).catch((err) => {
        console.warn("[Rochester part finder] spec check failed:", err?.message || err);
        return [];
      });
      specChecked = { before, after: pool.length };
    }
  }
  if (!pool.length) {
    return {
      mode: r.task,
      rows: [],
      candidates: [],
      original,
      requirements: r,
      addendum: noMatchAddendum(r, original),
    };
  }
  const ids = [...(original ? [original.productId] : []), ...pool.slice(0, 16).map((p) => p.productId)];
  const { rows } = await fetchRochesterCatalogRowsByIds({ productIds: ids, clientConfig });
  const catalogRows = rows.filter((x) => x.sourceType === "catalog");
  const byKey = new Map(catalogRows.map((x) => [partKey(liveFacts(x).mpn), x]));
  const origRow = original ? byKey.get(partKey(original.mpn)) : null;
  let candidates = pool
    .map((p) => {
      const row = byKey.get(partKey(p.mpn));
      return row ? { profile: p, row, live: liveFacts(row) } : null;
    })
    .filter(Boolean);
  const inStock = candidates.filter((c) => (c.live.stock || 0) > 0);
  let stockNote = "";
  if (r.inStockRequired) {
    if (inStock.length) candidates = inStock;
    else stockNote = "None of the matching parts has sellable stock right now — say so and list the closest matches with their availability.";
  } else {
    candidates.sort((a, b) => ((b.live.stock || 0) > 0) - ((a.live.stock || 0) > 0));
  }
  candidates = candidates.slice(0, 10);
  const keep = new Set(candidates.map((c) => c.row.url));
  if (origRow) keep.add(origRow.url);
  const keepMpns = new Set([...candidates.map((c) => partKey(c.live.mpn)), origRow ? partKey(liveFacts(origRow).mpn) : ""]);
  const evidence = rows.filter((x) => keep.has(x.url) || (x.sourceType === "datasheet" && keepMpns.has(partKey(x.listProductMpn))));
  console.info(
    "[Rochester part finder] " +
      JSON.stringify({
        task: r.task,
        source: partSourceMode(),
        groups: r.technologyGroups,
        device: r.deviceType,
        must: r.mustTerms,
        inStockRequired: r.inStockRequired,
        pool: pool.length,
        live: catalogRows.length,
        shown: candidates.length,
        original: original?.mpn || null,
        excluded: excludeKeys.length,
        spec: r.specRequirements?.length ? { req: specRequirementText(r.specRequirements), ...specChecked } : undefined,
        excludedManufacturers: excludeManufacturers,
        ms: Date.now() - t0,
      })
  );
  return {
    mode: r.task,
    rows: evidence,
    candidates,
    original: original ? { profile: original, live: origRow ? liveFacts(origRow) : null } : null,
    requirements: r,
    addendum: buildAddendum({ r, candidates, original, origRow, stockNote, userQuery }),
    table: renderCandidateTable(r.task, candidates),
  };
}

function requestLine(r) {
  return [
    r.deviceType && `device type: ${r.deviceType}`,
    r.technologyGroups?.length && `catalogue groups: ${r.technologyGroups.join(", ")}`,
    r.mustTerms?.length && `required: ${r.mustTerms.join(", ")}`,
    r.specRequirements?.length && `datasheet-verified: ${specRequirementText(r.specRequirements)}`,
    r.packageHint && `package: ${r.packageHint}`,
    r.manufacturer && `manufacturer: ${r.manufacturer}`,
    r.inStockRequired && "in stock only",
    r.quantity && `quantity: ${r.quantity}`,
  ]
    .filter(Boolean)
    .join("; ");
}

function noMatchAddendum(r, original) {
  return [
    "PART FINDER (Rochester catalogue part index):",
    r.task === "replacement"
      ? `No catalogue part in the same technology group with a similar description was found for ${original?.mpn || r.replacementFor}.`
      : `No catalogue part matched: ${requestLine(r)}${r.specRequirements?.length ? " (numeric requirements were checked in each candidate's datasheet)" : ""}.`,
    "Say that plainly, suggest how to widen the search (other package, without a required word, other manufacturer), and do not list parts that are not in the evidence.",
  ].join("\n");
}

function matchText(c) {
  const m = c.profile._match || {};
  return (
    [m.sameFamily && "same family", m.sameCoreNumber && "same core part number (likely second source)", m.samePackageFamily && "same package family", m.samePinCount && "same pin count", m.sharedSpecs && `${m.sharedSpecs} shared spec value(s)`]
      .filter(Boolean)
      .join(", ") || "same catalogue group"
  );
}

const fmtStock = (n) => (n == null ? "not shown" : Number(n).toLocaleString("en-US"));

/**
 * The candidate table rendered by the server (stock / price exactly as the live
 * catalogue returned them). It replaces the writer's table, which sometimes
 * dropped the Stock column or re-ordered rows.
 */
export function renderCandidateTable(task, candidates = []) {
  const rows = (candidates || []).slice(0, 8);
  if (!rows.length) return "";
  const NL = String.fromCharCode(10);
  if (task === "replacement") {
    return [
      "| MPN | Manufacturer | Description | Package | Why it is close | Stock | Unit price |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...rows.map((c) => `| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | ${cell(matchText(c))} | ${fmtStock(c.live.stock)} | ${cell(c.live.unitPrice)} |`),
    ].join(NL);
  }
  return [
    ...(rows.some((c) => c.profile?._spec)
      ? [
          "| MPN | Manufacturer | Description | Package | Datasheet rating | Stock | Unit price |",
          "| --- | --- | --- | --- | --- | --- | --- |",
          ...rows.map((c) => `| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | ${cell(specCell(c))} | ${fmtStock(c.live.stock)} | ${cell(c.live.unitPrice)} |`),
        ]
      : [
          "| MPN | Manufacturer | Description | Package | Stock | Unit price |",
          "| --- | --- | --- | --- | --- | --- |",
          ...rows.map((c) => `| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | ${fmtStock(c.live.stock)} | ${cell(c.live.unitPrice)} |`),
        ]),
  ].join(NL);
}

/** "625 V (p. 3)" — the verified datasheet value(s) of a spec-checked candidate. */
function specCell(c) {
  return (c.profile?._spec || []).map((s) => `${s.found}${s.page ? ` (p. ${s.page})` : ""}`).join("; ") || "—";
}

/** Swap the first markdown table of an answer for the server table (insert after the first paragraph if none). */
export function replaceFirstMarkdownTable(text = "", table = "") {
  if (!table) return text;
  const NL = String.fromCharCode(10);
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const lines = String(text || "").split(NL);
  const start = lines.findIndex(isRow);
  if (start < 0) {
    const para = String(text).indexOf(NL + NL);
    return para > 0 ? `${text.slice(0, para)}${NL}${NL}${table}${text.slice(para)}` : `${text}${NL}${NL}${table}`;
  }
  let end = start;
  while (end + 1 < lines.length && isRow(lines[end + 1])) end++;
  return [...lines.slice(0, start), ...table.split(NL), ...lines.slice(end + 1)].join(NL);
}

function buildAddendum({ r, candidates, original, origRow, stockNote }) {
  const lines = [];
  const checked = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
  if (r.task === "replacement") {
    const o = origRow ? liveFacts(origRow) : null;
    lines.push(
      `PART FINDER — REPLACEMENT CANDIDATES (Rochester catalogue part index; live stock / price checked ${checked}).`,
      `ORIGINAL PART: ${original.mpn} — ${original.manufacturer} — ${o?.description || original.description} — package ${o?.package || original.package} — catalogue group ${original.group || "?"} — live stock ${o?.stock ?? "unknown"}${o?.unitPrice ? ` — unit price ${o.unitPrice}` : ""}.`,
      "Candidates are parts of the same catalogue technology group with the most similar catalogue description (same spec values / package family ranked first). They are NOT verified drop-in replacements: electrical limits, thresholds, pinout and package must be checked against both datasheets.",
      "",
      "| MPN | Manufacturer | Description | Package | Match | Live stock | Unit price |",
      "|---|---|---|---|---|---|---|"
    );
    for (const c of candidates) {
      const m = c.profile._match || {};
      const match = [m.sameFamily && "same family", m.sameCoreNumber && "same core part number (likely second source)", m.samePackageFamily && "same package family", m.samePinCount && "same pin count", m.sharedSpecs && `${m.sharedSpecs} shared spec value(s)`]
        .filter(Boolean)
        .join(", ");
      lines.push(`| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | ${cell(match || "same group")} | ${c.live.stock ?? "not shown"} | ${cell(c.live.unitPrice)} |`);
    }
    lines.push(
      "",
      "ANSWER RULES FOR THIS TURN (they override any general rule about omitting stock or price — availability is part of choosing a replacement):",
      `- Open with 1-2 sentences: what ${original.mpn} is (from its catalogue description) and that these are candidate alternatives from Rochester's catalogue.`,
      "- Then ## Candidate alternatives — ONE table with EXACTLY these 7 columns: MPN | Manufacturer | Description | Package | Why it is close | Stock | Unit price. The Stock column is required (live stock from the rows above; 0 = out of stock). Use only the rows above, in that order; up to 8 rows.",
      "- Then ## Before you switch — 2-4 bullets on what to verify in the datasheets (threshold / voltage, timing, pinout, package, temperature grade). Never call a candidate a drop-in replacement unless the table says same family AND same package family.",
      `- If ${original.mpn} itself is in stock, say so in one sentence (the user may not need a replacement).`,
      "- Stock and prices are live catalogue values; never invent other parts, specs or prices."
    );
  } else {
    lines.push(
      `PART FINDER — CATALOGUE MATCHES (Rochester catalogue part index; live stock / price checked ${checked}).`,
      `REQUEST: ${requestLine(r)}.`,
      "",
      "| MPN | Manufacturer | Description | Package | Datasheet evidence | Live stock | Unit price |",
      "|---|---|---|---|---|---|---|"
    );
    for (const c of candidates) {
      const ev = (c.profile?._spec || []).map((s) => `${s.found}${s.page ? ` p.${s.page}` : ""}: "${s.evidence}"`).join("; ");
      lines.push(`| ${cell(c.live.mpn)} | ${cell(c.live.manufacturer)} | ${cell(c.live.description)} | ${cell(c.live.package)} | ${String(ev || "—").replace(/\|/g, "/").slice(0, 160)} | ${c.live.stock ?? "not shown"} | ${cell(c.live.unitPrice)} |`);
    }
    if (stockNote) lines.push("", stockNote);
    lines.push(
      "",
      "ANSWER RULES FOR THIS TURN (they override any general rule about omitting stock or price):",
      "- Open with 1-2 sentences restating the request (device type and requirements from THIS message).",
      "- Then ONE table: MPN | Manufacturer | Description | Package | Stock | Unit price — only the rows above, in that order (up to 8). Bold nothing inside the table.",
      r.inStockRequired ? "- The user asked for available stock: every listed part must show its stock number; do not add out-of-stock parts." : "- Mention which parts are in stock.",
      "- Add 1-3 short selection notes only from the descriptions (driver count, high/low side, package). Never invent specs or prices.",
      "- End with one next-step question (e.g. voltage / current / package to narrow the list, or quantity for pricing)."
    );
  }
  return lines.join("\n");
}
