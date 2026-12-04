/**
 * Lightweight conversational intent for Rochester chat — no RAG/crawler/Perplexity
 * for greetings, acknowledgements, small talk, and explicit topic switches.
 */

import { extractPartCandidates } from "../../../server/partNumbers.js";
import {
  buildUnderspecifiedComparisonReply,
  collectRecommendedMpnsFromThread,
  collectUserIntroducedParts,
  isComparisonOrPluralReferenceQuery,
  isComparisonSummaryRequest,
  parseRequestedUnitCount,
  resolveComparisonPairFromThread,
} from "../../../server/conversationEntities.js";
import { normalizePartKey } from "../../../server/partNumbers.js";

function stripRelatedQuestionsSection(content = "") {
  return String(content).replace(/\n##\s*Related questions[\s\S]*$/i, "").trim();
}

export const ROCHESTER_CONVERSATIONAL_INTENT = {
  GREETING: "greeting",
  ACKNOWLEDGEMENT: "acknowledgement",
  SMALL_TALK: "small_talk",
  TOPIC_SWITCH: "topic_switch",
  NEW_PART_REQUEST: "new_part_request",
  COMPARISON_CLARIFY: "comparison_clarify",
  QUANTITY_CLARIFY: "quantity_clarify",
  CONFIRM_PART_MATCH: "confirm_part_match",
  REPLACEMENT_NEEDS_ORIGINAL: "replacement_needs_original",
  NONE: "none",
};

/**
 * "Our current microcontroller is obsolete. Find a drop-in replacement." → "We cannot
 * change the PCB." → "We also cannot change the firmware.": no part was ever named, so
 * any search returns an unrelated device (the parametric fallback recommended
 * STM32L151VCT6TR as the "best match"). Without the original MPN nothing can be called a
 * replacement — collect the constraints and ask for the original device instead.
 */
const REPLACEMENT_REQUEST_RE =
  /\b(?:drop[-\s]?in|pin[-\s]?(?:to[-\s]?pin\s+)?compatible|replacements?|replace|substitutes?|alternatives?|equivalents?|cross[-\s]?reference|second[-\s]source)\b/i;
const REPLACEMENT_CONTEXT_RE =
  /\b(?:obsolete|discontinued|end[-\s]of[-\s]life|eol|no\s+longer\s+(?:available|made|produced)|current\s+(?:device|part|chip|component|microcontroller|mcu|processor|ic)|existing\s+(?:board|design|device|part)|our\s+(?:current|existing)|this\s+part|find|need|looking\s+for|recommend|suggest|show)\b/i;
// Questions about Rochester's own services ("Can Rochester replicate …", "Would the
// replacement work …") are answered by the policy path, not by this clarifier.
const SERVICE_QUESTION_RE = /\b(?:rochester|replicat\w*|licensed\s+manufactur\w*|tls\s*360|would\s+the\s+replacement|feasib\w*)\b/i;

function partsInThread(messages = []) {
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    if (extractPartCandidates(String(m.content || ""), { max: 1 }).length) return true;
  }
  return false;
}

export function isReplacementWithoutOriginalPart(userQuery = "", messages = []) {
  const q = String(userQuery || "").trim();
  if (!q || extractPartCandidates(q, { max: 1 }).length) return false;
  const userTurns = (Array.isArray(messages) ? messages : []).filter((m) => m?.role === "user").map((m) => String(m.content || ""));
  if (!userTurns.length || userTurns[userTurns.length - 1].trim() !== q) userTurns.push(q);
  const replacementTurn = userTurns.find((t) => REPLACEMENT_REQUEST_RE.test(t) && REPLACEMENT_CONTEXT_RE.test(t) && !SERVICE_QUESTION_RE.test(t));
  if (!replacementTurn) return false;
  if (SERVICE_QUESTION_RE.test(q)) return false;
  return !partsInThread(messages);
}

