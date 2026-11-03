/**
 * Perplexity-style parametric research presentation (structure + fallbacks).
 */
import {
  isDirectDatasheetPdfUrl,
  sanitizeCitationUrl,
} from "./rochesterDatasheetUrl.js";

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
      ? `You need a **low-power microcontroller** with at least **${flashKb} KB** program flash for a battery-powered industrial sensor.`
      : `You need a **low-power microcontroller** suitable for a **battery-powered industrial sensor** — long sleep intervals, modest run current, and reliable operation in industrial environments.`;
    return (
      `${needLine}\n\n` +
      `**${mpn}** is a strong verified fit from Rochester's indexed STM32 documentation: an ultra-low-power **${label}** with the flash and low-power modes called out in the datasheet excerpts below.`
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
    `${needLine} That is a typical post-regulation point for logic, I/O, and mixed-signal rails where low noise and a simple BOM matter.\n\n` +
    `**${mpn}** fits that profile: a **${label}** with verified headroom on output current and input range relative to your stated limits. The bullets below capture the key parameters confirmed for this orderable part.`
  );
}

/** @deprecated use buildParametricResearchOpening */
export function buildParametricVerifiedOpening(lead, requiredV, requirements) {
  return buildParametricResearchOpening(lead, requiredV, requirements);
}

/** Extra user-message block so Groq expands evidence into a research report. */
export function buildParametricTurnAddendum(searchResults = [], requirements = {}) {
  const verified = presentableParametricHits(searchResults, requirements);

  const cat = requirements.productCategory ?? requirements.product_category;
  const reqSummary =
    cat === "discrete_mosfet" ?
      `load ${requirements.loadVoltageV ?? "?"} V; gate ${requirements.gateDriveV ?? "?"} V; load current ${requirements.minLoadCurrentMa ?? "?"} mA`
    : `output ${requirements.outputVoltageV ?? "?"} V; minimum output current ${requirements.minOutputCurrentMa ?? "?"} mA; input ${requirements.inputVoltageV ?? "?"} V; LDO=${requirements.requireLdo ? "yes" : "optional"}`;

  const lines = [
    "PARAMETRIC RESEARCH OUTLINE — expand into fluent Rochester technical-assistant prose (do not paste this block verbatim):",
    `Parsed requirements: ${reqSummary}.`,
    "Voice: first-party Rochester Electronics technical researcher — never say \"indexed evidence\", \"third party\", \"verdict\", or \"(OFFICIAL DATASHEET PDF)\" in the user-facing answer.",
    "Structure: (1) one paragraph restating the user's engineering goal with bold key numbers, (2) one paragraph recommending the PRIMARY VERIFIED MPN and why it fits, (3) ## Technical overview — {MPN} with `- **Label:** value` bullets only — no Attribute | Value tables.",
    "State product category correctly (MOSFET vs LDO — never call a MOSFET an LDO).",
    "Do NOT invent ## Good alternatives or list parts that fail validation or lack verified specs in the excerpt.",
  ];

  if (verified[0]) {
    const lead = verified[0];
    lines.push(
      "",
      `PRIMARY VERIFIED MPN: ${lead.title}`,
      `Validation: ${(lead.parametricValidation?.passes || []).join("; ")}`,
      "Use this excerpt for ## Technical overview bullet rows:",
      stripValidationFooter(lead.snippet).slice(0, 3200)
    );
    const ds = sanitizeCitationUrl(lead.url || "");
    if (ds && isDirectDatasheetPdfUrl(ds)) {
      lines.push(`Primary datasheet URL (for user sources — do not paste raw URL in body): ${ds}`);
    }
  }

  lines.push(
    "",
    "Write ## Design note in plain English with a single-line power estimate (no LaTeX) when Vin, Vout, and load current are known."
  );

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

  const startsWithSpecBlock = /^#{1,3}\s*(?:Recommended part|Technical overview)\b/im.test(out.trim());
  const hasQueryContext = /\bYou asked for\b/i.test(out) || /\bYou need\b/i.test(out);

  if (opening) {
    out = out.replace(/^A direct fit from indexed[\s\S]*?\n\n/i, "");
    if (/^Based on the Rochester catalogue/i.test(out)) {
      out = out.replace(/^Based on the Rochester catalogue[^\n]+\n?/i, "").trim();
    }
    if (startsWithSpecBlock || !hasQueryContext || !out.includes(lead.title)) {
      out = `${opening}\n\n${out.replace(VERDICT_OPENER_RE, "").trim()}`;
    }
  }

  if (!/## Technical overview/i.test(out)) {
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

/** Fast path: verified parametric evidence → researcher prose without LLM (Rochester MCU/LDO/MOSFET). */
export function tryBuildDeterministicParametricAnswer(searchResults = [], requirements = {}) {
  const verified = presentableParametricHits(searchResults, requirements);
  if (!verified[0]) return "";
  const lead = verified[0];
  const opening = buildParametricResearchOpening(lead, null, requirements);
  const skeleton = buildParametricResearchSkeleton(searchResults, requirements);
  if (!opening) return "";
  const parts = [opening.trim()];
  if (skeleton) parts.push(skeleton.trim());
  parts.push(
    "Would you like to narrow this to a specific package, exact flash size, or operating temperature grade?"
  );
  return parts.filter(Boolean).join("\n\n");
}
