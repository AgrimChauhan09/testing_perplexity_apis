import {
  collectRecentAssistantProductOrder,
  collectRecommendedMpnsFromThread,
  collectUserIntroducedParts,
  isCompareClosestMatchesQuery,
  isComparisonOrPluralReferenceQuery,
  isOrdinalProductReferenceQuery,
  parseOrderedProductsFromAssistantBody,
  pendingCommerceQuantityAwaitingMpn,
  resolveComparisonPairFromThread,
  resolveOrdinalProductIndex,
} from "./conversationEntities.js";
import { buildMergedParametricUserQuery } from "../intent/rochesterQueryConstraints.js";
import { resolveActivePartForFollowUp } from "./conversationEntityResolve.js";
import { isExplicitTopicSwitchRequest } from "../intent/rochesterConversationalIntent.js";
import { isCommercePricingTableFollowUp } from "../intent/rochesterProductMemory.js";

function recentPartFromThread(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const introduced = collectUserIntroducedParts(list);
  if (introduced.length) return introduced[introduced.length - 1];
  for (let i = list.length - 1; i >= 0; i--) {
    const [part] = extractPartCandidates(String(list[i]?.content || ""), { max: 1 });
    if (part && part.length >= 6) return part;
  }
  return "";
}

export function isManufacturerBrandConfirmFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 160) return false;
  return (
    /\b(is that|is this|is it)\b/i.test(q) &&
    /\bpart\b/i.test(q) &&
    /\b(stmicro|stmicroelectronics|manufacturer|made by)\b/i.test(q)
  );
}

const FACET_ATTRIBUTE_RE =
  /\b(lead[- ]?free|pb[- ]?free|rohs|reach|halogen[- ]?free|msl|moisture(?:\s+sensitivity)?|eccn|hts|aec[- ]?q|automotive|package|manufacturer|category|pinout|pin count|clock|frequency|voltage|temperature|compliant|compliance|lifecycle|obsolete|eol|description)\b/i;

export function isAttributeFacetQuestion(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 240) return false;
  if (
    /\b(tell me about|explain|describe|full spec|all spec|technical overview|more details|deep dive|specifications?)\b/i.test(
      q
    )
  ) {
    return false;
  }
  if (/\b(compare|versus|vs\.?|difference between)\b/i.test(q)) return false;
  const yesNo = /^(?:is|are|does|do|can|has|have|was|were)\b/i.test(q);
  const whatFacet = /\bwhat(?:'s| is| about)\b/i.test(q) && FACET_ATTRIBUTE_RE.test(q);
  return FACET_ATTRIBUTE_RE.test(q) && (yesNo || whatFacet || /\b(this|that|it|its|the part)\b/i.test(q) || extractPartCandidates(q, { max: 1 }).length > 0);
}

function isFacetAttributeFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 240) return false;
  if (isOrdinalProductReferenceQuery(q)) return true;
  if (isManufacturerBrandConfirmFollowUp(q)) return true;
  if (isAttributeFacetQuestion(q)) return true;
  if (/\b(who|what)\s+is\b/i.test(q) && /\b(manufacturer|category|package|rohs|description)\b/i.test(q)) {
    return true;
  }
  if (/\b(stock|availability|price|pricing|inventory|in stock|units available)\b/i.test(q)) {
    return false;
  }
  if (/\b(full|complete|all)\s+(spec|detail)/i.test(q)) return false;
  if (/\b(give|show|list|tell me)\s+(me\s+)?(the\s+)?(spec|detail)/i.test(q)) return false;
  return (
    /\b(what is|what's|and)\s+(its|their|the)\s+(category|package|manufacturer|rohs|description)\b/i.test(
      q
    ) ||
    /\bwhat about\s+(its|their|the)\s+(category|package|manufacturer|rohs|description)\b/i.test(
      q
    ) ||
    /\b(its|their)\s+(category|package|manufacturer|rohs|voltage|frequency|memory|price|stock)\b/i.test(
      q
    ) ||
    /\bwhat was its\s+(category|package|price|stock|voltage)\b/i.test(q) ||
    /\boperating voltage\b/i.test(q)
  );
}
import { extractProductHintsFromQuery } from "./groundedAnswerFinalize.js";
import {
  extractPartCandidates,
  extractRequestedCatalogPart,
  extractSubjectPartCandidates,
  normalizePartKey,
  partPrefixKey,
  preferPartCandidate,
  stripUrlsForPartExtraction,
} from "./partNumbers.js";

/** Chip suggestions must not become the "active part" for the next user question. */
export function stripRelatedQuestionsSection(content = "") {
  return String(content).replace(/\n##\s*Related questions[\s\S]*$/i, "").trim();
}

/** Fresh product / discovery question — not a pronoun-led facet of the prior turn. */
export function isNewTopicUserQuery(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length < 12) return false;
  if (extractPartCandidates(q, { max: 1 }).length) return false;
  const words = q.split(/\s+/).length;
  const discoveryLead = /\b(find|show me|give me|list|recommend|suggest|looking for|need a|need an|search for)\b/i.test(
    q
  );
  const parametricDiscovery =
    discoveryLead &&
    words >= 10 &&
    /\b(regulator|ldo|mosfet|op[- ]?amp|microcontroller|mcu|sensor|transistor|diode|capacitor|inductor|igbt|gan|sic|amplifier)\b/i.test(
      q
    );
  if (parametricDiscovery) return true;
  if (isCompanyFollowUp(q)) return false;
  if (isOrdinalProductReferenceQuery(q)) return false;
  if (
    /\b(who|what)\s+is\b/i.test(q) &&
    /\b(manufacturer|category|package|rohs|voltage|description)\b/i.test(q) &&
    /\b(product|part|item|one)\b/i.test(q)
  ) {
    return false;
  }
  return (
    discoveryLead ||
    (/\b(what is|who is|how do|how does|explain|tell me about|describe)\b/i.test(q) && words >= 7)
  ) &&
    !/\bshow me\s+(its|the|their|this|that)\b/i.test(q);
}

/**
 * User turn that opens a new subject (part lookup, discovery). Must not treat
 * "has a part number" as follow-up — that was dropping prior turns from scope.
 */
function isCatalogListPaginationRequest(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 160) return false;
  if (/\bmore\s+(memory|voltage|capacity|details|information|specs?)\b/i.test(q)) return false;
  return (
    /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+more\b/i.test(q) ||
    /\b(?:give|show|get)\s+(?:me\s+)?(?:\d{1,2}\s+)?more\b/i.test(q) ||
    /\bmore\s+(?:products?|parts?|options?|items?|op[- ]?amps?)\b/i.test(q)
  );
}

