/**
 * Rochester customer-facing answer validation and safe fallbacks.
 */

import { naturalizeAssistantVoice } from "../shared/assistantVoice.js";
import { applyRochesterEvidenceSafeguards } from "./rochesterEvidenceValidation.js";
import { extractPartCandidates } from "../shared/partNumbers.js";
import {
  extractOutputVoltageHint,
  productOutputVoltageVolts,
  queryWantsDiscreteMosfet,
  queryWantsFixedOutputVoltageFilter,
  searchHitLooksLikeMosfet,
  searchHitToCatalogShape,
  voltageMatches,
} from "../catalog/rochesterCatalogFilters.js";
import { ROCHESTER_REFUSAL_LINE } from "../prompts/rochesterPrompt.js";
import { repairParametricAnswerProse, presentableParametricHits } from "../shared/parametricPresentation.js";
import { repairRochesterPartAnswerProse } from "./rochesterPartPresentation.js";
import {
  answerDeniesCatalogListing,
  buildRochesterNearMissEvidenceAnswer,
  resolveEvidencePartMatch,
  shouldReplaceWithNearMissEvidenceAnswer,
  isNearMissPartEvidenceTurn,
  hasOfficialDatasheetEvidence,
} from "./rochesterDeterministicAnswers.js";
import {
  isProcurementQuantityFollowUp,
  isStockOrPriceFollowUp,
  tryAnswerProcurementFromCatalogResults,
} from "../intent/rochesterProductMemory.js";
import { sourcingDocumentationContract } from "../intent/rochesterClaimContext.js";
import { isRochesterPolicyOnlyTurn } from "../rag/rochesterPolicyEvidence.js";

export const ROCHESTER_SYNTHESIS_FAILURE_FALLBACK =
  "I found some potentially relevant results but could not generate a verified recommendation. Please share the exact MPN or key requirements, or contact Rochester Electronics for assistance via https://www.rocelec.com/contact-us.";

const RAW_EVIDENCE_MARKERS = [
  /verified search evidence is shown directly/i,
  /answer model did not return usable text/i,
  /Verified documentation for/i,
];

const UNSUPPORTED_ABSOLUTE_REPLACEMENTS = [
  {
    re: /\bRochester guarantees?\s+100\s*%\s*traceable\b/gi,
    rep: "Rochester describes authorized, traceable sourcing; order-specific traceability should be confirmed with Rochester sales",
    sentence: "Rochester describes authorized, traceable sourcing; order-specific traceability should be confirmed with Rochester sales.",
  },
  {
    re: /\bevery shipment includes a (?:certificate of conformance|coc)\b/gi,
    rep: "A Certificate of Conformance may be available for authorized orders — confirm with Rochester for your specific line items",
  },
  {
    re: /\b100\s*%\s*software compatibility\b/gi,
    rep: "software compatibility must be verified against the original MPN and firmware requirements",
    sentence: "Software and firmware compatibility must be verified against the original MPN and your firmware before it can be relied on.",
  },
  {
    re: /\bguaranteed for (?:the next )?\d+\s*years?\b/gi,
    rep: "long-term supply must be confirmed through a commercial agreement with Rochester",
    sentence: "Long-term supply must be confirmed through a commercial agreement with Rochester.",
  },
  {
    re: /\b(drop[- ]in replacement|pin[- ]compatible replacement)\b/gi,
    rep: "potential replacement (compatibility must be verified for MPN, package, pinout, and firmware)",
    sentence: "Whether it works as a drop-in on your board is not confirmed — compatibility (package, pinout, electrical behaviour and firmware) must be verified against the original device first.",
  },
  {
    // "ensuring a replacement … without requiring software changes" promises the outcome
    // of a feasibility assessment that has not happened.
    re: /\b(?:without|with\s+no|no)\s+(?:requiring\s+|requirement\s+for\s+|any\s+|the\s+need\s+for\s+)?(?:board\s+)?(?:re-?designs?|software\s+changes?|firmware\s+changes?|requalification)\b/gi,
    rep: "whether the board and firmware can stay unchanged is only known after Rochester's feasibility assessment",
    sentence: "Whether your board and firmware can stay unchanged is only known after Rochester's feasibility assessment of the specific device.",
  },
  {
    re: /\bRochester will arrange shipment\b/gi,
    rep: "shipping and delivery timing must be confirmed with Rochester sales",
  },
  {
    re: /\bcan be fulfilled\b/gi,
    rep: "may be feasible based on listed stock — confirm with Rochester sales",
  },
  {
    re: /\bUpload button\b/gi,
    rep: "portal workflow (confirm supported formats with Rochester support)",
  },
];

