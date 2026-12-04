/**
 * Perplexity-style parametric research presentation (structure + fallbacks).
 */
import {
  isDirectDatasheetPdfUrl,
  sanitizeCitationUrl,
} from "../rochester/server/answer/rochesterDatasheetUrl.js";

function stripValidationFooter(snippet = "") {
  return String(snippet || "")
    .split("[Parametric validation")[0]
    .trim();
}

function isRealVerifiedHit(r = {}) {
  return (
    r.parametricValidation?.tier === "verified" &&
    r.title &&
    !/note|match \(verified\)/i.test(r.title)
  );
}

/** Hits strong enough to recommend (verified tier after validation rules). */
export function presentableParametricHits(searchResults = [], requirements = {}) {
  return (searchResults || []).filter((r) => {
    if (!r.parametricValidation || !r.title || /note|match \(verified\)/i.test(r.title)) {
      return false;
    }
    if (r.parametricValidation.tier === "verified") return true;
    if (r.parametricValidation.tier === "rejected") return false;
    const failures = r.parametricValidation.failures || [];
    if (failures.length) return false;
    const passes = r.parametricValidation.passes || [];
    const cat = requirements.productCategory ?? requirements.product_category;
    if (cat === "discrete_mosfet") {
      return passes.some((p) => /Vds/i.test(p));
    }
    if (cat === "microcontroller") {
      return (
        passes.some((p) => /Flash|microcontroller MPN|low-power MCU/i.test(p)) &&
        !failures.length
      );
    }
    if (cat === "linear_ldo" || requirements.requireLdo) {
      return passes.some((p) => /^Vout/i.test(p)) && passes.some((p) => /^Iout/i.test(p));
    }
    return passes.length >= 2;
  });
}

export function verifiedParametricHits(searchResults = []) {
  return (searchResults || []).filter(isRealVerifiedHit);
}

/** PDF URLs from verified RAG rows (manufacturer datasheets allowed). */
export function parametricRagCitationUrls(searchResults = []) {
  const urls = [];
  for (const hit of verifiedParametricHits(searchResults)) {
    const url = sanitizeCitationUrl(String(hit.url || hit.link || "").trim());
    if (url && isDirectDatasheetPdfUrl(url)) urls.push(url);
  }
  return [...new Set(urls)];
}

export function buildParametricDatasheetSourcesMarkdown(searchResults = []) {
  const lines = [];
  for (const hit of verifiedParametricHits(searchResults).slice(0, 3)) {
    const url = sanitizeCitationUrl(String(hit.url || "").trim());
    if (!url || !isDirectDatasheetPdfUrl(url)) continue;
    const mpn = String(hit.title || "Part").trim();
    lines.push(`- [${mpn} datasheet (PDF)](${url})`);
  }
  return lines.length ? lines.join("\n") : "";
}

function productCategoryLabel(requirements = {}) {
  const cat = requirements.productCategory ?? requirements.product_category;
  if (cat === "discrete_mosfet") return "N-channel logic-level MOSFET";
  if (cat === "op_amp") return "operational amplifier";
  if (cat === "microcontroller") return "microcontroller";
  if (requirements.requireLdo || cat === "linear_ldo") return "fixed-output linear LDO";
  return String(requirements.productType || "component").trim() || "component";
}