/** Same catalogue thread — do not reset topic anchors on refinement / filter follow-ups. */
export function isRefiningPriorProductSearch(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 220) return false;
  if (isCatalogListPaginationRequest(q)) return true;
  if (isCompanyFollowUp(q)) return true;
  if (COMPANY_FOLLOW_UP_PRONOUN.test(q)) return true;
  if (
    /\b(from (the )?(list|table|above|those|these)|of those|among (those|these)|which one|pick one|the (first|second|third|cheapest|best))\b/i.test(
      q
    )
  ) {
    return true;
  }
  if (isOrdinalProductReferenceQuery(q)) return true;
  if (/\b(also|instead|rather|same criteria|same filters|keep (the )?filters|still|narrow|filter|only show|show only)\b/i.test(q)) {
    return true;
  }
  if (/\bfind\s+(one|a part|something)\s+(that|with|under|in|from)\b/i.test(q)) return true;
  if (/\b(any|another)\s+(that|with|in)\b/i.test(q)) return true;
  if (/\b(whole|full|entire)\s+(of\s+the\s+)?quantity\b/i.test(q)) return true;
  if (/\bcan\s+you\s+supply\b/i.test(q)) return true;
  if (/\b(supply|fulfill|ship|allocate)\b/i.test(q) && /\b(whole|full|all|quantity|units?)\b/i.test(q)) {
    return true;
  }
  return false;
}

/** Same MPN already named earlier in the thread (not a new subject). */
export function partDiscussedEarlierInThread(messages = [], part = "") {
  const key = normalizePartKey(part);
  if (!key) return false;
  const list = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < list.length - 1; i++) {
    const m = list[i];
    if (m?.role !== "user" && m?.role !== "assistant") continue;
    const found = extractPartCandidates(String(m.content || ""), { max: 8 });
    if (found.some((p) => normalizePartKey(p) === key)) return true;
  }
  return false;
}

/** Polite re-lookup of a catalogue MPN already discussed in this thread. */
export function isRepeatCatalogPartLookup(text = "", messages = []) {
  const q = String(text || "").trim();
  const [part] = extractPartCandidates(q, { max: 1 });
  if (!part) return false;
  const politeLookup =
    /^\s*(can|could)\s+you\s+(find|look\s*up|show|get|check)\b/i.test(q) ||
    /^\s*(do\s+you\s+have|is\s+.+\s+available)\b/i.test(q) ||
    /^\s*i(?:'m| am)\s+looking\s+for\b/i.test(q);
  if (!politeLookup) return false;
  return partDiscussedEarlierInThread(messages, part);
}

export function isStandaloneTopicAnchor(text = "", messages = []) {
  const q = String(text || "").trim();
  if (!q) return false;
  const list = Array.isArray(messages) ? messages : [];
  if (isCommercePricingTableFollowUp(q) && recentPartFromThread(list)) {
    return false;
  }
  if (isExplicitTopicSwitchRequest(q)) return true;
  if (isCatalogListPaginationRequest(q)) return false;
  // A design question about the part already under discussion ("Can this exact part run
  // in an 85 °C enclosure?", "Set the UVLO to 10.8 V with R3 = 31.2 kΩ…") names no part
  // and asks for no other one: it continues the thread, however long or "how does" it is.
  if (
    !extractPartCandidates(q, { max: 1 }).length &&
    list.slice(0, -1).some((m) => m?.role === "user" && extractPartCandidates(m.content || "", { max: 1 }).length) &&
    !/\b(?:find|recommend|suggest|alternatives?|replacements?|substitutes?|cross[- ]?ref\w*|looking\s+for|search\s+for|list|show\s+me|other\s+(?:parts|options|products))\b/i.test(q) &&
    (/\b(?:this|that|the\s+same)\s+(?:exact\s+)?(?:part|device|chip|ic|grade|variant|version|package|one)\b|\b(?:it|its|it's)\b/i.test(q) ||
      /\d\s*(?:[pnuµμmkKM]?(?:V|A|W|Ω|ohms?|Hz|F|s)\b|°\s?C|%)/.test(q))
  ) {
    return false;
  }
  // "Find a DSP for legacy audio processing. I need an ADSP-21xx family device …" after a
  // flash search: a long, self-contained request with no reference back is a new subject
  // (it was resolved to the previous flash MPN and answered about that part).
  if (
    q.length >= 60 &&
    // "I need to store a 300-byte log…" / "I want the converter to start at 18 V" use the
    // current part; "I need a 3.3 V LDO" asks for a new one.
    /^(?:i\s+(?:need|want|am|have|require)(?!\s+(?:to|the|it|its|this|that)\b)|we\s+need(?!\s+(?:to|the|it|its|this|that)\b)|find|looking\s+for|recommend|suggest|my\s+(?:bom|board|design|customer))\b/i.test(q) &&
    // "I want to drive a SiC MOSFET at 18 V. Is this variant suitable …" points back.
    !/\b(?:these|those|them|it|its|(?:this|that)\s+(?:part|variant|version|device|chip|ic|one|option|grade|model)|same|above|previous|earlier|listed)\b/i.test(q)
  ) {
    return true;
  }
  // A part number the thread has never seen opens a new subject, whatever the
  // phrasing ("We need 3,000 pieces of X shipped to our CM" reads like a
  // commerce follow-up, but earlier RoHS / temperature filters were about a
  // different part and must not carry over). Exception: the user is supplying
  // the MPN a pending quantity question was waiting for.
  {
    const prior = list.slice(0, -1);
    const priorHasPart = prior.some((m) => m?.role === "user" && extractPartCandidates(m.content || "", { max: 1 }).length);
    // "can I use a 1N5400 as the catch diode?" names a component, not a new subject.
    const [named] = extractSubjectPartCandidates(q, { max: 3, hasPriorPart: priorHasPart });
    if (
      named &&
      prior.some((m) => m?.role === "user") &&
      !partDiscussedEarlierInThread(list, named) &&
      !pendingCommerceQuantityAwaitingMpn(list, q)
    ) {
      return true;
    }
  }
  // New discovery beats short spec/stock phrasing (e.g. "Find a 3.3 V LDO…" mid-thread).
  if (isNewTopicUserQuery(q)) return true;
  if (isCompanyFollowUp(q)) return false;
  if (isRefiningPriorProductSearch(q)) return false;
  if (extractSubjectPartCandidates(q, { max: 3, hasPriorPart: list.slice(0, -1).some((m) => m?.role === "user" && extractPartCandidates(m.content || "", { max: 1 }).length) }).length) {
    const [named] = extractPartCandidates(q, { max: 1 });
    if (isRepeatCatalogPartLookup(q, list)) return false;
    if (pendingCommerceQuantityAwaitingMpn(list, q)) return false;
    if (named && partDiscussedEarlierInThread(list, named) && isAttributeFacetQuestion(q)) {
      return false;
    }
    if (isAttributeFacetQuestion(q) && !/\b(tell me about|what is this part|explain this part)\b/i.test(q)) {
      return false;
    }
    return true;
  }
  if (isNewTopicUserQuery(q)) return true;
  if (/\b(find|show|list|give me|looking for|search for)\b/i.test(q)) return true;
  if (/\bgive\s+(?:me\s+)?\d{1,2}\s+(?:different\s+)?(?:products?|parts?)\b/i.test(q)) return true;
  if (/\bshow\s+\d{1,2}\s+/i.test(q) && /\b(ldo|regulator|options?|products?|parts?)\b/i.test(q)) {
    return true;
  }
  const words = q.split(/\s+/).length;
  if (
    words >= 5 &&
    /\b(explain|describe|tell me about|what is|what are|how does|how do)\b/i.test(q) &&
    !COMPANY_FOLLOW_UP_PRONOUN.test(q) &&
    !isOrdinalProductReferenceQuery(q) &&
    !isRefiningPriorProductSearch(q)
  ) {
    return true;
  }
  return false;
}

/** Messages belonging to the current standalone question (excludes earlier Q1 + its a/b/c/d follow-ups). */
export function sliceMessagesForActiveTopic(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (m?.role !== "user") continue;
    const q = String(m.content || "").trim();
    if (!q) continue;
    if (isStandaloneTopicAnchor(q, list.slice(0, i + 1))) start = i;
    if (isExplicitTopicSwitchRequest(q)) start = i;
  }
  return list.slice(start);
}

/** Max user turns kept inside one topic for Groq + product memory (ChatGPT-style window). */
export const TOPIC_USER_TURN_WINDOW = 10;

/**
 * Active topic only, then the last N user questions (+ their assistant replies).
 * New standalone question resets the topic via {@link sliceMessagesForActiveTopic}.
 */
export function sliceMessagesForActiveTopicWindow(messages = [], maxUserTurns = TOPIC_USER_TURN_WINDOW) {
  const topic = sliceMessagesForActiveTopic(messages);
  const list = Array.isArray(topic) ? topic : [];
  const cap = Math.max(1, Number(maxUserTurns) || TOPIC_USER_TURN_WINDOW);
  if (!list.length) return list;

  let userCount = 0;
  let start = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role !== "user") continue;
    userCount += 1;
    if (userCount > cap) {
      start = i + 1;
      break;
    }
  }
  return list.slice(start);
}

