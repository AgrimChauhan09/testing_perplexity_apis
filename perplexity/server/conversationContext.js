import { extractProductHintsFromQuery } from "./groundedAnswerFinalize.js";
import { extractPartCandidates } from "./partNumbers.js";

export function extractLastUserQuery(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const lastUser = [...list].reverse().find((m) => m && m.role === "user");
  return lastUser ? String(lastUser.content || "").trim() : "";
}

/** Follow-up without repeating the series/model name (e.g. "output power?"). */
export function isLikelyProductFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 160) return false;
  if (extractProductHintsFromQuery(q).length) return false;
  return (
    /\?/.test(q) ||
    /^(can you|tell me|what about|how about|and the|also|please explain|ans\b)/i.test(q) ||
    /\b(its|it'?s)\s+(output|input|max|maximum)\b/i.test(q) ||
    /\b(output power|input voltage|input range|efficiency|dimensions|dimension|specifications?|specs?|datasheet|output current|max current|derating|temperature|compliance|60601|emi|isolation|leakage|form factor|mounting|model|rating|voltage|current|power)\b/i.test(
      q
    )
  );
}

/** Single-facet question — answer briefly (not a full datasheet rewrite). */
export function isNarrowSpecFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 140) return false;
  if (
    /\b(full spec|all spec|everything|complete spec|specifications of|tell me about|what are the spec)/i.test(
      q
    )
  ) {
    return false;
  }
  return (
    /\b(maximum|max|minimum|min)?\s*(output power|output current|input voltage|efficiency|dimensions|leakage|emi class)\b/i.test(
      q
    ) ||
    /\b(and\s+)?its\s+(maximum|max)?\s*(output power|output current|power)\b/i.test(q) ||
    /\bwhat is the\s+(maximum|max)\s+(output power|power rating)\b/i.test(q)
  );
}

export function shouldUseNarrowAnswerMode(messages = [], userQuery = "") {
  if (!isNarrowSpecFollowUp(userQuery)) return false;
  const list = Array.isArray(messages) ? messages : [];
  return list.some(
    (m) => m && m.role === "assistant" && String(m.content || "").trim().length >= 20
  );
}

function hintsFromMessageContent(content = "") {
  const fromQuery = extractProductHintsFromQuery(content);
  if (fromQuery.length) return fromQuery;

  const text = String(content);
  const patterns = [
    /\*\*(?:ARTESYN\s+)?(LPP|LCM|NCF|LGA|ME|NCFS)\s*(\d{2,5}[A-Z]?)\s*(?:series)?\*\*/i,
    /\b(?:ARTESYN\s+)?(LPP|LCM|NCF)\s*(\d{2,5}[A-Z]?)\s+series\b/i,
    /\bThe\s+(LPP|LCM|NCF)\s*(\d{2,5}[A-Z]?)\s+series\b/i,
    /\bThe\s+(LPP|LCM|NCF)(\d{2,5}[A-Z]?)\s+is\b/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) {
      const a = (m[1] || "").replace(/\s+/g, "");
      const b = (m[2] || "").replace(/\s+/g, "");
      const compact = b && /^\d/.test(b) ? `${a}${b}` : `${a}${b}`;
      if (compact.length >= 4) return [compact.toLowerCase()];
    }
  }
  return [];
}

/** Walk recent chat to find the active Advanced Energy product/series. */
export function resolveTopicHintFromMessages(messages = []) {
  const list = (Array.isArray(messages) ? messages : []).filter(
    (m) => m && (m.role === "user" || m.role === "assistant")
  );
  for (let i = list.length - 1; i >= 0 && i >= list.length - 14; i--) {
    const hints = hintsFromMessageContent(list[i].content || "");
    if (hints.length) return hints[0];
  }
  return "";
}

export function formatTopicLabel(topicHint = "") {
  const t = String(topicHint || "").trim().toLowerCase();
  if (!t) return "";
  const m = t.match(/^([a-z]+)(\d+[a-z]?)$/i);
  if (m) return `${m[1].toUpperCase()}${m[2].toUpperCase()}`;
  return t.toUpperCase();
}