function buildReplacementNeedsOriginalReply(userQuery = "", messages = []) {
  const text = [...(Array.isArray(messages) ? messages : []).filter((m) => m?.role === "user").map((m) => String(m.content || "")), String(userQuery || "")].join("\n");
  const device = (text.match(/\b(microcontroller|mcu|processor|microprocessor|fpga|memory|sram|flash|regulator|op[-\s]?amp|transceiver|asic|dsp|sensor|adc|dac)\b/i) || [])[1] || "device";
  const constraints = [];
  if (/\b(?:pcb|board|footprint|layout)\b/i.test(text)) constraints.push("**PCB cannot change** → the replacement must have the same package, footprint and pinout (pin-for-pin).");
  if (/\b(?:firmware|software|code|binary)\b/i.test(text)) constraints.push("**Firmware cannot change** → it must have the same core/architecture, instruction set, memory map, peripherals and boot behaviour.");
  if (/[-−–]\s?40\s?°?\s?c|industrial|automotive|military|extended\s+temp/i.test(text)) constraints.push("**Temperature grade** must match the original.");
  const constraintBlock = constraints.length ? `\n\nYour constraints so far:\n${constraints.map((c) => `- ${c}`).join("\n")}` : "";
  return (
    `I can't name a drop-in replacement yet — you haven't told me which ${device} you are using, and without the original part number any suggestion would be a guess, not a verified replacement.${constraintBlock}\n\n` +
    `${constraints.length >= 2 ? "With both the board and the firmware fixed, the" : "For a true drop-in, the"} safest option is usually the **same part number** from an authorized source: Rochester carries authorized end-of-life stock and, for many discontinued devices, licensed-manufactured versions built to the original datasheet. I'll check that first.\n\n` +
    `To check it, please send:\n` +
    `- the **exact original manufacturer part number** (with all suffixes — package, temperature and packing codes)\n` +
    `- the **manufacturer**, and the datasheet if you have it\n` +
    `- your **annual quantity** and how long you need supply\n\n` +
    `Only after that can a different part be compared — and it would still need pinout, electrical and firmware compatibility confirmed against both datasheets before anyone calls it drop-in.`
  );
}