/** Longest product table in the active topic (stable across later short assistant turns). */
export function collectCanonicalAssistantProductOrder(messages = [], max = 12) {
  const scope = sliceMessagesForActiveTopic(messages);
  let best = [];
  for (const msg of scope) {
    if (msg?.role !== "assistant") continue;
    const order = parseOrderedProductsFromAssistantBody(String(msg.content || ""));
    if (order.length > best.length) best = order;
  }
  return best.slice(0, max);
}

/** Preferred MPN order for ordinals / compare / cheapest in the current topic. */
export function productOrderForFollowUp(messages = []) {
  const canonical = collectCanonicalAssistantProductOrder(messages);
  if (canonical.length >= 2) return canonical;
  const assistant = collectRecentAssistantProductOrder(messages);
  if (assistant.length) return assistant;
  return collectUserIntroducedParts(messages);
}

/** User-message indices that opened a distinct topic (Q1, Q2, …). */
export function listTopicAnchorIndices(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const indices = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.role !== "user") continue;
    const q = String(list[i].content || "").trim();
    if (!q) continue;
    if (isStandaloneTopicAnchor(q, list.slice(0, i + 1))) indices.push(i);
    if (isExplicitTopicSwitchRequest(q)) indices.push(i);
  }
  // The opening question always starts the first topic. A first question that is not a
  // "standalone anchor" ("BZX84C56LT1G zener: nominal zener voltage…") was dropped once a later
  // part opened a topic, so "back to the zener" had no earlier topic to return to.
  const firstUser = list.findIndex((m) => m?.role === "user");
  if (firstUser >= 0 && !(indices[0] <= firstUser)) indices.unshift(firstUser);
  return indices;
}

/** One topic segment: from anchor user turn until the next anchor (or end). */
export function sliceMessagesForTopicAt(messages = [], anchorIndex = 0) {
  const list = Array.isArray(messages) ? messages : [];
  const anchors = listTopicAnchorIndices(list);
  const pos = anchors.indexOf(anchorIndex);
  let end = list.length;
  if (pos >= 0 && pos + 1 < anchors.length) end = anchors[pos + 1];
  return list.slice(Math.max(0, anchorIndex), end);
}

const TOPIC_STOP_WORDS = new Set([
  "about",
  "also",
  "and",
  "are",
  "can",
  "could",
  "do",
  "does",
  "for",
  "have",
  "how",
  "is",
  "show",
  "that",
  "the",
  "this",
  "what",
  "when",
  "where",
  "which",
  "with",
  "you",
  "your",
]);

const TOPIC_DESCRIPTOR_RES = [
  /\binfineon\b/, /\b(?:ti|texas instruments)\b/, /\bonsemi\b|\bon semiconductor\b/, /\brenesas\b|\bintersil\b/,
  /\bnxp\b/, /\bmicrochip\b/, /\banalog devices\b/, /\bst(?:microelectronics)?\b/, /\bvishay\b/, /\bnexperia\b/,
  /\bmosfets?\b|\bcoolmos\b/, /\bigbts?\b/, /\btriacs?\b|\bthyristors?\b/, /\bzeners?\b/, /\btvs\b/,
  /\b(?:ldo|regulators?)\b/, /\be?eproms?\b/, /\bcomparators?\b/, /\bop-?amps?\b/, /\badcs?\b/, /\bdacs?\b/,
  /\bisolators?\b/, /\btemperature sensors?\b/, /\bcurrent sensors?\b/, /\bgate drivers?\b/, /\bmotor drivers?\b/,
  /\bhigh[- ]side switch(?:es)?\b/, /\bpfc\b/, /\bbuck\b/, /\bamplifiers?\b/, /\bbuffers?\b/, /\blna\b/,
];