export function buildParametricResearchOpening(lead = {}, requiredV = null, requirements = {}) {
  const mpn = String(lead.title || "").trim();
  if (!mpn) return "";

  const cat = requirements.productCategory ?? requirements.product_category;
  const label = productCategoryLabel(requirements);

  if (cat === "discrete_mosfet") {
    const loadV = requirements.loadVoltageV ?? requirements.load_voltage_v;
    const gateV = requirements.gateDriveV ?? requirements.gate_drive_v;
    const ima = requirements.minLoadCurrentMa ?? requirements.min_load_current_ma;
    const needParts = [
      loadV != null ? `a **${loadV} V** load rail` : null,
      gateV != null ? `**${gateV} V** logic-level gate drive` : "logic-level gate drive",
      ima != null ? `at least **${ima} mA** switch current` : null,
    ].filter(Boolean);
    const needLine =
      needParts.length ?
        `You need an **N-channel MOSFET** for ${needParts.join(", ")}.`
      : "You need a discrete MOSFET for the switching conditions described in your message.";
    return (
      `${needLine}\n\n` +
      `**${mpn}** is a verified **${label}** that meets those constraints on paper — the overview below summarises the electrical highlights from Rochester's technical records for this SKU.`
    );
  }

  if (cat === "microcontroller") {
    const flashKb = requirements.minFlashKb ?? requirements.flash_kb;
    const needLine = flashKb
      ? `You need a **microcontroller** with at least **${flashKb} KB** of program flash.`
      : `You need a **microcontroller** that meets the requirements in your message.`;
    return (
      `${needLine}\n\n` +
      `**${mpn}** is a verified **${label}** that meets those requirements; the key parameters from its datasheet are listed below.`
    );
  }

  const vout = requiredV ?? requirements.outputVoltageV ?? requirements.output_voltage_v;
  const voutTxt = vout != null ? `**${vout} V**` : "your target";
  const ima =
    requirements.minOutputCurrentMa != null ?
      ` at least **${requirements.minOutputCurrentMa} mA**`
    : "";
  const vin =
    requirements.inputVoltageV != null ? ` from a **${requirements.inputVoltageV} V** input` : "";
  const needLine =
    vout != null && requirements.minOutputCurrentMa != null ?
      `You asked for a ${voutTxt} fixed linear regulator that can deliver${ima}${vin}.`
    : `You asked for a fixed-output linear regulator${ima}${vin}.`;

  return (
    // Fallback only; no invented application claims ("typical post-regulation
    // point for logic…") — just the requirement and the verified part.
    `${needLine}\n\n` +
    `**${mpn}** is a verified **${label}** that meets those requirements; the key parameters from its datasheet are listed below.`
  );
}

/** @deprecated use buildParametricResearchOpening */
export function buildParametricVerifiedOpening(lead, requiredV, requirements) {
  return buildParametricResearchOpening(lead, requiredV, requirements);
}

/** Requirement summary from parsed + conversation constraints (generic, all categories). */
function requirementSummary(r = {}) {
  const cat = r.productCategory ?? r.product_category;
  const parts = [];
  if (r.productType) parts.push(`device: ${r.productType}`);
  if (cat === "discrete_mosfet") {
    if (r.loadVoltageV != null) parts.push(`load ${r.loadVoltageV} V`);
    if (r.gateDriveV != null) parts.push(`gate drive ${r.gateDriveV} V`);
    if (r.minLoadCurrentMa != null) parts.push(`load current ≥ ${r.minLoadCurrentMa} mA`);
  } else {
    if (r.outputVoltageV != null) parts.push(`output ${r.outputVoltageV} V`);
    if (r.minOutputCurrentMa != null) parts.push(`output current ≥ ${r.minOutputCurrentMa} mA`);
    if (r.inputVoltageV != null) parts.push(`input ${r.inputVoltageV} V`);
    if (r.requireLdo) parts.push("linear LDO");
  }
  if (r.minFlashKb != null) parts.push(`flash ≥ ${r.minFlashKb} KB`);
  if (r.tempMinC != null) parts.push(`operating temperature down to ${r.tempMinC} °C`);
  if (r.tempMaxC != null) parts.push(`operating temperature up to ${r.tempMaxC} °C`);
  if (r.manufacturerHint) parts.push(`manufacturer: ${r.manufacturerHint}`);
  if (r.requireInStock) parts.push("must be in stock at Rochester (live sellable units > 0)");
  return parts.join("; ") || "see the user's messages";
}

/**
 * Extra user-message block for a parametric turn: accumulated requirements +
 * verified candidate excerpts. The LLM writes the answer to the LATEST message;
 * there is no fixed answer template (the old fast path answered every
 * follow-up with the same canned text).
 *
 * @param {{ userQuery?: string, isFollowUp?: boolean }} [turn]
 */