const TOPIC_SWITCH_RE =
  /\b(?:let'?s|lets)\s+(?:talk\s+about|discuss|switch|change|move\s+on\s+to)\s+(?:something\s+)?(?:else|different|another|a\s+different)\b/i;

const TOPIC_SWITCH_RE2 =
  /\b(?:change|switch)\s+(?:the\s+)?topic\b/i;

const TOPIC_SWITCH_RE3 =
  /\b(?:discuss|talk\s+about)\s+(?:something|a\s+topic)\s+different\b/i;

const TOPIC_SWITCH_RE4 =
  /\b(?:let'?s|lets)\s+talk\s+(?:on|about)\s+(?:a\s+)?different\s+topic\b/i;

/** "i want to discuss different topic" / "no i want to discuss another" */
const TOPIC_SWITCH_RE5 =
  /\b(?:i\s+)?(?:want\s+to|wanna)\s+(?:discuss|talk\s+about)\s+(?:a\s+|the\s+|something\s+)?(?:different|another|else)(?:\s+topic)?\b/i;

const TOPIC_SWITCH_RE6 =
  /\b(?:discuss|talk\s+about)\s+(?:a\s+|the\s+)?(?:different|another)\s+topic\b/i;

const TOPIC_SWITCH_RE7 =
  /\bno[,.]?\s+(?:i\s+)?(?:want\s+to\s+)?(?:discuss|talk)\s+another\b/i;

const TOPIC_SWITCH_RE8 =
  /\b(?:(?:i\s+)?(?:want\s+to|wanna)|let'?s|lets)?\s*(?:discuss|talk\s+about|switch\s+to|move\s+(?:on\s+)?to)\s+(?:the\s+|a\s+)?next\s+topic\b/i;

const GREETING_ONLY_RE =
  /^(?:hey|hi|hello|howdy|namaste|hola|good\s+(?:morning|afternoon|evening))[\s!.?,]*$/i;

const LIGHT_GREETING_RE =
  /^(?:hey|hi|hello)\b[\s!.?,]*(?:there|again|you|bro|bhai)?[\s!.?,]*$/i;

const THANKS_RE =
  /^(?:thanks|thank\s+you|thx|ty)[\s!.?,]*(?:a\s+lot|so\s+much|very\s+much)?[\s!.?,]*$/i;

const PURE_ACK_RE =
  /^(?:ok(?:ay)?|k|sure|got\s+it|understood|alright|yep|yeah|yes|cool|fine)[\s!.?,]*$/i;

// A vague affirmative after an assistant's closing question should never be
// reinterpreted as a request for the previously discussed MPN.
const GENERIC_QUESTION_FOLLOW_UP_RE =
  /^(?:ok(?:ay)?|sure|yes|yeah|yep|go\s+ahead|please)(?:\s*,?\s*(?:tell\s+me|explain|go\s+on))?[\s!.?,]*$/i;

const SMALL_TALK_RE =
  /^(?:how\s+are\s+you(?:\s+doing)?|what\s+can\s+you\s+(?:help|do)|how\s+can\s+you\s+help)[\s!.?,]*$/i;

const AWAITING_NEW_TOPIC_ASSISTANT_RE =
  /\b(what would you like to discuss|what topic would you like|what would you like to explore|discuss next|talk about next|like to discuss\?|explore next|switch topic|change topic|different device|another component|moving to a different|focus on|look at now|what should we look|what do you want to talk)\b/i;

const RETRIEVAL_LEAD_RE =
  /\b(find|show|list|recommend|suggest|stock|price|pricing|cost|availability|datasheet|regulator|mpn|part\s+number|return\s+policy|warranty|obsolete|broker|spec|voltage|compare|explain|tell\s+me\s+about|what\s+is|how\s+does)\b/i;

/** User wants a different catalogue part — no MPN in message yet. */
const ALTERNATIVE_CUE_RE =
  /\b(alternativ\w*|replac\w*|substitut\w*|equivalent\w*|similar|cross[\s-]?ref\w*|second[\s-]source|drop[\s-]?in|compatible|manufacturer|vendor|brand|cheaper|options?|more\s+(?:parts|options)|in\s+stock)\b/i;

export function isNewPartRequest(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 240) return false;
  if (extractPartCandidates(q, { max: 1 }).length) return false;
  const differentPart =
    /\b(?:different|another|other|new)\s+(?:part|component|product|mpn|opn|device|chip)s?\b/i.test(q) ||
    /\b(?:check|search|look)\s+(?:for\s+)?(?:a\s+)?(?:different|another|new|other)\b/i.test(q) ||
    /\bforget\s+(?:this|that)\s+part\b/i.test(q) ||
    /\b(?:i\s+have\s+a\s+)?new\s+part\s+number\b/i.test(q) ||
    /\b(?:move|switch)\s+to\s+(?:a\s+)?(?:different|another)\s+(?:part|product)\b/i.test(q);
  if (!differentPart) return false;
  if (RETRIEVAL_LEAD_RE.test(q) && /\b(price|stock|datasheet)\b/i.test(q) && /\bfor\b/i.test(q)) {
    return false;
  }
  return true;
}

export function isExplicitTopicSwitchRequest(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 220) return false;
  if (extractPartCandidates(q, { max: 1 }).length) return false;
  return (
    TOPIC_SWITCH_RE.test(q) ||
    TOPIC_SWITCH_RE2.test(q) ||
    TOPIC_SWITCH_RE3.test(q) ||
    TOPIC_SWITCH_RE4.test(q) ||
    TOPIC_SWITCH_RE5.test(q) ||
    TOPIC_SWITCH_RE6.test(q) ||
    TOPIC_SWITCH_RE7.test(q) ||
    TOPIC_SWITCH_RE8.test(q)
  );
}

function assistantAskedFollowUpQuestion(messages = []) {
  const body = lastAssistantBodyBeforeCurrentUser(messages);
  if (!body || !/\?\s*$/.test(body)) return false;
  return /\b(?:would you|do you|should i|can i|which|what|could you|are you able)\b/i.test(body);
}

export function isPureConversationalAcknowledgement(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 48) return false;
  if (extractPartCandidates(q, { max: 1 }).length) return false;
  if (RETRIEVAL_LEAD_RE.test(q)) return false;
  return PURE_ACK_RE.test(q) || THANKS_RE.test(q);
}