function topicBlobAt(list = [], anchorIndex = 0) {
  return sliceMessagesForTopicAt(list, anchorIndex)
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .map((m) => stripRelatedQuestionsSection(String(m.content || "")))
    .join("\n")
    .toLowerCase();
}

/**
 * How strongly a follow-up points at the topic opened at anchorIndex. With
 * `excludeBlob` (the latest topic's text) only words that topic does NOT share
 * count: "its maximum ground current over temperature" also matches an older
 * charger topic, but those words say nothing about which part "its" means.
 */
function scoreTopicAnchorForFollowUp(messages = [], anchorIndex = 0, userQuery = "", excludeBlob = "") {
  const list = Array.isArray(messages) ? messages : [];
  const slice = sliceMessagesForTopicAt(list, anchorIndex);
  const blob = topicBlobAt(list, anchorIndex);
  const q = String(userQuery || "").trim().toLowerCase();
  if (!q || !blob) return 0;
  const shared = (term) => Boolean(excludeBlob) && excludeBlob.includes(term);

  let score = 0;
  for (const term of SEARCH_INTENT_TERMS) {
    if (q.includes(term) && blob.includes(term) && !shared(term)) score += 3;
  }

  // "the Infineon regulator", "the EPROM", "the TI part": a maker or device-class word that
  // only this earlier topic mentions names it as the subject.
  for (const re of TOPIC_DESCRIPTOR_RES) {
    if (re.test(q) && re.test(blob) && !(excludeBlob && re.test(excludeBlob))) score += 4;
  }

  const anchorQ = String(list[anchorIndex]?.content || "").toLowerCase();
  for (const token of anchorQ.split(/\s+/)) {
    const t = token.replace(/[^a-z0-9]/gi, "");
    if (t.length >= 5 && !TOPIC_STOP_WORDS.has(t) && q.includes(t) && !shared(t)) score += 4;
  }

  const topicPart = resolveCompanyTopicFromMessages([
    ...slice,
    { role: "user", content: userQuery },
  ]);
  if (topicPart) {
    // Compare in the same normalized form ("ADP1713AUJZ-0.75R7" in the text vs
    // its key): otherwise only parts without - or / ever earned this bonus.
    // An earlier topic (excludeBlob set) earns it only when the follow-up itself
    // names that part; every topic mentions its own part.
    const key = partPrefixKey(topicPart);
    const qKey = normalizePartKey(q);
    const named = qKey.includes(key);
    const inTopic = normalizePartKey(blob).includes(normalizePartKey(topicPart));
    if (key.length >= 6 && (named || (!excludeBlob && inTopic))) {
      score += 12;
    }
  }

  score += anchorIndex / 10_000;
  return score;
}

/** Which earlier Q1/Q2 block this follow-up most likely refers to. */
export function pickTopicAnchorIndexForFollowUp(messages = [], userQuery = "") {
  const list = Array.isArray(messages) ? messages : [];
  const anchors = listTopicAnchorIndices(list);
  if (!anchors.length) return 0;
  if (anchors.length === 1) return anchors[0];

  const q = String(userQuery || "").trim().toLowerCase();

  if (/\b(first|earliest|originally|initial)\b/i.test(q) && /\b(part|question|one|topic|query|mpn|product)\b/i.test(q)) {
    return anchors[0];
  }
  if (/\b(previous|prior|earlier|before that|back to|go back)\b/i.test(q)) {
    return anchors.length >= 2 ? anchors[anchors.length - 2] : anchors[0];
  }

  const partsInQ = extractPartCandidates(userQuery, { max: 2 }).map((p) => normalizePartKey(p));
  if (partsInQ.length) {
    for (let a = anchors.length - 1; a >= 0; a--) {
      const slice = sliceMessagesForTopicAt(list, anchors[a]);
      const [anchorPart] = extractPartCandidates(String(list[anchors[a]]?.content || ""), { max: 1 });
      const topicPart = resolveCompanyTopicFromMessages(slice);
      const keys = [anchorPart, topicPart]
        .filter(Boolean)
        .map((p) => normalizePartKey(p));
      if (keys.some((k) => partsInQ.includes(k))) return anchors[a];
    }
  }

  // The latest topic is the default subject of "it / its / this part". An
  // earlier topic only takes over when the follow-up names something that
  // belongs to it and not to the latest topic.
  const latest = anchors[anchors.length - 1];
  const latestBlob = topicBlobAt(list, latest);
  let bestIdx = latest;
  let bestScore = scoreTopicAnchorForFollowUp(list, latest, userQuery);
  for (const ai of anchors.slice(0, -1)) {
    const s = scoreTopicAnchorForFollowUp(list, ai, userQuery, latestBlob);
    if (s >= 4 && s > bestScore) {
      bestScore = s;
      bestIdx = ai;
    }
  }

  const pronounOnly =
    COMPANY_FOLLOW_UP_PRONOUN.test(userQuery) &&
    !SEARCH_INTENT_TERMS.some((term) => q.includes(term)) &&
    bestScore < 4;
  if (pronounOnly) return anchors[anchors.length - 1];

  return bestIdx;
}

/**
 * Message window used to resolve part/topic for search — not always the latest
 * anchor when the user returns to an earlier subject (Q1 after Q2).
 */
export function pickMessageScopeForSearch(messages = [], userQuery = "", options = {}) {
  const advancedEnergy = options.advancedEnergy === true;
  const q = String(userQuery || "").trim();
  const list = Array.isArray(messages) ? messages : [];
  if (isStandaloneTopicAnchor(q, list)) {
    return sliceMessagesForActiveTopic(messages);
  }
  const followUp = advancedEnergy
    ? !isNewTopicUserQuery(q) && isLikelyProductFollowUp(q)
    : isCompanyFollowUp(q);

  if (!followUp || extractPartCandidates(q, { max: 1 }).length) {
    return sliceMessagesForActiveTopic(messages);
  }

  const anchors = listTopicAnchorIndices(messages);
  if (anchors.length <= 1) return sliceMessagesForActiveTopic(messages);

  if (isPriorAnswerRecallFollowUp(q) || isTypoClarificationFollowUp(q)) {
    return sliceMessagesForTopicAt(messages, anchors[anchors.length - 1]);
  }

  const anchorIdx = pickTopicAnchorIndexForFollowUp(messages, userQuery);
  return sliceMessagesForTopicAt(messages, anchorIdx);
}