export function buildParametricTurnAddendum(searchResults = [], requirements = {}, turn = {}) {
  const verified = presentableParametricHits(searchResults, requirements);
  const latest = String(turn.userQuery || "").trim();
  const lines = [
    "PARAMETRIC SEARCH CONTEXT — use as evidence; do not paste this block verbatim.",
    `Accumulated requirements: ${requirementSummary(requirements)}.`,
    "Voice: first-party Rochester Electronics technical researcher — never say \"indexed evidence\", \"third party\", \"verdict\", or \"(OFFICIAL DATASHEET PDF)\" in the user-facing answer.",
    "State the product category correctly (MOSFET vs LDO vs MCU vs op amp). Use only values printed in the excerpts below; when a value is not there, say the datasheet excerpts do not show it.",
    "Do NOT invent alternatives or list parts that are not among the verified candidates below.",
  ];
  if (turn.isFollowUp && latest) {
    lines.push(
      "",
      `FOLLOW-UP TURN. The user's latest message is: "${latest}".`,
      "Answer THAT message first and directly. A comparison question (e.g. lowest dropout, lowest quiescent current) → compare every verified candidate on that parameter using the values in its excerpt and name the best one. A new constraint (e.g. operating at −40 °C) → say which candidates meet it, quoting the datasheet value. Do not repeat the previous answer's wording or structure.",
      "Context: this search was re-run with all accumulated requirements, so the verified candidates below are the current best matches and may differ from parts named in earlier answers."
    );
  } else {
    lines.push(
      "",
      "Structure: one paragraph restating the user's engineering goal with bold key numbers; one paragraph recommending the best verified MPN and why it fits; then ## Technical overview — {MPN} with `- **Label:** value` bullets (no Attribute | Value tables). Add ## Design note (plain-English single-line power estimate, no LaTeX) only when Vin, Vout and load current are known."
    );
  }
  verified.slice(0, 3).forEach((hit, i) => {
    lines.push(
      "",
      `${i === 0 ? "VERIFIED CANDIDATE 1 (best ranked)" : `VERIFIED CANDIDATE ${i + 1}`}: ${hit.title}`,
      `Validation: ${(hit.parametricValidation?.passes || []).join("; ") || "meets the parsed requirements"}`,
      "Excerpt:",
      stripValidationFooter(hit.snippet).slice(0, i === 0 ? 2600 : 1600)
    );
    const ds = sanitizeCitationUrl(hit.url || "");
    if (ds && isDirectDatasheetPdfUrl(ds)) {
      lines.push(`Datasheet URL (for sources — do not paste the raw URL in the body): ${ds}`);
    }
  });
  if (!verified.length) {
    lines.push("", "No candidate was verified against all requirements — say so plainly and state which requirement could not be confirmed.");
  }
  return lines.join("\n");
}

function extractFirstMatch(blob, re) {
  const m = String(blob || "").match(re);
  return m ? m[0].replace(/\s+/g, " ").trim() : null;
}