export function isConversationalGreeting(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 64) return false;
  if (extractPartCandidates(q, { max: 1 }).length) return false;
  if (RETRIEVAL_LEAD_RE.test(q)) return false;
  return (
    GREETING_ONLY_RE.test(q) ||
    (LIGHT_GREETING_RE.test(q) && q.length <= 48)
  );
}

export function isConversationalSmallTalk(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 120) return false;
  if (extractPartCandidates(q, { max: 1 }).length) return false;
  if (RETRIEVAL_LEAD_RE.test(q)) return false;
  return SMALL_TALK_RE.test(q);
}

/** Last assistant turn before the current user message (full thread). */
export function lastAssistantBodyBeforeCurrentUser(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  let seenCurrentUser = false;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m) continue;
    if (m.role === "user" && !seenCurrentUser) {
      seenCurrentUser = true;
      continue;
    }
    if (m.role === "assistant" && seenCurrentUser) {
      return stripRelatedQuestionsSection(String(m.content || ""));
    }
  }
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role === "assistant") {
      return stripRelatedQuestionsSection(String(list[i].content || ""));
    }
  }
  return "";
}

export function assistantPromptedForNewTopic(messages = []) {
  const body = lastAssistantBodyBeforeCurrentUser(messages);
  if (!body) return false;
  return AWAITING_NEW_TOPIC_ASSISTANT_RE.test(body);
}

export function assistantAskedPartMatchConfirmation(messages = []) {
  const body = lastAssistantBodyBeforeCurrentUser(messages);
  if (!body) return false;
  return (
    /\blook like the part you meant\b/i.test(body) ||
    /\bbest suffix match we list\b/i.test(body) ||
    /\bclosest (?:catalogue )?match\b/i.test(body)
  );
}

export function extractAssistantSuggestedMatchMpn(messages = []) {
  const body = lastAssistantBodyBeforeCurrentUser(messages);
  if (!body) return "";
  const m =
    body.match(/Does \*\*([^*]+)\*\* look like the part you meant/i) ||
    body.match(/best suffix match we list is \*\*([^*]+)\*\*/i) ||
    body.match(/closest (?:catalogue )?match[^.!?\n]*\*\*([^*]+)\*\*/i) ||
    body.match(/closest listed part is \*\*([^*]+)\*\*/i);
  if (!m?.[1]) return "";
  return extractPartCandidates(m[1], { max: 1 })[0] || String(m[1]).trim();
}

function lastTopicResetIndex(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  let reset = -1;
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.role !== "user") continue;
    if (isExplicitTopicSwitchRequest(String(list[i].content || ""))) reset = i;
  }
  return reset;
}

function userNamedPartAfterTopicReset(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const reset = lastTopicResetIndex(list);
  if (reset < 0) return collectUserIntroducedParts(list).length > 0;
  const lastUser = [...list].map((m, i) => (m?.role === "user" ? i : -1)).filter((i) => i >= 0).pop();
  for (let i = reset + 1; i < list.length; i++) {
    if (list[i]?.role !== "user") continue;
    if (i === lastUser) continue;
    if (extractPartCandidates(String(list[i].content || ""), { max: 1 }).length) return true;
  }
  return false;
}

/** Part the user is pricing/stocking when the current turn has no explicit MPN. */
function resolveThreadPartForCommerceTurn(messages = [], userQuery = "") {
  const q = String(userQuery || "").trim();
  const [inQ] = extractPartCandidates(q, { max: 1 });
  if (inQ) return inQ;

  const userParts = collectUserIntroducedParts(messages);
  if (userParts.length === 1) return userParts[userParts.length - 1];
  if (userParts.length > 1) {
    return userParts.sort((a, b) => String(b).length - String(a).length)[0];
  }

  const recommended = collectRecommendedMpnsFromThread(messages, 3);
  if (recommended.length) return recommended[recommended.length - 1];

  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role !== "assistant") continue;
    const body = stripRelatedQuestionsSection(String(list[i].content || ""));
    const bold = [...body.matchAll(/\*\*([^*]{4,40})\*\*/g)]
      .map((m) => m[1].trim())
      .filter((t) => extractPartCandidates(t, { max: 1 }).length);
    if (bold.length) {
      return bold.sort((a, b) => normalizePartKey(b).length - normalizePartKey(a).length)[0];
    }
    const parts = extractPartCandidates(body, { max: 6 });
    if (parts.length) {
      return parts.sort((a, b) => normalizePartKey(b).length - normalizePartKey(a).length)[0];
    }
  }
  return "";
}