/** Whether the search query should be rewritten with full-thread context before the Search API. */
export function shouldContextualizeSearchQuery(userQuery = "", options = {}) {
  const q = String(userQuery || "").trim();
  if (!q) return false;
  if (isStandaloneTopicAnchor(q, options.messages || [])) return false;
  if (options.isFollowUp || options.isNarrowFollowUp) return true;
  if (options.advancedEnergy === true) {
    if (!isNewTopicUserQuery(q) && isLikelyProductFollowUp(q)) return true;
  } else if (isCompanyFollowUp(q)) {
    return true;
  }
  if (
    q.length <= 140 &&
    COMPANY_FOLLOW_UP_PRONOUN.test(q) &&
    !extractPartCandidates(q, { max: 1 }).length
  ) {
    return true;
  }
  return false;
}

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
  const cleaned = stripRelatedQuestionsSection(content);
  const fromQuery = extractProductHintsFromQuery(cleaned);
  if (fromQuery.length) return fromQuery;

  const text = cleaned;
  const patterns = [
    /\*\*(?:Rochester\s+)?(LPP|LCM|NCF|LGA|ME|NCFS)\s*(\d{2,5}[A-Z]?)\s*(?:series)?\*\*/i,
    /\b(?:Rochester\s+)?(LPP|LCM|NCF)\s*(\d{2,5}[A-Z]?)\s+series\b/i,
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

/** Walk recent chat to find the active Rochester product/series. */
export function resolveTopicHintFromMessages(messages = []) {
  const list = sliceMessagesForActiveTopic(messages).filter(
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
/** "give me in detail", "elaborate", "more info" — asks for more on the previous answer. */
const COMPANY_DETAIL_FOLLOW_UP =
  /\b(in\s+details?|more\s+details?|detailed|details|elaborate|expand(\s+on)?|more\s+info(rmation)?|tell\s+me\s+more|full\s+(specs?|specifications|details)|explain\s+(more|further|them|it|these|those|both))\b/i;
const COMPANY_DETAIL_NEW_TOPIC = /\babout\s+(?!(it|them|these|those|this|that|both|the\s+above)\b)\w+/i;
const COMPANY_FOLLOW_UP_LEAD =
  /^(and|also|what about|how about|then|so|ok|okay|but|why|how|does|do|is|are|can|could|which|more|tell me more|explain)\b/i;
const COMPANY_SPEC_FOLLOW_UP =
  /\b(datasheet|package|pinout|pin count|pins?|stock|availability|price|pricing|cost|lifecycle|rohs|lead[- ]free|ecc\s*n|msl|moisture|packaging|lead time|moq|voltage|current|temperature|replacement|alternative|cross reference|units?|quantity|qty|pieces?|pcs|order|quote|supply|ship|allocate|fulfill)\b/i;

const COMPANY_PROCUREMENT_FOLLOW_UP =
  /\b\d[\d,]*\s*units?\b|\bneed\s+[\d,]+|\b(want|require)\s+[\d,]+\s*(units?|pcs?|pieces?)?\b|\b(whole|full)\s+quantity\b|\b(supply|fulfill|ship)\b.*\b(whole|full|all|quantity|units?)\b|\b(can|could)\s+(i|we)\s+get\b|\bfor\s+a\s+prototype\b|\banother\s+[\d,]+\b|\bprototype\b[^.]{0,40}\b(later|\d)/i;

const COMPANY_AVAILABILITY_FILTER_FOLLOW_UP =
  /\b(only\s+show|show\s+only|filter\s+to|limit\s+to)\b.*\b(available|in\s+stock|stocked)\b|\b(available|in\s+stock)\s+(only|now)\b/i;

const COMPANY_DENIAL_REASSURANCE_FOLLOW_UP =
  /\b(are you sure|you sure|really don'?t|still don'?t|don'?t you have|do you actually have|sure you don'?t)\b/i;

/** User doubts a prior "not found" answer — confirm absence in natural language. */
export function isDenialReassuranceFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 120) return false;
  if (isPartIdentityConfirmationFollowUp(q)) return false;
  return COMPANY_DENIAL_REASSURANCE_FOLLOW_UP.test(q);
}

/**
 * User asks to confirm the active MPN (e.g. "are you sure it is EN80C186XL-12?")
 * — prose yes/no only, not a Part details table.
 */
export function isPartIdentityConfirmationFollowUp(text = "", messages = []) {
  const q = String(text || "").trim();
  if (!q || q.length > 180) return false;
  if (/\b(stock|price|pricing|cost|inventory|in stock)\b/i.test(q)) return false;
  const [named] = extractPartCandidates(q, { max: 1 });
  if (!named || named.length < 4) return false;
  const asksIdentity =
    (/\b(are you sure|you sure)\b/i.test(q) && /\b(it\s+is|that's|this\s+is|the\s+right)\b/i.test(q)) ||
    /\b(is it really|confirm (that )?it is|confirm (this|that) (is|part))\b/i.test(q) ||
    (/\b(are you sure|you sure)\b/i.test(q) && normalizePartKey(q).includes(normalizePartKey(named)));
  if (!asksIdentity) return false;
  const threadPart =
    resolveAuthoritativeListedMpnFromThread(messages, q) ||
    resolvePartFromLastAssistant(messages, q) ||
    "";
  if (threadPart && normalizePartKey(threadPart) === normalizePartKey(named)) return true;
  return /\b(are you sure|you sure)\b/i.test(q) && /\bit\s+is\b/i.test(q);
}

export function isPriorAnswerRecallFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 200) return false;
  return (
    /\b(complete|full|exact|correct)\s+part\s+number\b/i.test(q) ||
    /\bwhat\s+(is\s+the\s+)?part\s+number\s+(you\s+found|did\s+you\s+find)\b/i.test(q) ||
    /\bwhich\s+part\s+(number\s+)?(did\s+you\s+find|was\s+that|you\s+(found|meant))\b/i.test(q) ||
    /\bwhat\s+was\s+the\s+(correct|right|full)\s+(mpn|opn|sku)\b/i.test(q) ||
    /\bpart\s+number\s+you\s+found\b/i.test(q)
  );
}

/** Last catalogue MPN the assistant named in this thread. */
export function resolvePartFromLastAssistant(messages = [], userQuery = "") {
  const scoped = pickMessageScopeForSearch(
    messages,
    userQuery || extractLastUserQuery(messages)
  );
  const userParts = collectUserIntroducedParts(scoped);
  const history = scoped
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .slice(0, -1);
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== "assistant") continue;
    const body = stripUrlsForPartExtraction(
      stripRelatedQuestionsSection(String(history[i].content || ""))
    );
    const bold = [...body.matchAll(/\*\*([^*]{4,28})\*\*/g)]
      .map((m) => m[1].trim())
      .filter((t) => extractPartCandidates(t, { max: 1 })[0]);
    const parts = extractPartCandidates(body, { max: 8 });
    const merged = [...bold, ...parts];
    if (!merged.length) continue;
    return preferPartCandidate(merged, userParts);
  }
  return "";
}