const COMPANY_FOLLOW_UP_PRONOUN =
  /\b(it|its|it's|they|them|their|this|that|these|those|same|above|there|which one|the first|the second)\b/i;
const COMPANY_FOLLOW_UP_LEAD =
  /^(and|also|what about|how about|then|so|ok|okay|but|why|how|does|do|is|are|can|could|which|more|tell me more|explain)\b/i;
const COMPANY_SPEC_FOLLOW_UP =
  /\b(datasheet|package|pinout|pin count|pins?|stock|availability|price|pricing|lifecycle|rohs|lead[- ]free|ecc\s*n|msl|moisture|packaging|lead time|moq|voltage|current|temperature|replacement|alternative|cross reference|units?|quantity|qty|pieces?|pcs|order|quote|supply|ship|allocate|fulfill)\b/i;

const COMPANY_PROCUREMENT_FOLLOW_UP =
  /\b\d[\d,]*\s*units?\b|\bneed\s+[\d,]+|\b(want|require)\s+[\d,]+\s*(units?|pcs?|pieces?)?\b|\b(whole|full)\s+quantity\b|\b(supply|fulfill|ship)\b.*\b(whole|full|all|quantity|units?)\b/i;

const COMPANY_AVAILABILITY_FILTER_FOLLOW_UP =
  /\b(only\s+show|show\s+only|filter\s+to|limit\s+to)\b.*\b(available|in\s+stock|stocked)\b|\b(available|in\s+stock)\s+(only|now)\b/i;

const COMPANY_DENIAL_REASSURANCE_FOLLOW_UP =
  /\b(are you sure|you sure|really don'?t|still don'?t|don'?t you have|do you actually have|sure you don'?t)\b/i;

/** User doubts a prior "not found" answer — confirm absence in natural language. */
export function isDenialReassuranceFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 120) return false;
  return COMPANY_DENIAL_REASSURANCE_FOLLOW_UP.test(q);
}

/** Short or pronoun-led question that only makes sense with the previous turn. */
export function isCompanyFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 160) return false;
  if (extractPartCandidates(q, { max: 1 }).length) return false;
  const words = q.split(/\s+/).length;
  if (isDenialReassuranceFollowUp(q)) return true;
  if (COMPANY_FOLLOW_UP_PRONOUN.test(q)) return true;
  if (COMPANY_PROCUREMENT_FOLLOW_UP.test(q) && words <= 14) return true;
  if (COMPANY_AVAILABILITY_FILTER_FOLLOW_UP.test(q) && words <= 16) return true;
  if (words <= 4) return true;
  if (COMPANY_SPEC_FOLLOW_UP.test(q) && words <= 12) return true;
  return words <= 8 && COMPANY_FOLLOW_UP_LEAD.test(q) && COMPANY_SPEC_FOLLOW_UP.test(q);
}

/** Single-facet company follow-up — answer the new question, do not rewrite the datasheet. */
export function isNarrowCompanyFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 140) return false;
  if (
    /\b(full spec|all spec|everything|complete spec|specifications of|tell me about|what are the spec)\b/i.test(
      q
    )
  ) {
    return false;
  }
  if (COMPANY_PROCUREMENT_FOLLOW_UP.test(q) || COMPANY_AVAILABILITY_FILTER_FOLLOW_UP.test(q)) {
    return !/\b(compare|versus|vs\.?)\b/i.test(q);
  }
  return (
    COMPANY_SPEC_FOLLOW_UP.test(q) &&
    !/\b(compare|versus|vs\.?|and also|as well as|including)\b/i.test(q)
  );
}

/** What the user wants to know about a part — the terms worth keeping in a site search. */
const SEARCH_INTENT_TERMS = [
  "datasheet",
  "specification",
  "package",
  "pinout",
  "stock",
  "availability",
  "price",
  "pricing",
  "lead time",
  "lifecycle",
  "obsolete",
  "end of life",
  "eol",
  "replacement",
  "cross reference",
  "alternative",
  "rohs",
  "lead free",
  "temperature",
  "voltage",
  "current",
  "manufacturer",
  "authorized",
  "traceability",
  "certification",
  "packaging",
  "pin count",
  "moq",
  "units",
  "quantity",
  "supply",
  "order",
  "quote",
];

/**
 * A full sentence scoped with site: returns nothing on Google. Search the part
 * number plus the few terms that carry the question's intent instead.
 */
export function buildPartSearchQuery(userQuery = "", part = "") {
  const partToken = String(part || "").trim();
  if (!partToken) return String(userQuery || "").trim();

  const text = String(userQuery || "").toLowerCase();
  const intents = SEARCH_INTENT_TERMS.filter((term) => text.includes(term)).slice(0, 3);
  return [partToken, ...intents].join(" ").trim();
}