function buildTechnicalOverviewBullets(lead, requirements = {}) {
  const mpn = String(lead?.title || "").trim();
  if (!mpn) return "";
  const blob = stripValidationFooter(lead.snippet);
  const passes = lead.parametricValidation?.passes || [];
  const cat = requirements.productCategory ?? requirements.product_category;
  const bullets = [`- **Part number:** **${mpn}**`];

  if (cat === "discrete_mosfet") {
    bullets.push(`- **Product category:** ${productCategoryLabel(requirements)}`);
    for (const p of passes) {
      if (/^Vds/i.test(p)) bullets.push(`- **Drain-source voltage (VDS):** ${p.replace(/^Vds supports\s*/i, "")}`);
      else if (/^Id/i.test(p)) bullets.push(`- **Continuous drain current:** ${p.replace(/^Id\s*≥?\s*/i, "≥ ")}`);
      else if (/gate|logic/i.test(p)) bullets.push(`- **Gate drive:** ${p}`);
    }
    const rds = extractFirstMatch(blob, /\b(\d+(?:\.\d+)?)\s*mΩ\b/i);
    if (rds) bullets.push(`- **On-resistance (RDS(on)):** ${rds}`);
    const pkg = extractFirstMatch(blob, /\b(LFPAK[^,\s]{0,12}|DPAK|SOT-23|TO-252)\b/i);
    if (pkg) bullets.push(`- **Package:** ${pkg}`);
  } else if (cat === "microcontroller") {
    bullets.push(`- **Product category:** ${productCategoryLabel(requirements)}`);
    for (const p of passes) {
      if (/^Flash/i.test(p)) bullets.push(`- **Program flash:** ${p.replace(/^Flash\s*≥?\s*/i, "≥ ")}`);
      else if (/^Tmin/i.test(p)) bullets.push(`- **Operating temperature:** ${p.replace(/^Tmin\s*/i, "min ")}`);
      else if (/low-power/i.test(p)) bullets.push(`- **Power profile:** ${p}`);
    }
    const flash = extractFirstMatch(blob, /\b(\d+)\s*k(?:b|bytes?)\s*(?:of\s+)?flash\b/i);
    if (flash && !bullets.some((b) => /flash/i.test(b))) {
      bullets.push(`- **Program flash (from records):** ${flash}`);
    }
    const core = extractFirstMatch(blob, /\b(Cortex-M[0-9][^,\s]{0,8})\b/i);
    if (core) bullets.push(`- **Core:** ${core}`);
    const pkg = extractFirstMatch(blob, /\b(LQFP-\d+|UFQFPN|WLCSP|LQFP\d+)\b/i);
    if (pkg) bullets.push(`- **Package:** ${pkg}`);
  } else {
    bullets.push("- **Product category:** Low-dropout linear regulator (LDO)");
    const outV = requirements.outputVoltageV ?? requirements.output_voltage;
    if (outV != null) bullets.push(`- **Fixed output voltage:** **${outV} V**`);

    for (const p of passes) {
      if (/^Iout/i.test(p)) bullets.push(`- **Maximum output current:** ${p.replace(/^Iout\s*≥?\s*/i, "≥ ")}`);
      else if (/^Vin/i.test(p)) bullets.push(`- **Input / supply:** ${p.replace(/^Vin supports\s*/i, "")}`);
      else if (/^linear/i.test(p)) bullets.push("- **Topology:** Linear LDO");
    }

    const vinRange = extractFirstMatch(
      blob,
      /(?:input|vin)[\s\S]{0,30}?(\d+(?:\.\d+)?)\s*(?:v\s*)?[-–to]+\s*(\d+(?:\.\d+)?)\s*v/i
    );
    if (vinRange && !bullets.some((b) => /input/i.test(b))) {
      bullets.push(`- **Input voltage range:** ${vinRange}`);
    }

    const dropout = extractFirstMatch(blob, /\b(\d+(?:\.\d+)?)\s*mv\b[\s\S]{0,40}dropout/i);
    if (dropout) bullets.push(`- **Dropout (from records):** ${dropout}`);

    const pkg = extractFirstMatch(blob, /\b(SOT-23|SOT-223|TO-252|WSON|QFN[^,\s]{0,20}|SOIC[^,\s]{0,12})\b/i);
    if (pkg) bullets.push(`- **Package:** ${pkg}`);
  }

  return [`## Technical overview — ${mpn}`, "", ...bullets, ""].join("\n");
}

function buildDesignNote(requirements = {}) {
  const cat = requirements.productCategory ?? requirements.product_category;
  if (cat === "discrete_mosfet") return "";
  const vin = requirements.inputVoltageV ?? requirements.input_voltage_v;
  const vout = requirements.outputVoltageV ?? requirements.output_voltage;
  const ima = requirements.minOutputCurrentMa ?? requirements.minimum_output_current_ma;
  if (vin == null || vout == null || ima == null) return "";
  const iA = ima / 1000;
  const pd = (vin - vout) * iA;
  const pdRounded = Math.round(pd * 1000) / 1000;
  return [
    "## Design note",
    "",
    `With **${vin} V** in, **${vout} V** out, and **${ima} mA** load, expect about **P_D = (${vin} V - ${vout} V) x ${iA} A = ${pdRounded} W** in the regulator. That is meaningful dissipation for a small package — confirm copper area, airflow, and ambient temperature against the full datasheet thermal data (*Not specified in available data* in the excerpt alone).`,
  ].join("\n");
}

export function buildParametricResearchSkeleton(searchResults = [], requirements = {}) {
  const verified = presentableParametricHits(searchResults, requirements);
  if (!verified[0]) return "";
  const chunks = [
    buildTechnicalOverviewBullets(verified[0], requirements),
    buildDesignNote(requirements),
  ].filter(Boolean);
  return chunks.join("\n\n");
}

const THIRD_PARTY_PROSE_RE =
  /\b(?:A direct fit from indexed\s*\*\*\(OFFICIAL DATASHEET PDF\)\*\* evidence is|indexed\s*\*\*\(OFFICIAL DATASHEET PDF\)\*\*)\b/gi;

const VERDICT_OPENER_RE = /^\*\*Verdict:\*\*[^\n]*\n+/im;

function nextNonEmptyLine(lines, start) {
  for (let j = start; j < lines.length; j += 1) {
    if (String(lines[j] || "").trim()) return j;
  }
  return -1;
}