/** User admits a typo / missing suffix on the part they asked about earlier. */
export function isTypoClarificationFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 200) return false;
  return (
    /\b(miss(ed|ing)?\s+(a\s+)?character|missed\s+(a\s+)?letter|wrong\s+(letter|suffix|character)|typo|spelling|spell(ed)?\s+wrong|additional\s+character|extra\s+character|forgot\s+(a\s+)?character|transpos|mistyped)\b/i.test(
      q
    ) ||
    /\b(may have|might have|probably)\s+missed\b/i.test(q) ||
    /\bcharacter\s+at\s+the\s+end\b/i.test(q) ||
    /\bdid\s+i\s+mean\b/i.test(q)
  );
}

/**
 * Rochester catalogue MPN for follow-ups after a suffix / typo correction.
 * Prefer the assistant's listed line over the user's mistyped OPN (e.g. …MMNTXG not …MMNTX).
 */
export function resolveAuthoritativeListedMpnFromThread(messages = [], userQuery = "") {
  const corrected = resolveLikelyCorrectedPartFromThread(messages, userQuery);
  if (corrected) return corrected;

  const scoped = pickMessageScopeForSearch(
    messages,
    userQuery || extractLastUserQuery(messages)
  );
  const userParts = collectUserIntroducedParts(scoped);
  if (userParts.length === 1) return userParts[0];
  if (userParts.length > 1) {
    const lastUserPart = [...scoped].reverse().find((m) => m?.role === "user");
    const [fromLast] = extractPartCandidates(String(lastUserPart?.content || ""), { max: 1 });
    if (fromLast) return fromLast;
  }

  const history = scoped
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .slice(0, -1);

  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== "assistant") continue;
    const body = stripUrlsForPartExtraction(
      stripRelatedQuestionsSection(String(history[i].content || ""))
    );

    const closest = body.match(/closest catalogue match is \*\*([^*]+)\*\*/i);
    if (closest?.[1]?.trim()) return closest[1].trim();

    const exactListing = body.match(/exact listing is \*\*([^*]+)\*\*/i);
    if (exactListing?.[1]?.trim()) return exactListing[1].trim();

    const fullMpn = body.match(/full manufacturer part number[^*]*\*\*([^*]+)\*\*/i);
    if (fullMpn?.[1]?.trim()) return fullMpn[1].trim();

    const forPart = body.match(/\bfor \*\*([^*]+)\*\*/i);
    if (forPart?.[1]?.trim()) {
      const [p] = extractPartCandidates(forPart[1], { max: 1 });
      if (p) return p;
    }

    const family = familySubjectOfAnswer(body);
    if (family) return family;

    const parts = extractPartCandidates(body, { max: 8 });
    if (parts.length) {
      return preferPartCandidate(parts, userParts);
    }
    break;
  }

  return preferPartCandidate(
    userParts.length ? userParts : [],
    userParts
  ) || resolvePartFromLastAssistant(messages, userQuery);
}

/**
 * When the assistant already suggested a suffix variant (e.g. …MMNTXG for …MMNTX),
 * use that catalogue MPN on the typo follow-up instead of re-searching the wrong OPN.
 */
export function resolveLikelyCorrectedPartFromThread(messages = [], userQuery = "") {
  const scoped = pickMessageScopeForSearch(
    messages,
    userQuery || extractLastUserQuery(messages)
  );
  const history = scoped.filter((m) => m && (m.role === "user" || m.role === "assistant")).slice(0, -1);
  if (!history.length) return "";

  let wrongPart = "";
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== "user") continue;
    const [part] = extractPartCandidates(history[i].content || "", { max: 1 });
    if (part) {
      wrongPart = part;
      break;
    }
  }
  if (!wrongPart) return "";

  const wrongKey = normalizePartKey(wrongPart);
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== "assistant") continue;
    const body = stripRelatedQuestionsSection(history[i].content || "");
    // The assistant answered the part the user typed and proposed no correction: other
    // grades it compared against ("the C/I grade LTC2050CS6 …") are not a typo fix.
    if (
      normalizePartKey(body).includes(wrongKey) &&
      !/closest (?:catalogue )?match|nearest Rochester|not listed exactly|do not list \*\*|no exact (?:hit|match)|did you mean|suffix match|not match a Rochester line|could not find \*\*|does not show \*\*/i.test(body)
    ) {
      break;
    }
    const candidates = extractPartCandidates(body, { max: 10 });
    let best = "";
    for (const candidate of candidates) {
      const key = normalizePartKey(candidate);
      if (!key || key === wrongKey) continue;
      if (key.startsWith(wrongKey) || wrongKey.startsWith(key)) {
        if (!best || key.length > normalizePartKey(best).length) best = candidate;
        continue;
      }
      if (partPrefixKey(candidate) === partPrefixKey(wrongPart) && Math.abs(key.length - wrongKey.length) <= 3) {
        if (!best || key.length > normalizePartKey(best).length) best = candidate;
      }
    }
    if (best) return best;
    break;
  }
  return "";
}

