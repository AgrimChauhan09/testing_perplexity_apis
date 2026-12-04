/**
 * Post-process Rochester Groq answers: datasheet links, section structure (no template intros).
 */
import { extractPartCandidates, extractRequestedCatalogPart } from "../../../server/partNumbers.js";
import {
  isRochesterCatalogLookupQuery,
  pickBestDatasheetUrl,
} from "./rochesterDeterministicAnswers.js";
import { rochesterQueryRequestsCommerce } from "../prompts/rochesterPrompt.js";
import {
  applyVerifiedDatasheetsMarkdown,
  datasheetPartsForTurn,
  shouldAttachRochesterDatasheet,
  stripDatasheetSections,
} from "./rochesterDatasheetLinkInject.js";
import { lookupTestpackDatasheetUrl } from "../../../server/testpackDatasheetRegistry.js";
import { isManufacturerBrandConfirmFollowUp, isTypoClarificationFollowUp } from "../../../server/conversationContext.js";
import { isComparisonOrPluralReferenceQuery } from "../../../server/conversationEntities.js";

const VERDICT_RE = /^\*\*Verdict:\*\*[^\n]*\n+/im;
const ASK_AVAIL_CLOSING_RE =
  /(?:^|\n)(?:Would you like me to check (?:current )?availability and pricing[^?\n]*\??)\s*$/i;

const INJECTED_BOILERPLATE_RE =
  /^You're asking whether Rochester can supply[\s\S]*?\n\n(?:\*\*Availability:\*\*[\s\S]*?\n\n)?/i;

const GENERIC_OPENERS_RE =
  /^(?:Below is a structured summary for|Here's a concise technical read on)[^\n]+\n\n/i;

function resolvePartFromOptions(options = {}) {
  const q = String(options.userQuery || "").trim();
  const state = options.conversationState;
  const fromState =
    state?.partNumbers?.[0] ||
    state?.priorRecommendedMpns?.[0] ||
    "";
  const candidates = [
    String(options.topicHint || "").trim(),
    fromState,
    extractRequestedCatalogPart(q),
    extractPartCandidates(q, { max: 1 })[0],
  ].filter(Boolean);
  if (!candidates.length) return "";
  return candidates.sort((a, b) => String(b).length - String(a).length)[0];
}

function ensureTechnicalOverviewHeading(text = "", part = "") {
  let out = String(text || "").trim();
  if (!out || /##\s*Technical overview/i.test(out)) return out;

  const bulletIdx = out.search(/\n(?:-\s+\*\*[^*]+:\*\*)/);
  if (bulletIdx < 0) {
    const labelBlock = out.search(/\n(?:\*\*[^*]{2,40}:\*\*\s|\*\*[A-Za-z][^*]{2,40}:\*\*)/);
    if (labelBlock < 0) return out;
    const head = out.slice(0, labelBlock).trim();
    const tail = out.slice(labelBlock).trim();
    const heading = part ? `## Technical overview — ${part}` : "## Technical overview";
    return `${head}\n\n${heading}\n\n${tail}`.trim();
  }

  const head = out.slice(0, bulletIdx).trim();
  const tail = out.slice(bulletIdx).trim();
  const heading = part ? `## Technical overview — ${part}` : "## Technical overview";
  return `${head}\n\n${heading}\n\n${tail}`.trim();
}

/** Fix datasheet links and section structure — do not inject template intros. */
export function repairRochesterPartAnswerProse(text = "", options = {}) {
  let out = String(text || "").trim();
  if (!out) return out;

  if (
    /\b(not listed exactly|closest (?:catalogue )?match|nearest Rochester catalogue line)\b/i.test(out)
  ) {
    return out.replace(/\n{3,}/g, "\n\n").trim();
  }

  const part = resolvePartFromOptions(options);
  const results = options.searchResults || [];
  const userQuery = String(options.userQuery || "");

  out = out.replace(INJECTED_BOILERPLATE_RE, "");
  out = out.replace(GENERIC_OPENERS_RE, "");
  out = out.replace(VERDICT_RE, "");
  out = out.replace(/\n\*\*Verdict:\*\*[^\n]*/gi, "");
  out = out.replace(/^\s*(?:\*\*)?Datasheet\s*\(PDF\)(?:\*\*)?\s*$/gim, "");

  if (isManufacturerBrandConfirmFollowUp(userQuery)) {
    out = out.replace(/\n##\s*Datasheet[\s\S]*$/i, "").trim();
    out = out.replace(/\s+\*\*[A-Za-z0-9].*\*\*\s+is\s*$/i, (m) => m.trim());
    return out.replace(/\n{3,}/g, "\n\n").trim();
  }

  if (
    !shouldAttachRochesterDatasheet(userQuery, {
      messages: options.messages || [],
      topicHint: options.topicHint || part,
      conversationState: options.conversationState,
      searchResults: results,
    })
  ) {
    out = stripDatasheetSections(out);
  } else if (
    !(/^#{1,3}\s*Datasheet\b/im.test(out) && /\[[^\]]*(?:datasheet|PDF)[^\]]*\]\(https?:\/\/[^)]+\)/i.test(out))
  ) {
    const parts = datasheetPartsForTurn(userQuery, {
      topicHint: options.topicHint || part,
      conversationState: options.conversationState,
      searchResults: results,
      messages: options.messages || [],
    });
    const entries = parts.map((mpn) => ({
      part: mpn,
      url: pickBestDatasheetUrl(results, mpn)?.url || lookupTestpackDatasheetUrl(mpn) || "",
    }));
    if (entries.some((row) => row.url)) {
      out = applyVerifiedDatasheetsMarkdown(out, entries);
    }
  }

  if (!isTypoClarificationFollowUp(userQuery) && !isComparisonOrPluralReferenceQuery(userQuery)) {
    out = ensureTechnicalOverviewHeading(out, part);
  }

  if (isRochesterCatalogLookupQuery(userQuery) || rochesterQueryRequestsCommerce(userQuery)) {
    out = out.replace(ASK_AVAIL_CLOSING_RE, "").trim();
  }

  return out.replace(/\n{3,}/g, "\n\n").trim();
}
