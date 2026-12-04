/**
 * Post-process model output so answers read like a direct assistant, not a search summary.
 */
import { cleanThirdPartyPhrasing } from "./clientConfig.js";
import { NOT_VERIFIED_IN_SOURCES } from "../rochester/server/answer/rochesterEvidenceValidation.js";

const REPLACEMENTS = [
  [
    /^\*\*Verdict:\*\*\s*/gim,
    "",
  ],
  [
    /\n\*\*Verdict:\*\*[^\n]*/gi,
    "",
  ],
  [
    /\bI couldn't find this information on Rochester Electronics'?s? website\.?/gi,
    "I couldn't find that information.",
  ],
  [
    /\bI couldn't find (?:a |the )?datasheet for this part on Rochester Electronics'?s? website\.?/gi,
    "I couldn't find a datasheet for this part.",
  ],
  [
    /\bI couldn't find further specifications([^\n]*?)\s+on [^.\n]+\./gi,
    "I couldn't find further specifications$1.",
  ],
  [
    /\bI could not find further specifications([^\n]*?)\s+on [^.\n]+\./gi,
    "I could not find further specifications$1.",
  ],
  [
    /\bNo additional ([^.\n]+?) (?:are |is )?provided on (?:the )?[^.\n]+\./gi,
    "I could not find additional $1.",
  ],
  [
    /\bNot specified in available (?:[^.(|\n]|\.(?=\d))+\.?/gi,
    `${NOT_VERIFIED_IN_SOURCES}.`,
  ],
  [
    /\bI could not find that specification\.?/gi,
    `${NOT_VERIFIED_IN_SOURCES}.`,
  ],
  [
    /\bNot found in the retrieved datasheet evidence\.?/gi,
    `${NOT_VERIFIED_IN_SOURCES}.`,
  ],
  [
    // stop at "(" and never at a decimal point ("34.5 dBm" must stay whole)
    /\bnot (?:stated|specified|published|listed) in (?:the )?(?:retrieved |available )?(?:snippets?|search results?|catalogue|documentation|excerpts?|datasheet)(?:[^.(|\n]|\.(?=\d))*\.?/gi,
    `${NOT_VERIFIED_IN_SOURCES}.`,
  ],
  [
    /\b(?:According to|Based on) (?:the )?(?:search results?|website|source|API|snippets?)[^,.\n]*[,.\s]*/gi,
    "",
  ],
  [
    /\bThe (?:search results?|snippets?|catalogue (?:record|snippet)) (?:show|indicate|state)s? that\s+/gi,
    "",
  ],
  [
    /\b(?:The )?website does not provide\b/gi,
    "I could not find",
  ],
  [
    /\b(?:the )?Rochester (?:Electronics )?product page (?:shows|does not (?:show|provide|list)|states)\s*/gi,
    "",
  ],
  [
    /\b(?:on|from) the (?:Rochester )?(?:product|source) page[,.]?\s*/gi,
    "",
  ],
  // "X is listed in Rochester Electronics's catalogue. The part is a …" → "X is a …"
  [
    /\bis listed in Rochester Electronics'?s? [^.\n]+\.\s*The part is\b/gi,
    "is",
  ],
  [
    /\bis listed in Rochester Electronics'?s? [^.\n]+\.\s*(?=It is|It'?s|[A-Z]{2,}\d)/gi,
    "",
  ],
  [
    // Whole word ("catalogue" used to leave "ue."), only at the end of a clause, period kept:
    // "… with available stock listed in the Rochester Electronics catalogue." → "… with available stock."
    /\s*\blisted in (?:the )?[^.\n]+?\s+catalog(?:ue)?\b(?=\s*[,.;]|\s*$)/gi,
    // "X is listed in … catalog, and …" is the sentence's verb — keep it.
    (match, offset, whole) => (/\b(?:is|are|was|were|be|been|being)\s*$/i.test(whole.slice(Math.max(0, offset - 10), offset)) ? match : ""),
  ],
  [
    /\band the listed price is\b/gi,
    "and is listed at",
  ],
  [
    /\bI found (?:this |that )?on Rochester Electronics'?s? website[,.]?\s*/gi,
    "",
  ],
  [
    /\bfrom (?:the )?retrieved (?:context|data|results?|evidence)[,.]?\s*/gi,
    "",
  ],
  [
    /\b(?:in|from) the (?:extracted )?excerpts\b/gi,
    "in the datasheet",
  ],
  [
    /\b(?:the )?available datasheet evidence\b/gi,
    "the datasheet",
  ],
  [
    /\bretrieved (?:datasheet )?evidence\b/gi,
    "datasheet information",
  ],
  [
    /\bThe retrieved records show\b/gi,
    "The available information shows",
  ],
  [
    /\bAvailability is inconsistent across the retrieved records:\b/gi,
    "Availability is inconsistent in the available information:",
  ],
  [
    /\bRochester states[,]?\s*/gi,
    "",
  ],
  [
    /\bthe product page shows[,]?\s*/gi,
    "",
  ],
];

function collapseWhitespace(text = "") {
  return String(text)
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\s+([.,;:])/gm, "$1")
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
}

/** Strip retrieval / third-party meta phrasing; keep facts and markdown links. */
export function naturalizeAssistantVoice(text = "", _options = {}) {
  let out = cleanThirdPartyPhrasing(String(text || ""));
  for (const [re, rep] of REPLACEMENTS) {
    out = out.replace(re, rep);
  }
  return collapseWhitespace(out);
}
