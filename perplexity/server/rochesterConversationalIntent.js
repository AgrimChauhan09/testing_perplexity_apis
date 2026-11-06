/**
 * Lightweight conversational intent for Rochester chat — no RAG/crawler/Perplexity
 * for greetings, acknowledgements, small talk, and explicit topic switches.
 */

import { extractPartCandidates } from "./partNumbers.js";

function stripRelatedQuestionsSection(content = "") {
  return String(content).replace(/\n##\s*Related questions[\s\S]*$/i, "").trim();
}

export const ROCHESTER_CONVERSATIONAL_INTENT = {
  GREETING: "greeting",
  ACKNOWLEDGEMENT: "acknowledgement",
  SMALL_TALK: "small_talk",
  TOPIC_SWITCH: "topic_switch",
  NONE: "none",
};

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
  /\b(what would you like to discuss|what topic would you like|what would you like to explore|discuss next|talk about next|like to discuss\?|explore next|switch topic|change topic|different device|another component|moving to a different)\b/i;

const RETRIEVAL_LEAD_RE =
  /\b(find|show|list|recommend|suggest|stock|price|pricing|cost|availability|datasheet|regulator|mpn|part\s+number|return\s+policy|warranty|obsolete|broker|spec|voltage|compare|explain|tell\s+me\s+about|what\s+is|how\s+does)\b/i;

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
    TOPIC_SWITCH_RE7.test(q)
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