function convertAttributeSpecTableToBullets(text = "") {
  const lines = String(text || "").split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (/^#{1,3}\s*(?:Recommended part|Technical overview)\b/i.test(trimmed)) {
      const attrIdx = nextNonEmptyLine(lines, i + 1);
      const sepIdx = attrIdx >= 0 ? nextNonEmptyLine(lines, attrIdx + 1) : -1;
      if (
        attrIdx >= 0 &&
        sepIdx >= 0 &&
        /^\|\s*attribute\b/i.test(String(lines[attrIdx]).trim()) &&
        /^\|\s*[-:]+\s*\|/.test(String(lines[sepIdx]).trim())
      ) {
        const heading = /^#{1,3}\s*Recommended part\b/i.test(trimmed) ?
          trimmed.replace(/Recommended part/i, "Technical overview")
        : trimmed;
        out.push(heading);
        out.push("");
        i = sepIdx + 1;
        while (i < lines.length && lines[i].trim().startsWith("|")) {
          const rowTrim = lines[i].trim();
          if (/^\|\s*[-:]+\s*\|/.test(rowTrim)) {
            i += 1;
            continue;
          }
          const cells = rowTrim
            .replace(/^\|/, "")
            .replace(/\|$/, "")
            .split("|")
            .map((c) => c.trim());
          if (cells.length >= 2) {
            const label = cells[0].replace(/\*\*/g, "").trim();
            const value = cells[1].trim();
            if (label && value && !/not specified in available data/i.test(value)) {
              out.push(`- **${label}:** ${value}`);
            }
          }
          i += 1;
        }
        out.push("");
        continue;
      }
    }
    out.push(line);
    i += 1;
  }
  return out.join("\n");
}