/** Short or pronoun-led question that only makes sense with the previous turn. */
export function isCompanyFollowUp(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 220) return false;
  const namedNow = extractPartCandidates(q, { max: 1 });
  if (namedNow.length && !isAttributeFacetQuestion(q) && !isFacetAttributeFollowUp(q)) return false;
  const words = q.split(/\s+/).length;
  if (isTypoClarificationFollowUp(q)) return true;
  if (isPriorAnswerRecallFollowUp(q)) return true;
  if (isComparisonOrPluralReferenceQuery(q)) return true;
  if (isDenialReassuranceFollowUp(q)) return true;
  if (isOrdinalProductReferenceQuery(q)) return true;
  if (
    /\b(who|what)\s+is\b/i.test(q) &&
    /\b(manufacturer|category|package|rohs|description|voltage)\b/i.test(q)
  ) {
    return true;
  }
  if (/\b(the\s+)?(\d{1,2}|first|second|third|fourth|fifth)\s+(product|part|item)\b/i.test(q)) {
    return true;
  }
  if (/\b(product|part|item)\s+(\d{1,2}|one|two|three|four|five)\b/i.test(q)) {
    return true;
  }
  if (/\b(manufacturer|category|package|rohs)\b/i.test(q) && /\b(product|part|item)\b/i.test(q)) {
    return true;
  }
  if (/\b(cheapest|lowest price|most expensive|highest price|priciest)\b/i.test(q)) return true;
  if (COMPANY_FOLLOW_UP_PRONOUN.test(q)) return true;
  if (COMPANY_DETAIL_FOLLOW_UP.test(q) && words <= 14 && !COMPANY_DETAIL_NEW_TOPIC.test(q)) return true;
  if (COMPANY_PROCUREMENT_FOLLOW_UP.test(q) && words <= 20) return true;
  if (/\b(can|could)\s+i\s+get\b/i.test(q) && /\d[\d,]*/.test(q)) return true;
  if (COMPANY_AVAILABILITY_FILTER_FOLLOW_UP.test(q) && words <= 16) return true;
  if (COMPANY_SPEC_FOLLOW_UP.test(q) && words <= 20) return true;
  return words <= 12 && COMPANY_FOLLOW_UP_LEAD.test(q) && COMPANY_SPEC_FOLLOW_UP.test(q);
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
  if (isAttributeFacetQuestion(q)) return true;
  if (COMPANY_PROCUREMENT_FOLLOW_UP.test(q) || COMPANY_AVAILABILITY_FILTER_FOLLOW_UP.test(q)) {
    return !/\b(compare|versus|vs\.?)\b/i.test(q);
  }
  if (
    /\b(datasheet|data sheet|pdf)\b/i.test(q) &&
    /\b(show|get|send|give|link|download|open|view)\b/i.test(q)
  ) {
    return false;
  }
  if (isComparisonOrPluralReferenceQuery(q)) return false;
  if (
    /\b(and\s+)?(its|their)\s+(category|package|stock|price|pricing|manufacturer|description)\b/i.test(
      q
    )
  ) {
    return true;
  }
  if (/\bwhat(?:'s| is)\s+(?:the\s+)?(its|their)\s+(category|package|stock|price)\b/i.test(q)) {
    return true;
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

  const raw = String(userQuery || "");
  const focus = raw.includes(",")
    ? raw.slice(raw.lastIndexOf(",") + 1).trim()
    : raw.includes("?")
      ? raw.slice(0, raw.lastIndexOf("?") + 1)
      : raw;
  const text = focus.toLowerCase();
  const intents = SEARCH_INTENT_TERMS.filter((term) => text.includes(term)).slice(0, 3);
  if (!intents.length && /manufacturer/.test(text)) intents.push("manufacturer");
  if (!intents.length && /package/.test(text) && !/packaging/.test(text)) intents.push("package");
  if (!intents.length && /category/.test(text)) intents.push("category");
  if (
    intents.length < 3 &&
    (COMPANY_PROCUREMENT_FOLLOW_UP.test(text) || /\b(can|could)\s+i\s+get\b/i.test(text))
  ) {
    for (const term of ["stock", "availability", "quantity", "quote"]) {
      if (!intents.includes(term) && intents.length < 3) intents.push(term);
    }
  }
  return [partToken, ...intents].join(" ").trim();
}

/** Active-topic MPN for commerce follow-ups (respects topic-switch boundaries). */
export function resolveActiveTopicPart(messages = [], userQuery = "") {
  const named = extractRequestedCatalogPart(userQuery);
  if (named) return named;
  // "Back to the CoolMOS: is it in stock?" returns to an earlier topic: the same scope the search
  // uses, not always the latest one (it priced the part discussed just before).
  const scoped = pickMessageScopeForSearch(messages, userQuery);
  const topicPart = resolveCompanyTopicFromMessages([
    ...scoped,
    { role: "user", content: userQuery },
  ]);
  if (topicPart) return topicPart;
  return resolveActivePartForFollowUp(messages, userQuery) || "";
}

/** Most recent part / program named in the scoped conversation before this turn. */
/** Family designation with x/X placeholders (8XC196KB, STM32L152xC, 74HCxx). */
export function isFamilyDesignationToken(token = "") {
  const t = String(token || "").trim();
  if (/^\d{1,2}X[A-Z]{1,2}\d{2,}[A-Z0-9]*$/.test(t)) return true;
  return t.length >= 5 && /[A-Z]/.test(t) && /\d/.test(t) && /x/.test(t) && /^[A-Za-z0-9-]+$/.test(t);
}

/**
 * An answer that OPENS on a family ("**8XC196KB** is a family designation…",
 * "The STM32L152xC devices…") is about that family — not about the longest
 * orderable variant it lists further down. Returns that family or "".
 */
export function familySubjectOfAnswer(body = "") {
  const text = String(body || "");
  const opening = text.slice(0, 240);
  return (
    extractPartCandidates(text, { max: 8 }).find(
      (c) => isFamilyDesignationToken(c) && opening.includes(c)
    ) || ""
  );
}

export function resolveCompanyTopicFromMessages(messages = []) {
  const scoped = sliceMessagesForActiveTopic(messages);
  const history = scoped
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .slice(0, -1)
    .slice(-40);

  // Prefer the latest user-named part so an assistant that lists related OPNs
  // cannot steal the subject of the next follow-up.
  // A part named only as a component / comparison ("can I use a 1N5400?", "how is the
  // UC3845 different?") does not take the topic over from the part named before it.
  // Earlier parts come from the whole thread: the topic slice may start at the very turn
  // that only mentions a component. A family shorthand of an earlier ordering code
  // ("the TL431" after TL431AIDBZR,215) keeps the full code.
  const fullList = Array.isArray(messages) ? messages : [];
  const userTurns = history.filter((m) => m.role === "user");
  const allUserParts = fullList
    .slice(0, -1)
    .filter((m) => m?.role === "user")
    .map((m) => extractPartCandidates(m.content || "", { max: 1 })[0])
    .filter(Boolean);
  for (let i = userTurns.length - 1; i >= 0; i--) {
    const at = fullList.indexOf(userTurns[i]);
    const hasPriorPart = fullList
      .slice(0, at < 0 ? 0 : at)
      .some((m) => m?.role === "user" && extractPartCandidates(m.content || "", { max: 1 }).length);
    const [part] = extractSubjectPartCandidates(userTurns[i].content || "", { max: 3, hasPriorPart });
    if (!part) continue;
    const key = normalizePartKey(part);
    const fuller = key.length >= 3 ? [...allUserParts].reverse().find((p) => normalizePartKey(p).length > key.length && normalizePartKey(p).startsWith(key)) : "";
    return fuller || part;
  }

  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== "assistant") continue;
    const body = stripRelatedQuestionsSection(history[i].content || "");
    const family = familySubjectOfAnswer(body);
    if (family) return family;
    const [part] = extractPartCandidates(body.slice(0, 600), { max: 1 });
    if (part) return part;
  }
  return "";
}