function isOrphanCommerceQuantityTurn(userQuery = "", messages = []) {
  const q = String(userQuery || "").trim();
  if (!q || extractPartCandidates(q, { max: 1 }).length) return false;
  const qty = parseRequestedUnitCount(q);
  const stockAsk =
    /\b(stock|availability|price|pricing|units?|pieces?|pcs|quantity|qty)\b/i.test(q);
  if (!qty && !stockAsk) return false;

  if (lastTopicResetIndex(messages) >= 0 || assistantPromptedForNewTopic(messages)) {
    return !userNamedPartAfterTopicReset(messages);
  }

  const threadPart = resolveThreadPartForCommerceTurn(messages, q);
  if (threadPart && normalizePartKey(threadPart).length >= 4) return false;
  const list = Array.isArray(messages) ? messages : [];
  const lastUser = [...list]
    .map((m, i) => (m?.role === "user" ? i : -1))
    .filter((i) => i >= 0)
    .pop();
  const prior = list.filter((_, i) => i !== lastUser);
  return collectUserIntroducedParts(prior).length === 0;
}

export function buildOrphanQuantityClarifyReply(userQuery = "") {
  const qty = parseRequestedUnitCount(userQuery);
  if (qty) {
    return `I can check stock and pricing for **${qty.toLocaleString("en-US")} units** — which orderable part number should I use?`;
  }
  return "Which orderable part number should I check stock and pricing for?";
}

function pickVariant(lines = [], { avoidSimilarTo = "" } = {}) {
  const list = lines.filter(Boolean);
  if (!list.length) return "";
  if (list.length === 1) return list[0];

  const avoid = String(avoidSimilarTo || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 120);

  let pool = list;
  if (avoid.length >= 20) {
    const filtered = list.filter((line) => {
      const norm = String(line).replace(/\s+/g, " ").trim().toLowerCase();
      return norm !== avoid && !avoid.includes(norm.slice(0, 48));
    });
    if (filtered.length) pool = filtered;
  }

  return pool[Math.floor(Math.random() * pool.length)];
}

/** Rotating lines for casual turns (deterministic path — no LLM). */
export const ROCHESTER_CONVERSATIONAL_REPLIES = {
  topicSwitch: [
    "Absolutely! What topic would you like to discuss?",
    "Sure — happy to switch gears. What would you like to talk about next?",
    "No problem. What should we focus on instead?",
    "Got it — let's move on to next topic. What would you like to explore?",
    "Of course. Tell me what you'd like to cover next.",
    "Sounds good. What's the new topic you have in mind?",
  ],
  newPart: [
    "Sure — share the new orderable part number (MPN/OPN) and I'll look it up fresh.",
    "No problem. What part number should I check next?",
    "Got it. Send the new MPN and whether you need specs, stock, pricing, or the datasheet.",
    "Happy to switch parts — which catalogue part number should we use?",
    "Understood. Paste the new part number when you're ready and I'll start from a clean lookup.",
  ],
  greeting: [
    "Hello! How can I help you today?",
    "Hi there! I can help with Rochester parts, specs, live stock and pricing, or company and sourcing questions.",
    "Hey — share a part number or describe what you're looking for and we'll take it from there.",
    "Hello! Whether it's a datasheet, availability, or a policy question — what do you need?",
    "Hi! Tell me the MPN or the kind of component you're selecting and I'll help.",
    "Hey there. What can I help you with on Rochester parts or rocelec.com today?",
  ],
  smallTalk: [
    "I'm here to help with Rochester Electronics parts, technical specs, catalogue availability, and authorized-sourcing questions. What would you like to work on?",
    "I can help you find parts, read datasheet details, check stock and pricing on rocelec.com, or answer Rochester policy questions. What do you need?",
    "Think of me as your Rochester research assistant — parts, specs, stock, or sourcing policies. Where should we start?",
    "I can search the catalogue, explain specs from datasheets, or clarify Rochester programs. What are you trying to solve?",
    "Happy to help with component discovery, technical questions, or live availability on rocelec.com. What's on your mind?",
  ],
  thanks: [
    "You're welcome! Let me know if you need anything else.",
    "Happy to help! Ask anytime if you need more on parts, specs, or sourcing.",
    "Glad that helped. Just ask if something else comes up.",
    "Anytime — I'm here when you need another part or policy question answered.",
    "You're welcome. What would you like to tackle next?",
  ],
  ackAwaitingTopic: [
    "Sure! What would you like to discuss next?",
    "Great! What would you like to explore?",
    "Perfect — what's the next topic?",
    "Sounds good. What should we look at now?",
    "Alright. What would you like to focus on?",
    "Got it. What do you want to talk about next?",
  ],
  ackGeneral: [
    "Got it! What would you like to know next?",
    "Great! What would you like to explore?",
    "Understood. What should we dig into next?",
    "Okay — what's your next question?",
    "Sure thing. What can I help with now?",
  ],
};

