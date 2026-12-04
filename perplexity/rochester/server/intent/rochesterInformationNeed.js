/**
 * Generic "information need" extraction for Rochester turns.
 *
 * Removes the parts of a message that only say WHERE the answer should come
 * from or HOW to phrase the request (MPNs, request verbs, politeness, the
 * document reference such as "cite the official ST datasheet") and keeps what
 * the user actually wants to know ("how many timer peripherals … names").
 *
 * Used for two decisions that must not depend on topic keyword lists:
 *   1. Routing — a datasheet mention with no remaining need is a document/link
 *      request; with a remaining need it is a technical question that cites the
 *      document as evidence.
 *   2. Retrieval — part-scoped RAG queries are built from the need, so the
 *      relevant datasheet sections are retrieved instead of a fixed profile.
 */

import { extractPartCandidates } from "../../../server/partNumbers.js";

const DOCUMENT_RE = /\b(?:datasheets?|data\s*sheets?|pdfs?|documentation|docs?)\b/gi;
const HAS_DOCUMENT_RE = /\b(?:datasheets?|data\s*sheets?|pdfs?)\b/i;

/** Phrases that only state the evidence source / request mechanics. */
const SOURCE_PHRASE_RE =
  /\b(?:cite|citing|citation|according\s+to|based\s+on|referenc(?:e|ing)|as\s+(?:the\s+|a\s+)?(?:source|reference)|with\s+(?:a\s+)?(?:source|link|citation)s?|from|per|using|link(?:\s+to)?|attach(?:ed)?)\b/gi;

/** Function words, request verbs, politeness, generic nouns — never an information need. */
const STOPWORDS = new Set(
  (
    "a an the this that these those it its it's they them their there here of for to in on at by with from " +
    "and or but also as is are was were be been being am do does did done have has had having can could will would " +
    "shall should may might must please kindly thanks thank you your yours me my mine i we us our i'm i'd " +
    "send show give get share provide need want looking look find fetch pull open view download see let " +
    "tell know check confirm include including just only some any all each every exact exactly precise " +
    "part parts component components device devices chip chips mpn opn sku number item product " +
    "about more details detail info information overview summary brief rochester rocelec " +
    "official latest manufacturer vendor source sources link links reference cite citation answer question " +
    "so then now again too very really ok okay hey hi hello what's what which who whom whose where when why use"
  ).split(/\s+/)
);

/** Words that, alone, mean "general profile of the part" rather than a specific need. */
const GENERIC_PROFILE_WORDS = new Set(
  "spec specs specification specifications parameters characteristics features datasheet".split(" ")
);

function stripPartNumbers(text, extraParts = []) {
  let out = ` ${text} `;
  const parts = [...extractPartCandidates(text, { max: 8 }), ...extraParts].filter(Boolean);
  for (const p of parts) {
    const esc = String(p).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(esc, "gi"), " ");
  }
  return out;
}

/** Remove "the official ST datasheet", "Texas Instruments datasheet", etc. */
function stripDocumentReferences(text) {
  let out = text;
  // Capitalised / all-caps words directly before the document word are vendor names ("ST", "Texas Instruments").
  out = out.replace(/(?:\b[A-Z][A-Za-z&.-]*\s+){1,3}(?=(?:datasheets?|data\s*sheets?|pdfs?)\b)/g, " ");
  out = out.replace(DOCUMENT_RE, " ");
  out = out.replace(SOURCE_PHRASE_RE, " ");
  return out;
}

/**
 * @param {string} question
 * @param {{ partHints?: string[] }} [opts] extra MPNs to strip (e.g. active topic)
 * @returns {{ terms: string[], text: string, generic: boolean, mentionsDocument: boolean }}
 *   terms   — content words of the information need (order preserved, deduped)
 *   generic — true when the only remaining words are generic profile words ("specs")
 */
export function extractInformationNeed(question = "", { partHints = [] } = {}) {
  const raw = String(question || "").trim();
  const mentionsDocument = HAS_DOCUMENT_RE.test(raw);
  let text = stripPartNumbers(raw, partHints);
  text = stripDocumentReferences(text);
  const tokens = text
    .toLowerCase()
    .replace(/[“”"`]/g, " ")
    .split(/[^a-z0-9()+\-./°µΩ%]+/i)
    .map((t) => t.replace(/^[^a-z0-9µΩ°]+|[^a-z0-9µΩ%)]+$/gi, ""))
    .filter((t) => t && (t.length >= 2 || /\d/.test(t)) && !STOPWORDS.has(t));
  const terms = [...new Set(tokens)];
  const generic = terms.length > 0 && terms.every((t) => GENERIC_PROFILE_WORDS.has(t));
  return { terms, text: terms.join(" "), generic, mentionsDocument };
}

/** The message asks something beyond "give me the document / part profile". */
export function hasSpecificInformationNeed(question = "", opts = {}) {
  const need = extractInformationNeed(question, opts);
  return need.terms.length > 0 && !need.generic;
}

/**
 * A datasheet/PDF is mentioned only as the evidence source for a real question
 * ("how many timers … cite the official datasheet", "what is its dropout per the datasheet").
 */
export function isDocumentCitedAsEvidence(question = "", opts = {}) {
  if (!HAS_DOCUMENT_RE.test(String(question || ""))) return false;
  return hasSpecificInformationNeed(question, opts);
}

/** Default part-scoped query when the user asked for a general profile of the part. */
export const PART_PROFILE_RAG_TERMS =
  "recommended operating conditions supply voltage package absolute maximum ratings datasheet";

/**
 * Build the part-scoped datasheet RAG query from what the user actually asked.
 * Falls back to the general profile query for bare-part / "tell me more" turns.
 */
export function buildPartScopedRagQuery(namedPart = "", question = "", opts = {}) {
  const part = String(namedPart || "").trim();
  const need = extractInformationNeed(question, { partHints: part ? [part] : [], ...opts });
  if (!part) return need.text || String(question || "").trim();
  if (!need.terms.length || need.generic) return `${part} ${PART_PROFILE_RAG_TERMS}`;
  return `${part} ${need.text} datasheet`;
}