/** Most recent part / program named anywhere in the conversation before this turn. */
export function resolveCompanyTopicFromMessages(messages = []) {
  const history = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .slice(0, -1)
    .slice(-10);

  // Prefer the latest user-named part so an assistant that lists related OPNs
  // cannot steal the subject of the next follow-up.
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== "user") continue;
    const [part] = extractPartCandidates(history[i].content || "", { max: 1 });
    if (part) return part;
  }

  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== "assistant") continue;
    const [part] = extractPartCandidates(String(history[i].content || "").slice(0, 600), { max: 1 });
    if (part) return part;
  }
  return "";
}

/** The last question that stood on its own — the subject a fragment refers back to. */
function lastStandaloneUserQuestion(messages = []) {
  const priorUsers = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.role === "user")
    .map((m) => String(m.content || "").trim())
    .filter(Boolean)
    .slice(0, -1);

  for (let i = priorUsers.length - 1; i >= 0; i--) {
    if (!isCompanyFollowUp(priorUsers[i])) return priorUsers[i];
  }
  return priorUsers[priorUsers.length - 1] || "";
}

/**
 * Non-AE clients: pin the follow-up to the product or question it refers back
 * to. Concatenating every earlier question instead mixed unrelated subjects
 * into one site search, which is how follow-ups ended up on the wrong topic.
 */
function resolveCompanySearchQuery(messages, userQuery) {
  const partsInQuestion = extractPartCandidates(userQuery, { max: 2 });

  if (partsInQuestion.length) {
    return {
      userQuery,
      searchQuery: buildPartSearchQuery(userQuery, partsInQuestion[0]),
      topicHint: partsInQuestion[0],
      isFollowUp: false,
      isNarrowFollowUp: false,
    };
  }

  if (!isCompanyFollowUp(userQuery)) {
    return { userQuery, searchQuery: userQuery, topicHint: "", isFollowUp: false, isNarrowFollowUp: false };
  }

  const topicHint = resolveCompanyTopicFromMessages(messages);
  const anchor = topicHint || lastStandaloneUserQuestion(messages);
  if (!anchor) {
    return { userQuery, searchQuery: userQuery, topicHint: "", isFollowUp: false, isNarrowFollowUp: false };
  }

  const searchQuery = topicHint
    ? buildPartSearchQuery(userQuery, topicHint)
    : `${anchor} ${userQuery}`.replace(/\s+/g, " ").trim().slice(0, 300);
  const list = Array.isArray(messages) ? messages : [];
  const hasPriorAnswer = list.some(
    (m) => m && m.role === "assistant" && String(m.content || "").trim().length >= 20
  );
  const denialReassurance = hasPriorAnswer && isDenialReassuranceFollowUp(userQuery);
  return {
    userQuery,
    searchQuery,
    topicHint,
    isFollowUp: true,
    isNarrowFollowUp:
      denialReassurance || (hasPriorAnswer && isNarrowCompanyFollowUp(userQuery)),
  };
}

/**
 * Search API query + display query for grounded Standard/Pro turns.
 * Follow-ups inherit product context from prior user/assistant messages.
 */
export function resolveGroundedSearchQuery(messages = [], options = {}) {
  const userQuery = extractLastUserQuery(messages);
  if (!userQuery) {
    return { userQuery: "", searchQuery: "", topicHint: "", isFollowUp: false };
  }
  if (options.advancedEnergy === false) {
    return resolveCompanySearchQuery(messages, userQuery);
  }

  const hintsInQuestion = extractProductHintsFromQuery(userQuery);
  const followUp = isLikelyProductFollowUp(userQuery);
  const topicHint =
    hintsInQuestion[0] || (followUp ? resolveTopicHintFromMessages(messages) : "");

  let searchQuery = userQuery;
  if (topicHint && !hintsInQuestion.includes(topicHint)) {
    const label = formatTopicLabel(topicHint);
    searchQuery =
      `${label} ${userQuery} Advanced Energy official datasheet specifications`.trim();
  }

  const narrowMode = shouldUseNarrowAnswerMode(messages, userQuery);

  return {
    userQuery,
    searchQuery,
    topicHint,
    isFollowUp: Boolean((followUp && topicHint) || narrowMode),
    isNarrowFollowUp: narrowMode,
  };
}