/** The last question that stood on its own — the subject a fragment refers back to. */
function lastStandaloneUserQuestion(messages = []) {
  const priorUsers = sliceMessagesForActiveTopic(messages)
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
 * Non-ROCHESTER clients: pin the follow-up to the product or question it refers back
 * to. Concatenating every earlier question instead mixed unrelated subjects
 * into one site search, which is how follow-ups ended up on the wrong topic.
 */
function resolveCompanySearchQuery(messages, userQuery) {
  const list = Array.isArray(messages) ? messages : [];
  if (isExplicitTopicSwitchRequest(userQuery)) {
    return {
      userQuery,
      searchQuery: userQuery,
      topicHint: "",
      isFollowUp: false,
      isNarrowFollowUp: false,
    };
  }
  if (isStandaloneTopicAnchor(userQuery, list)) {
    const [part] = extractPartCandidates(userQuery, { max: 1 });
    return {
      userQuery,
      searchQuery: userQuery,
      topicHint: part || "",
      isFollowUp: false,
      isNarrowFollowUp: false,
    };
  }

  const partsInQuestion = extractPartCandidates(userQuery, { max: 2 });

  if (isComparisonOrPluralReferenceQuery(userQuery)) {
    const comparison = resolveComparisonPairFromThread(messages, userQuery);
    if (comparison.pair.length === 2) {
      const [a, b] = comparison.pair;
      return {
        userQuery,
        searchQuery: `${a} ${b} compare specifications package stock`,
        topicHint: a,
        isFollowUp: true,
        isNarrowFollowUp: false,
      };
    }
    if (isCompareClosestMatchesQuery(userQuery)) {
      const recommended = collectRecommendedMpnsFromThread(messages, 4);
      const anchor =
        recommended[0] ||
        resolveActivePartForFollowUp(messages, userQuery) ||
        resolveCompanyTopicFromMessages(messages);
      const mergedReq = buildMergedParametricUserQuery(messages, userQuery);
      return {
        userQuery,
        searchQuery: mergedReq || `${anchor} ${userQuery}`.replace(/\s+/g, " ").trim(),
        topicHint: anchor || "",
        isFollowUp: true,
        isNarrowFollowUp: false,
      };
    }
  }

  if (partsInQuestion.length) {
    const part = partsInQuestion[0];
    const discussed = partDiscussedEarlierInThread(messages, part);
    const facet = isAttributeFacetQuestion(userQuery) || isFacetAttributeFollowUp(userQuery);
    return {
      userQuery,
      searchQuery: buildPartSearchQuery(userQuery, part),
      topicHint: part,
      isFollowUp: discussed || facet,
      isNarrowFollowUp: facet || (discussed && isNarrowCompanyFollowUp(userQuery)),
    };
  }

  if (!isCompanyFollowUp(userQuery)) {
    if (isNewTopicUserQuery(userQuery)) {
      return { userQuery, searchQuery: userQuery, topicHint: "", isFollowUp: false, isNarrowFollowUp: false };
    }
    return { userQuery, searchQuery: userQuery, topicHint: "", isFollowUp: false, isNarrowFollowUp: false };
  }

  const topicScope = pickMessageScopeForSearch(messages, userQuery);
  let topicHint =
    resolveActivePartForFollowUp(messages, userQuery) ||
    resolveCompanyTopicFromMessages(topicScope);
  const authoritative = resolveAuthoritativeListedMpnFromThread(messages, userQuery);
  if (authoritative) {
    topicHint = authoritative;
  } else if (isTypoClarificationFollowUp(userQuery) || isPriorAnswerRecallFollowUp(userQuery)) {
    const corrected =
      resolveLikelyCorrectedPartFromThread(messages, userQuery) ||
      resolvePartFromLastAssistant(messages, userQuery);
    if (corrected) topicHint = corrected;
  }
  const anchor = topicHint || lastStandaloneUserQuestion(topicScope);
  if (!anchor) {
    return { userQuery, searchQuery: userQuery, topicHint: "", isFollowUp: false, isNarrowFollowUp: false };
  }

  const searchQuery = topicHint
    ? buildPartSearchQuery(userQuery, topicHint)
    : `${anchor} ${userQuery}`.replace(/\s+/g, " ").trim().slice(0, 300);
  const hasPriorAnswer = list.some(
    (m) => m && m.role === "assistant" && String(m.content || "").trim().length >= 20
  );
  const denialReassurance = hasPriorAnswer && isDenialReassuranceFollowUp(userQuery);
  const typoClarification = isTypoClarificationFollowUp(userQuery);
  const recallFollowUp = isPriorAnswerRecallFollowUp(userQuery);
  const facetFollowUp = isFacetAttributeFollowUp(userQuery);
  return {
    userQuery,
    searchQuery,
    topicHint,
    isFollowUp: true,
    isNarrowFollowUp:
      !typoClarification &&
      !recallFollowUp &&
      (denialReassurance ||
        facetFollowUp ||
        (hasPriorAnswer && isNarrowCompanyFollowUp(userQuery))),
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
  if (options.advancedEnergy !== true) {
    return resolveCompanySearchQuery(messages, userQuery);
  }

  const topicScope = pickMessageScopeForSearch(messages, userQuery, { advancedEnergy: true });
  const hintsInQuestion = extractProductHintsFromQuery(userQuery);
  const followUp =
    !isNewTopicUserQuery(userQuery) && isLikelyProductFollowUp(userQuery);
  const topicHint =
    hintsInQuestion[0] || (followUp ? resolveTopicHintFromMessages(topicScope) : "");

  let searchQuery = userQuery;
  if (topicHint && !hintsInQuestion.includes(topicHint)) {
    const label = formatTopicLabel(topicHint);
    searchQuery =
      `${label} ${userQuery} Rochester Electronics official datasheet specifications`.trim();
  } else if (followUp && topicHint) {
    searchQuery = `${formatTopicLabel(topicHint)} ${userQuery}`.replace(/\s+/g, " ").trim();
  }

  const narrowMode = shouldUseNarrowAnswerMode(topicScope, userQuery);

  return {
    userQuery,
    searchQuery,
    topicHint,
    isFollowUp: Boolean((followUp && topicHint) || narrowMode),
    isNarrowFollowUp: narrowMode,
  };
}