export function buildRochesterConversationalReply(
  intent,
  { awaitingNewTopic = false, userQuery = "", messages = [] } = {}
) {
  const q = String(userQuery || "").trim();
  const lastAssistant = lastAssistantBodyBeforeCurrentUser(messages);

  if (intent === ROCHESTER_CONVERSATIONAL_INTENT.TOPIC_SWITCH) {
    return pickVariant(ROCHESTER_CONVERSATIONAL_REPLIES.topicSwitch, {
      avoidSimilarTo: lastAssistant,
    });
  }
  if (intent === ROCHESTER_CONVERSATIONAL_INTENT.NEW_PART_REQUEST) {
    return pickVariant(ROCHESTER_CONVERSATIONAL_REPLIES.newPart, {
      avoidSimilarTo: lastAssistant,
    });
  }
  if (intent === ROCHESTER_CONVERSATIONAL_INTENT.GREETING) {
    return pickVariant(ROCHESTER_CONVERSATIONAL_REPLIES.greeting, {
      avoidSimilarTo: lastAssistant,
    });
  }
  if (intent === ROCHESTER_CONVERSATIONAL_INTENT.SMALL_TALK) {
    return pickVariant(ROCHESTER_CONVERSATIONAL_REPLIES.smallTalk, {
      avoidSimilarTo: lastAssistant,
    });
  }
  if (intent === ROCHESTER_CONVERSATIONAL_INTENT.ACKNOWLEDGEMENT) {
    if (THANKS_RE.test(q)) {
      return pickVariant(ROCHESTER_CONVERSATIONAL_REPLIES.thanks, {
        avoidSimilarTo: lastAssistant,
      });
    }
    if (awaitingNewTopic) {
      return pickVariant(ROCHESTER_CONVERSATIONAL_REPLIES.ackAwaitingTopic, {
        avoidSimilarTo: lastAssistant,
      });
    }
    return pickVariant(ROCHESTER_CONVERSATIONAL_REPLIES.ackGeneral, {
      avoidSimilarTo: lastAssistant,
    });
  }
  return "";
}

/**
 * @returns {{ intent: string, skipRetrieval: boolean, clearTopicContext: boolean, reply: string }}
 */
