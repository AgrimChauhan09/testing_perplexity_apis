import { extractProductHintsFromQuery } from "./groundedAnswerFinalize.js";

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

/** Short or pronoun-led question that only makes sense with the previous turn. */
export function isCompanyFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 140) return false;
  const words = q.split(/\s+/).length;
  return COMPANY_FOLLOW_UP_PRONOUN.test(q) || words <= 3 || (words <= 7 && COMPANY_FOLLOW_UP_LEAD.test(q));
}

/** Non-AE clients: carry the earlier question(s) into the site search so follow-ups stay on topic. */
function resolveCompanySearchQuery(messages, userQuery) {
  const priorUsers = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.role === "user")
    .map((m) => String(m.content || "").trim())
    .filter(Boolean)
    .slice(0, -1);
  if (!priorUsers.length || !isCompanyFollowUp(userQuery)) {
    return { userQuery, searchQuery: userQuery, topicHint: "", isFollowUp: false, isNarrowFollowUp: false };
  }
  const context = [];
  for (let i = priorUsers.length - 1; i >= 0 && context.length < 3; i--) {
    context.unshift(priorUsers[i]);
    if (!isCompanyFollowUp(priorUsers[i])) break;
  }
  const searchQuery = `${context.join(" ")} ${userQuery}`.replace(/\s+/g, " ").trim().slice(0, 300);
  return { userQuery, searchQuery, topicHint: "", isFollowUp: true, isNarrowFollowUp: false };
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