const NEGATED_CLAIM_RE = /\b(?:not|never|no|cannot|can't|can not|isn't|is not|won't|without\s+(?:verif|confirm)\w*|before\s+anyone|unless|until)\b/i;

/**
 * Replace the whole SENTENCE that makes an unsupported absolute claim. Swapping only the
 * phrase broke the grammar ("with the goal of providing software compatibility must be
 * verified against the original MPN … and no errata"). Negated sentences ("it is not a
 * drop-in replacement") and table rows are kept.
 */
export function replaceUnsupportedClaimSentences(text = "") {
  const sentenceOf = (rep) => {
    const s = rep.trim();
    return `${s.charAt(0).toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? "" : "."}`;
  };
  return String(text || "")
    .split("\n")
    .map((line) => {
      if (/^\s*\|/.test(line)) return line;
      const parts = line.split(/(?<=[.!?])\s+(?=[A-Z*"(])/);
      const used = new Set();
      const outParts = [];
      for (const sentence of parts) {
        let matchAt = -1;
        const rule = UNSUPPORTED_ABSOLUTE_REPLACEMENTS.find(({ re }) => {
          re.lastIndex = 0;
          const m = re.exec(sentence);
          re.lastIndex = 0;
          if (m) matchAt = m.index;
          return Boolean(m);
        });
        // Negation right before the claim ("is not a drop-in replacement") keeps the sentence;
        // "no errata" elsewhere in the sentence does not.
        const before = rule ? sentence.slice(Math.max(0, matchAt - 25), matchAt) : "";
        if (!rule || NEGATED_CLAIM_RE.test(before)) {
          outParts.push(sentence);
          continue;
        }
        // One replacement sentence per rule per line; a bullet keeps its marker.
        if (used.has(rule.rep)) continue;
        used.add(rule.rep);
        const bullet = (sentence.match(/^\s*(?:[-*•]|\d+\.)\s+/) || [""])[0];
        outParts.push(`${bullet}${rule.sentence || sentenceOf(rule.rep)}`);
      }
      return outParts.join(" ");
    })
    .join("\n");
}

const INVENTED_BOM_WORKFLOW =
  /\b(CSV|Excel)\b.*\b(upload|Upload)\b|\bautomatic(?:ally)? validates?\b|\badd the items to your cart\b/i;

const INVENTED_TRANSACTION_RE =
  /\b(we have|i have|i'?ve)\s+(submitted|placed|reserved|scheduled)\s+(your|an?)\s+(order|rfq|shipment|reservation)\b/i;

const INTERNAL_LEAK_RE =
  /\b(CONFIRM_ABSENCE|Classified intent \(internal\)|ACTIVE CONVERSATION CONSTRAINTS)/i;

const NEXT_STEP_RE =
  /\b(would you like|contact|share|provide|confirm|let me know|next step|verify|quote|datasheet|clarif|possible match|no exact match)\b/i;

const HOLLOW_DATASHEET_APOLOGY_RE =
  /\b(?:I|we) (?:couldn't|could not|can't|cannot) find[^\n]*(?:datasheet|data sheet|Certificate of Conformance|CoC)\b[^\n]*\.?/gi;

/** Drop ## Datasheet blocks and apology lines when there is no verified PDF link. */
function datasheetSectionHasVerifiedPdfLink(block = "") {
  return (
    /\[[^\]]+]\(https?:\/\/[^)\s]+\)/i.test(block) &&
    (/\.pdf/i.test(block) || /widen\.net/i.test(block) || /datasheet\s*\(PDF\)/i.test(block))
  );
}

export function pruneHollowDatasheetSections(text = "") {
  let out = String(text || "");
  out = out.replace(HOLLOW_DATASHEET_APOLOGY_RE, "");

  const sectionRe = /(\n#{1,3}\s*Datasheet\b[^\n]*\n)([\s\S]*?)(?=\n#{1,3}\s+\S|$)/gi;
  out = out.replace(sectionRe, (full) => (datasheetSectionHasVerifiedPdfLink(full) ? full : "\n"));

  out = out.replace(/^\s*#{1,3}\s*Datasheet\b[^\n]*\n([\s\S]*?)(?=\n#{1,3}\s+\S|$)/i, (full) =>
    datasheetSectionHasVerifiedPdfLink(full) ? full : ""
  );
  out = out.replace(/\n#{1,3}\s*Datasheet\s*(?=\n#{1,3}\s|\n*$)/gi, "\n");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

const COMMERCIAL_GUARANTEE_RE =
  /\b(stock|inventory|availab|deliver|ship|lead[- ]time|price|pricing|cost|quote|allocation|supply|order|in time|on time|warrant)/i;

// A number with an electrical / thermal unit ("12.75 V", "100 mA", "−40 °C", "4.7 kΩ", "150 kHz").
const ELECTRICAL_VALUE_RE =
  /[-−+±]?\d+(?:[.,]\d+)?\s*(?:[pnuµμmkKMG]?(?:V|A|W|Ω|ohms?|Hz|F|s)\b|°\s?C|ppm|dB)/;

function mentionsUnsupportedGuarantee(text = "") {
  return (
    /\bguarantee(?:d|s)?\b/i.test(text) &&
    !/\b(do not guarantee|cannot guarantee|not guarantee|no guarantee)\b/i.test(text) &&
    !/\bproduct page (currently )?shows\b/i.test(text)
  );
}

/**
 * Replace raw evidence dump with the clean synthesis-failure message.
 */
export function isRawEvidenceFallback(text = "") {
  const t = String(text || "");
  return RAW_EVIDENCE_MARKERS.some((re) => re.test(t));
}

export function buildRochesterSafeSynthesisFallback(citations = []) {
  const links = (Array.isArray(citations) ? citations : [])
    .filter((u) => typeof u === "string" && /^https?:\/\//i.test(u))
    .slice(0, 3);
  let out = ROCHESTER_SYNTHESIS_FAILURE_FALLBACK;
  if (links.length) {
    out += "\n\n## Sources\n" + links.map((u) => `- [Rochester documentation](${u})`).join("\n");
  }
  return out;
}

/** Remove internal requirement-grading tables the model sometimes still emits. */
export function stripRequirementMatchPresentation(text = "") {
  let out = String(text || "");
  out = out.replace(/\n##\s*Requirement-match table[\s\S]*?(?=\n##\s+[A-Za-z]|\n*$)/gi, "\n");
  out = out.replace(
    /\n#{0,3}\s*Requirement-match table[\s\S]*?(?=\n#{1,3}\s+[A-Za-z]|\n*$)/gi,
    "\n"
  );
  out = out.replace(
    /\n\|[^\n]*\bMatch\s*\/\s*Partial\b[^\n]*\|\s*\n\|[-|\s:]+\|\s*\n(?:\|[^\n]+\|\s*\n)+/gi,
    "\n"
  );
  out = out.replace(
    /\n\|[^\n]*\bRequirement\b[^\n]*\bPart value\b[^\n]*\|\s*\n\|[-|\s:]+\|\s*\n(?:\|[^\n]+\|\s*\n)+/gi,
    "\n"
  );
  out = out.replace(/\n##\s*Assessment\s*\n(?:[-*]\s*[^\n]*\b(Unknown|Not listed)[^\n]*\n)+/gi, "\n");
  out = out.replace(/\bNot listed in snippet\b/gi, "");
  out = out.replace(/([^\n])\s*(##\s*Related questions\b)/gi, "$1\n\n$2");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

function partLabelFromHit(item = {}) {
  return (
    String(item.title || item.name || "")
      .replace(/^product:\s*/i, "")
      .trim() || "Rochester part"
  );
}

function buildMatchingPartsFallback(results = [], query = "", requiredV = null) {
  const rows = (Array.isArray(results) ? results : []).slice(0, 5);
  const volt = requiredV != null ? `${requiredV} V` : "the required voltage";
  const lines = [
    `These Rochester-listed parts match the **${volt}** requirement from your question. I am not recommending fixed-output parts at a different voltage.`,
    "",
    "| # | Part | Link |",
    "|---|---|---|",
  ];
  rows.forEach((item, idx) => {
    const title = partLabelFromHit(item);
    const url = String(item.url || item.link || "").trim();
    // Label by destination: a manufacturer PDF is not a Rochester page.
    const label = /rocelec\.com/i.test(url) ? "Rochester page" : /\.pdf(?:$|[?#])/i.test(url) ? "Datasheet (PDF)" : "View";
    lines.push(`| ${idx + 1} | ${title} | ${url ? `[${label}](${url})` : "—"} |`);
  });
  if (/\bmosfet\b/i.test(query) && /\b3\.3\s*v\b/i.test(query)) {
    lines.push(
      "",
      "Load current was not specified. Confirm 3.3 V gate-drive compatibility from the datasheet before switching a 24 V load."
    );
  }
  return lines.join("\n").trim();
}

/**
 * Block hallucinated voltage substitutions and empty MOSFET refusals.
 */
export function enforceParametricAnswerConstraints(text = "", options = {}) {
  const issues = [];
  let out = String(text || "");
  const q = String(options.userQuery || "");
  const results = Array.isArray(options.searchResults) ? options.searchResults : [];

  if (/can be set to (?:a )?(\d+(?:\.\d+)?)\s*v/i.test(out)) {
    out = out.replace(
      /can be set to (?:a )?(\d+(?:\.\d+)?)\s*v(?:\s+output)?/gi,
      "is a fixed-output regulator unless the record marks it adjustable — confirm the marked voltage before treating it as a $1 V part"
    );
    issues.push("fixed_output_set_claim");
  }

  const requiredV = queryWantsFixedOutputVoltageFilter(q) ? extractOutputVoltageHint(q) : null;
  if (requiredV != null) {
    const verifiedFromEvidence = presentableParametricHits(
      results,
      options.parametricRequirements || {}
    );
    const recommended = extractPartCandidates(out, { max: 8 });
    const bad = recommended.filter((pn) => {
      const got = productOutputVoltageVolts({ fields: { ProductCode: pn, Description: pn } });
      return got != null && Math.abs(got - requiredV) >= 0.26;
    });
    if (verifiedFromEvidence.length && /couldn't verify|does not appear|no .+ LDO|No matching part found|there is no linear regulator/i.test(out)) {
      const lead = verifiedFromEvidence.find((item) => item.title && item.title !== "Parametric datasheet match (verified)");
      if (lead) {
        issues.push("parametric_verified_overrides_empty_catalog_claim");
        out = out
          .replace(/\bNo matching part found[\s\S]*?(?=\n\n(?:Would you like|## |For order|$))/i, "")
          .replace(/\bthere is no linear regulator[\s\S]*?(?=\n\n(?:Would you like|## |For order|$))/i, "")
          .replace(/\bNo[\s\S]*?(?=\n\n(?:Would you like|## |For order|$))/i, "")
          .replace(/^Based on the Rochester catalogue[^\n]+\n+/im, "")
          .trim();
      }
    }
    if (recommended.length && bad.length === recommended.length) {
      issues.push("voltage_mismatch_recommendations");
      const matching =
        verifiedFromEvidence.length ?
          verifiedFromEvidence
        : results.filter((item) => voltageMatches(requiredV, searchHitToCatalogShape(item)));
      out =
        matching.length ?
          buildMatchingPartsFallback(matching, q, requiredV)
        : `I couldn't verify a Rochester-listed linear regulator at **${requiredV} V** from the retrieved records. The parts that came back are a different fixed output voltage and should not be used as ${requiredV} V substitutes.\n\nFor order-specific confirmation, contact Rochester Electronics via https://www.rocelec.com/contact-us.`;
    }
  }

  if (queryWantsDiscreteMosfet(q)) {
    const denies =
      /no MOSFET[s]?\b[\s\S]{0,160}\b(meet|meets|match|found|available|catalogue|catalog)/i.test(out) ||
      /none of the[\s\S]{0,60}MOSFET/i.test(out);
    const fetHits = results.filter((item) => searchHitLooksLikeMosfet(item));
    if (denies && fetHits.length) {
      issues.push("false_mosfet_empty");
      out = buildMatchingPartsFallback(fetHits, q);
    }
  }

  return { text: out, issues };
}

/** Soften unsupported guarantee / workflow language. */
export function softenUnsupportedClaims(text = "") {
  let out = String(text || "");
  out = replaceUnsupportedClaimSentences(out);
  if (INVENTED_BOM_WORKFLOW.test(out)) {
    out = out.replace(
      /How to upload[\s\S]*?(?=\n\n##|\n\nOfficial|\n\n## Related|$)/i,
      "Rochester may offer product-list or BOM workflows on its portal; exact file formats, validation, and shortfall handling are not fully documented here — contact Rochester support or sales to confirm what is supported.\n"
    );
  }
  return out.trim();
}

/**
 * Light validation before display. Returns revised text and whether regeneration is advised.
 */
export function validateRochesterAnswer(text = "", options = {}) {
  const issues = [];
  let out = String(text || "").trim();

  if (!out) {
    issues.push("empty");
    return { ok: false, text: ROCHESTER_SYNTHESIS_FAILURE_FALLBACK, issues };
  }

  if (isRawEvidenceFallback(out)) {
    issues.push("raw_evidence_fallback");
    return {
      ok: false,
      text: buildRochesterSafeSynthesisFallback(options.citationUrls),
      issues,
    };
  }

  out = softenUnsupportedClaims(out);
  if (options.conversationState?.intentPrimary === "SOURCING_DOCUMENTATION_FOLLOWUP") {
    const contamination = /\b(stock|inventory|price|pricing|moq|eccn|hts|technical overview|voltage|package|datasheet)\b/i;
    if (contamination.test(out)) {
      out = sourcingDocumentationContract();
      issues.push("documentation_follow_up_shape_override");
    }
  }
  const beforeRequirementStrip = out;
  out = stripRequirementMatchPresentation(out);
  if (!out.trim() && beforeRequirementStrip.trim()) {
    out = beforeRequirementStrip.trim();
  }

  if (INTERNAL_LEAK_RE.test(out)) {
    out = out
      .replace(/\bCONFIRM_ABSENCE\b[^.\n]*[.\n]?/gi, "")
      .replace(/\bClassified intent \(internal\):[^\n]*\n?/gi, "")
      .replace(/ACTIVE CONVERSATION CONSTRAINTS[\s\S]*?(?=\n\n|$)/i, "")
      .trim();
    issues.push("stripped_internal_leak");
  }

  if (INVENTED_TRANSACTION_RE.test(out)) {
    out = out.replace(
      INVENTED_TRANSACTION_RE,
      "order-specific actions must be confirmed with Rochester sales or support"
    );
    issues.push("invented_transaction");
  }

  if (mentionsUnsupportedGuarantee(out)) {
    // Only commercial promises are unsupported. Datasheet language such as
    // "guaranteed maximum operating frequency" / "guaranteed by design" is a
    // technical fact and rewriting it produced broken sentences.
    let rewrote = false;
    // A "." between digits ("3.3 V") is not a sentence end — it split "a 3.3 V regulator …"
    // into "a 3." + rewritten text.
    out = out.replace(/(?:[^.!?\n]|\.(?=\d))*\bguarantee(?:d|s)?\b(?:[^.!?\n]|\.(?=\d))*[.!?]?/gi, (sentence) => {
      // Datasheet guarantees ("guaranteed to operate down to −40 °C", "guaranteed over
      // temperature") are technical facts even when the sentence also says "supplying 500 mA".
      if (/\bguaranteed\s+(?:to\s+(?:operate|work|function|meet|start)|over|across|by\s+design|down\s+to|up\s+to|from\s+-?\d|for\s+operation|at\s+-?\d)/i.test(sentence)) {
        return sentence;
      }
      if (!COMMERCIAL_GUARANTEE_RE.test(sentence) || /\b(do not|cannot|can't|not|no) guarantee/i.test(sentence)) {
        return sentence;
      }
      // "guaranteed VOH at 100 mA for 15 V supplies" / "delivers 2 A": a datasheet limit with an
      // electrical value is technical even when "supply" / "deliver" also appear in it.
      if (ELECTRICAL_VALUE_RE.test(sentence)) {
        return sentence;
      }
      rewrote = true;
      const lead = sentence.match(/^\s*/)[0];
      return `${lead}Availability, pricing, and delivery must be confirmed with Rochester for your specific order.`;
    });
    if (rewrote) issues.push("unsupported_guarantee");
  }

  if (/\bI couldn't find this information\b/i.test(out) && /\bCONFIRM_ABSENCE\b/i.test(options.turnHint || "")) {
    issues.push("repeated_refusal_on_confirm");
  }

  const parametric = enforceParametricAnswerConstraints(out, options);
  out = parametric.text;
  issues.push(...parametric.issues);

  const policyInformationalTurn =
    Boolean(options.policyInformationalTurn) ||
    Boolean(options.partFinderTurn) ||
    isRochesterPolicyOnlyTurn(
      String(options.userQuery || ""),
      options.topicHint,
      [],
      options.conversationState
    );

  let keepTechnicalAnswer = false;
  if (options.parametricResearch) {
    out = repairParametricAnswerProse(out, {
      searchResults: options.searchResults,
      requirements: options.parametricRequirements || {},
      requiredOutputV:
        queryWantsFixedOutputVoltageFilter(String(options.userQuery || "")) ?
          extractOutputVoltageHint(String(options.userQuery || ""))
        : null,
    });
  } else if (options.repairPartPresentation !== false && !policyInformationalTurn) {
    // A technical question answered from web/datasheet evidence keeps its answer: the
    // near-miss template ("not listed exactly … nearest catalogue line") is for stock/order
    // turns. Replacing a filled spec answer with it threw the specs away.
    keepTechnicalAnswer =
      !isProcurementQuantityFollowUp(String(options.userQuery || "")) &&
      !isStockOrPriceFollowUp(String(options.userQuery || "")) &&
      String(out).trim().length >= 160 &&
      /\d/.test(out) &&
      // Local datasheet RAG evidence counts as much as the web datasheet fallback.
      hasOfficialDatasheetEvidence(options.searchResults);
    const requestedForNearMiss =
      extractPartCandidates(String(options.userQuery || ""), { max: 1 })[0] ||
      String(options.topicHint || "").trim();
    const nearMissTurn = isNearMissPartEvidenceTurn(
      options.searchResults || [],
      requestedForNearMiss
    );
    if (nearMissTurn && !keepTechnicalAnswer) {
      const substantialResearch =
        /##\s*Technical overview/i.test(out) &&
        String(out).length >= 400 &&
        (out.includes(requestedForNearMiss) ||
          /##\s*Technical overview\s+[—-]/i.test(out));
      if (!substantialResearch) {
        const nearMiss = buildRochesterNearMissEvidenceAnswer(
          options.searchResults,
          requestedForNearMiss,
          options.userQuery
        );
        if (nearMiss) {
          out = nearMiss;
          issues.push("near_miss_evidence_override");
        }
      }
    } else {
      out = repairRochesterPartAnswerProse(out, {
        searchResults: options.searchResults,
        userQuery: options.userQuery,
        topicHint: options.topicHint,
        conversationState: options.conversationState,
      });
    }
  }

  const requestedPart =
    extractPartCandidates(String(options.userQuery || ""), { max: 1 })[0] ||
    String(options.topicHint || "").trim();
  const evidenceMatch = resolveEvidencePartMatch(options.searchResults || [], requestedPart);

  if (!policyInformationalTurn) {
  if (
    (isProcurementQuantityFollowUp(String(options.userQuery || "")) ||
      isStockOrPriceFollowUp(String(options.userQuery || ""))) &&
    evidenceMatch.listedPart &&
    !evidenceMatch.exact
  ) {
    const nearMiss = buildRochesterNearMissEvidenceAnswer(
      options.searchResults,
      requestedPart,
      options.userQuery
    );
    if (nearMiss) {
      out = nearMiss;
      issues.push("near_miss_evidence_override");
    }
  } else if (
    (isProcurementQuantityFollowUp(String(options.userQuery || "")) ||
      isStockOrPriceFollowUp(String(options.userQuery || ""))) &&
    (answerDeniesCatalogListing(out, options.userQuery, options.searchResults) ||
      /not verified in retrieved sources/i.test(out))
  ) {
    const partHint =
      String(evidenceMatch.listedPart || options.topicHint || "").trim() ||
      options.conversationState?.partNumbers?.[0] ||
      requestedPart ||
      "";
    const fixed = tryAnswerProcurementFromCatalogResults(
      options.userQuery,
      partHint,
      options.searchResults || []
    );
    if (fixed) {
      out = fixed;
      issues.push("quantity_follow_up_catalog_override");
    } else if (
      shouldReplaceWithNearMissEvidenceAnswer(
        out,
        options.searchResults,
        requestedPart,
        options.userQuery
      )
    ) {
      const nearMiss = buildRochesterNearMissEvidenceAnswer(
        options.searchResults,
        requestedPart,
        options.userQuery
      );
      if (nearMiss) {
        out = nearMiss;
        issues.push("near_miss_evidence_override");
      }
    }
  } else if (
    requestedPart &&
    !keepTechnicalAnswer &&
    shouldReplaceWithNearMissEvidenceAnswer(
      out,
      options.searchResults,
      requestedPart,
      options.userQuery
    )
  ) {
    const nearMiss = buildRochesterNearMissEvidenceAnswer(
      options.searchResults,
      requestedPart,
      options.userQuery
    );
    if (nearMiss) {
      out = nearMiss;
      issues.push("near_miss_evidence_override");
    }
  }
  }

  if (keepTechnicalAnswer && requestedPart && evidenceMatch.listedPart && !evidenceMatch.exact &&
      !String(out).includes(evidenceMatch.listedPart)) {
    out = `${String(out).trim()}\n\nRochester's closest catalogue line is **${evidenceMatch.listedPart}**; confirm the full OPN before ordering.`;
  }
  out = pruneHollowDatasheetSections(out);
  out = naturalizeAssistantVoice(out);

  out = applyRochesterEvidenceSafeguards(out, {
    searchResults: options.searchResults,
    userQuery: options.userQuery,
  });

  if (options.requireNextStep && !NEXT_STEP_RE.test(out)) {
    if (!out.includes("contact-us") && !out.includes("Contact Us")) {
      out += "\n\nFor order-specific confirmation, contact Rochester Electronics via https://www.rocelec.com/contact-us.";
      issues.push("added_next_step");
    }
  }

  const allowedIssues = new Set([
    "added_next_step",
    "stripped_internal_leak",
    "invented_transaction",
    "unsupported_guarantee",
    "voltage_mismatch_recommendations",
    "false_mosfet_empty",
    "fixed_output_set_claim",
    "parametric_verified_overrides_empty_catalog_claim",
    "quantity_follow_up_catalog_override",
    "near_miss_evidence_override",
    "documentation_follow_up_shape_override",
  ]);
  const ok =
    issues.length === 0 || issues.every((i) => allowedIssues.has(i));

  return { ok, text: out, issues };
}

export function rochesterNoMatchGuidance(partHint = "") {
  const p = String(partHint || "").trim();
  const head = p ? `We do not list **${p}** exactly.` : ROCHESTER_REFUSAL_LINE;
  return (
    `${head}\n\n` +
    "Next steps: verify spelling and manufacturer suffix, share a datasheet or application requirements, or ask Rochester to check authorized inventory. " +
    "If you have a near-match suffix, I can list it as a **possible match** for your confirmation — not as a confirmed substitute."
  );
}