export function classifyRochesterUserTurn(userQuery = "", messages = []) {
  const q = String(userQuery || "").trim();
  const none = {
    intent: ROCHESTER_CONVERSATIONAL_INTENT.NONE,
    skipRetrieval: false,
    clearTopicContext: false,
    reply: "",
  };
  if (!q) return none;

  // "any other part from a different manufacturer?" after a list of candidates is a
  // follow-up search (alternatives), not "I will give you a new MPN" — let the LLM
  // query resolution handle it.
  const lastAssistantText = [...(Array.isArray(messages) ? messages : [])]
    .reverse()
    .find((m) => m?.role === "assistant")?.content;
  const alternativesFollowUp =
    ALTERNATIVE_CUE_RE.test(q) || /##\s*Candidate alternatives|\|\s*MPN\s*\|/i.test(String(lastAssistantText || ""));
  if (isNewPartRequest(q) && !alternativesFollowUp) {
    return {
      intent: ROCHESTER_CONVERSATIONAL_INTENT.NEW_PART_REQUEST,
      skipRetrieval: true,
      clearTopicContext: true,
      reply: buildRochesterConversationalReply(ROCHESTER_CONVERSATIONAL_INTENT.NEW_PART_REQUEST, {
        messages,
      }),
    };
  }

  if (isReplacementWithoutOriginalPart(q, messages)) {
    return {
      intent: ROCHESTER_CONVERSATIONAL_INTENT.REPLACEMENT_NEEDS_ORIGINAL,
      skipRetrieval: true,
      clearTopicContext: false,
      reply: buildReplacementNeedsOriginalReply(q, messages),
    };
  }

  if (isExplicitTopicSwitchRequest(q)) {
    return {
      intent: ROCHESTER_CONVERSATIONAL_INTENT.TOPIC_SWITCH,
      skipRetrieval: true,
      clearTopicContext: true,
      reply: buildRochesterConversationalReply(ROCHESTER_CONVERSATIONAL_INTENT.TOPIC_SWITCH, {
        messages,
      }),
    };
  }

  if (
    GENERIC_QUESTION_FOLLOW_UP_RE.test(q) &&
    /\b(?:tell\s+me|explain|go\s+on)\b/i.test(q) &&
    assistantAskedFollowUpQuestion(messages)
  ) {
    return {
      intent: ROCHESTER_CONVERSATIONAL_INTENT.ACKNOWLEDGEMENT,
      skipRetrieval: true,
      clearTopicContext: false,
      reply:
        "Sure — I can help with that. Please tell me which option from the previous question you want to focus on, or give the specific package, rating, quantity, or constraint you want changed.",
    };
  }

  // Quantity / stock / comparison turns are NOT answered with canned text here:
  // "We need 10,000 units a year for five years", "two industrial MCUs in
  // stock", "compare the three closest matches" all need retrieval + the LLM
  // (with the thread) — the pipeline resolves parts from the conversation and
  // the model asks for an MPN itself only when nothing can be resolved.

  if (isConversationalGreeting(q)) {
    return {
      intent: ROCHESTER_CONVERSATIONAL_INTENT.GREETING,
      skipRetrieval: true,
      clearTopicContext: false,
      reply: buildRochesterConversationalReply(ROCHESTER_CONVERSATIONAL_INTENT.GREETING, {
        messages,
      }),
    };
  }

  if (isConversationalSmallTalk(q)) {
    return {
      intent: ROCHESTER_CONVERSATIONAL_INTENT.SMALL_TALK,
      skipRetrieval: true,
      clearTopicContext: false,
      reply: buildRochesterConversationalReply(ROCHESTER_CONVERSATIONAL_INTENT.SMALL_TALK, {
        messages,
      }),
    };
  }

  if (isPureConversationalAcknowledgement(q) && assistantAskedPartMatchConfirmation(messages)) {
    const confirmed = extractAssistantSuggestedMatchMpn(messages);
    return {
      intent: ROCHESTER_CONVERSATIONAL_INTENT.CONFIRM_PART_MATCH,
      skipRetrieval: false,
      clearTopicContext: false,
      confirmedMpn: confirmed,
      reply: "",
    };
  }

  if (isPureConversationalAcknowledgement(q)) {
    const awaitingNewTopic = assistantPromptedForNewTopic(messages);
    return {
      intent: ROCHESTER_CONVERSATIONAL_INTENT.ACKNOWLEDGEMENT,
      skipRetrieval: true,
      clearTopicContext: awaitingNewTopic,
      reply: buildRochesterConversationalReply(
        ROCHESTER_CONVERSATIONAL_INTENT.ACKNOWLEDGEMENT,
        { awaitingNewTopic, userQuery: q, messages }
      ),
    };
  }

  return none;
}