/** Remove unverified alternative tables and broken LaTeX design notes from model output. */
export function cleanParametricPresentation(text = "", options = {}) {
  let out = String(text || "").trim();
  const requirements = options.requirements || {};

  out = out.replace(VERDICT_OPENER_RE, "");
  out = out.replace(/\n\*\*Verdict:\*\*[^\n]*/gi, "");
  out = convertAttributeSpecTableToBullets(out);
  out = out.replace(/^#{1,3}\s*Recommended part\s*$/gim, "## Technical overview");

  out = out.replace(THIRD_PARTY_PROSE_RE, "");
  out = out.replace(
    /\*\*\?\s*V\*\*\s*fixed-output LDO/gi,
    "fixed-output linear LDO"
  );
  out = out.replace(/\b\d+\s*V\s*fixed-output LDO\b/gi, (m) =>
    /MOSFET|logic-level|N-channel|P-channel/i.test(out) ? m.replace(/LDO/i, "regulator") : m
  );

  out = out.replace(/## Good alternatives[\s\S]*?(?=\n## |\n\n(?:Would you like|For order)|$)/gi, "").trim();
  out = out.replace(/##\s*\*?\*?Good alternatives\*?\*?[\s\S]*?(?=\n## |\n\n(?:Would you like|For order)|$)/gi, "").trim();

  out = out.replace(/\\?\[[\s\S]*?\\?\]/g, (block) =>
    block
      .replace(/\\?\[|\\?\]/g, "")
      .replace(/\\text\{([^}]*)\}/gi, "$1")
      .replace(/\\times/gi, " x ")
      .replace(/\\cdot/gi, " x ")
      .replace(/[{}\\]/g, "")
      .replace(/\s+/g, " ")
      .trim()
  );

  out = out.replace(/\$[^$\n]+\$/g, (m) =>
    m.replace(/\$/g, "").replace(/\\text\{([^}]*)\}/gi, "$1").replace(/\\times/gi, " x ")
  );

  if (/## Design note/i.test(out) && buildDesignNote(requirements)) {
    out = out.replace(
      /## Design note[\s\S]*?(?=\n## |\n\n(?:Would you like|For order)|$)/i,
      `${buildDesignNote(requirements)}\n\n`
    );
  }

  return out.replace(/\n{3,}/g, "\n\n").trim();
}

export function repairParametricAnswerProse(text = "", options = {}) {
  let out = cleanParametricPresentation(text, options);
  const results = options.searchResults || [];
  const requirements = options.requirements || {};
  const verified = presentableParametricHits(results, requirements);
  if (!verified.length) return out;

  const lead = verified[0];
  const requiredV = options.requiredOutputV;
  const opening = buildParametricResearchOpening(lead, requiredV, requirements);

  out = out.replace(
    /\b(?:Based on the Rochester catalogue[^.]*\.\s*)?there is Indexed datasheet evidence supports\b/gi,
    "Indexed datasheet evidence supports"
  );
  out = out.replace(
    /\bthere is Indexed datasheet evidence supports\b/gi,
    "Indexed datasheet evidence supports"
  );
  out = out.replace(THIRD_PARTY_PROSE_RE, "");
  out = out.replace(
    /A direct fit from indexed[\s\S]*?The table below lists only fields confirmed in the indexed datasheet excerpt\.\s*/gi,
    ""
  );

  if (/no Texas[\s\S]{0,200}does not appear|no .+ LDO with a fixed|No matching part found/i.test(out)) {
    out = out.replace(
      /\bNo matching part found[\s\S]*?(?=\n\n(?:Would you like|## |For order|$))/i,
      ""
    ).trim();
    out = out.replace(/\bNo Texas[\s\S]*?(?=\n\n(?:Would you like|## |For order|$))/i, "").trim();
    out = out.replace(
      /\bthere is no linear regulator[\s\S]*?(?=\n\n(?:Would you like|## |For order|$))/i,
      ""
    ).trim();
  }

  out = out.replace(
    /The table below (?:lists|uses)[^\n]*\n+/gi,
    ""
  );

  // The LLM answer is NOT rewritten with a canned opening or an injected
  // overview skeleton any more: that made every turn (including follow-ups
  // such as "lowest dropout?") start with the same template text. Only
  // presentation clean-up happens here; the canned skeleton is used only when
  // the model produced no answer text at all.
  out = out.replace(/^A direct fit from indexed[\s\S]*?\n\n/i, "");
  if (/^Based on the Rochester catalogue/i.test(out)) {
    out = out.replace(/^Based on the Rochester catalogue[^\n]+\n?/i, "").trim();
  }
  void opening;

  if (!out.trim()) {
    const skeleton = buildParametricResearchSkeleton(results, requirements);
    if (skeleton) {
      const insertAfter = out.match(/\n\n(?=## Design note\b)/i);
      if (insertAfter && insertAfter.index != null) {
        out = `${out.slice(0, insertAfter.index)}\n\n${skeleton}${out.slice(insertAfter.index)}`;
      } else {
        const paras = out.split(/\n\n+/);
        const head = paras.slice(0, 2).join("\n\n") || paras[0] || out;
        const tail = paras.length > 2 ? paras.slice(2).join("\n\n") : paras.length > 1 ? paras.slice(1).join("\n\n") : "";
        out = tail ? `${head}\n\n${skeleton}\n\n${tail}` : `${head}\n\n${skeleton}`;
      }
    }
  }

  const dsUrl = sanitizeCitationUrl(lead.url || "");
  if (
    dsUrl &&
    isDirectDatasheetPdfUrl(dsUrl) &&
    !out.includes(dsUrl) &&
    options.includeInlineDatasheetLink
  ) {
    out += `\n\n**Datasheet:** [${lead.title} (PDF)](${dsUrl})`;
  }

  return out.trim();
}

function closingQuestionFor(requirements = {}) {
  const cat = requirements.productCategory ?? requirements.product_category;
  if (cat === "microcontroller") return "Would you like to narrow this by package, flash size, or operating temperature grade?";
  if (cat === "discrete_mosfet") return "Would you like to compare on-resistance, gate charge, or package options?";
  if (cat === "op_amp") return "Would you like to compare offset voltage, noise, or supply current?";
  return "Would you like to compare dropout voltage, quiescent current, or package options?";
}

/**
 * FALLBACK ONLY — used when LLM synthesis returned no text. Verified
 * parametric evidence → structured answer without the LLM. Never the normal
 * answer path (it cannot answer follow-up questions or new constraints).
 */
export function tryBuildDeterministicParametricAnswer(searchResults = [], requirements = {}) {
  const verified = presentableParametricHits(searchResults, requirements);
  if (!verified[0]) return "";
  const lead = verified[0];
  const opening = buildParametricResearchOpening(lead, null, requirements);
  const skeleton = buildParametricResearchSkeleton(searchResults, requirements);
  if (!opening) return "";
  const parts = [opening.trim()];
  if (skeleton) parts.push(skeleton.trim());
  parts.push(closingQuestionFor(requirements));
  return parts.filter(Boolean).join("\n\n");
}
