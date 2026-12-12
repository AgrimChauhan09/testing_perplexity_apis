"""Lightweight conversational intent: greetings, acknowledgements, small talk, topic switches
(port of server/intent/rochesterConversationalIntent.js)."""
from __future__ import annotations

import random

from ..shared.conversation_entities import (collect_recommended_mpns_from_thread, collect_user_introduced_parts,
                                            parse_requested_unit_count)
from ..shared.part_numbers import extract_part_candidates, normalize_part_key
from ..util.js import to_locale_en
from ..util.jsre import match_all, replace, rx, search, test


def _strip_related(content="") -> str:
    return replace(str(content), r"\n##\s*Related questions[\s\S]*$", "", "i").strip()


def _has_part(text: str) -> bool:
    return bool(extract_part_candidates(text, max=1))


ROCHESTER_CONVERSATIONAL_INTENT = {
    "GREETING": "greeting", "ACKNOWLEDGEMENT": "acknowledgement", "SMALL_TALK": "small_talk", "TOPIC_SWITCH": "topic_switch",
    "NEW_PART_REQUEST": "new_part_request", "COMPARISON_CLARIFY": "comparison_clarify", "QUANTITY_CLARIFY": "quantity_clarify",
    "CONFIRM_PART_MATCH": "confirm_part_match", "REPLACEMENT_NEEDS_ORIGINAL": "replacement_needs_original", "NONE": "none",
}
I = ROCHESTER_CONVERSATIONAL_INTENT

REPLACEMENT_REQUEST_RE = rx(r"\b(?:drop[-\s]?in|pin[-\s]?(?:to[-\s]?pin\s+)?compatible|replacements?|replace|substitutes?|alternatives?|equivalents?|cross[-\s]?reference|second[-\s]source)\b", "i")
REPLACEMENT_CONTEXT_RE = rx(r"\b(?:obsolete|discontinued|end[-\s]of[-\s]life|eol|no\s+longer\s+(?:available|made|produced)|current\s+(?:device|part|chip|component|microcontroller|mcu|processor|ic)|existing\s+(?:board|design|device|part)|our\s+(?:current|existing)|this\s+part|find|need|looking\s+for|recommend|suggest|show)\b", "i")
SERVICE_QUESTION_RE = rx(r"\b(?:rochester|replicat\w*|licensed\s+manufactur\w*|tls\s*360|would\s+the\s+replacement|feasib\w*)\b", "i")


def _parts_in_thread(messages) -> bool:
    for m in messages if isinstance(messages, list) else []:
        if not m or m.get("role") not in ("user", "assistant"):
            continue
        if _has_part(str(m.get("content") or "")):
            return True
    return False


def is_replacement_without_original_part(user_query: str = "", messages=None) -> bool:
    q = str(user_query or "").strip()
    if not q or _has_part(q):
        return False
    turns = [str(m.get("content") or "") for m in (messages if isinstance(messages, list) else []) if (m or {}).get("role") == "user"]
    if not turns or turns[-1].strip() != q:
        turns.append(q)
    if not any(REPLACEMENT_REQUEST_RE.search(t) and REPLACEMENT_CONTEXT_RE.search(t) and not SERVICE_QUESTION_RE.search(t) for t in turns):
        return False
    if SERVICE_QUESTION_RE.search(q):
        return False
    return not _parts_in_thread(messages)


def _build_replacement_needs_original_reply(user_query: str = "", messages=None) -> str:
    text = "\n".join([*(str(m.get("content") or "") for m in (messages if isinstance(messages, list) else []) if (m or {}).get("role") == "user"), str(user_query or "")])
    dm = search(r"\b(microcontroller|mcu|processor|microprocessor|fpga|memory|sram|flash|regulator|op[-\s]?amp|transceiver|asic|dsp|sensor|adc|dac)\b", text, "i")
    device = dm.group(1) if dm else "device"
    c = []
    if test(r"\b(?:pcb|board|footprint|layout)\b", text, "i"):
        c.append("**PCB cannot change** → the replacement must have the same package, footprint and pinout (pin-for-pin).")
    if test(r"\b(?:firmware|software|code|binary)\b", text, "i"):
        c.append("**Firmware cannot change** → it must have the same core/architecture, instruction set, memory map, peripherals and boot behaviour.")
    if test(r"[-−–]\s?40\s?°?\s?c|industrial|automotive|military|extended\s+temp", text, "i"):
        c.append("**Temperature grade** must match the original.")
    block = ("\n\nYour constraints so far:\n" + "\n".join(f"- {x}" for x in c)) if c else ""
    return (f"I can't name a drop-in replacement yet — you haven't told me which {device} you are using, and without the original part number any suggestion would be a guess, not a verified replacement.{block}\n\n"
            f"{'With both the board and the firmware fixed, the' if len(c) >= 2 else 'For a true drop-in, the'} safest option is usually the **same part number** from an authorized source: Rochester carries authorized end-of-life stock and, for many discontinued devices, licensed-manufactured versions built to the original datasheet. I'll check that first.\n\n"
            "To check it, please send:\n"
            "- the **exact original manufacturer part number** (with all suffixes — package, temperature and packing codes)\n"
            "- the **manufacturer**, and the datasheet if you have it\n"
            "- your **annual quantity** and how long you need supply\n\n"
            "Only after that can a different part be compared — and it would still need pinout, electrical and firmware compatibility confirmed against both datasheets before anyone calls it drop-in.")


TOPIC_SWITCH_RES = [rx(p, "i") for p in (
    r"\b(?:let'?s|lets)\s+(?:talk\s+about|discuss|switch|change|move\s+on\s+to)\s+(?:something\s+)?(?:else|different|another|a\s+different)\b",
    r"\b(?:change|switch)\s+(?:the\s+)?topic\b",
    r"\b(?:discuss|talk\s+about)\s+(?:something|a\s+topic)\s+different\b",
    r"\b(?:let'?s|lets)\s+talk\s+(?:on|about)\s+(?:a\s+)?different\s+topic\b",
    r"\b(?:i\s+)?(?:want\s+to|wanna)\s+(?:discuss|talk\s+about)\s+(?:a\s+|the\s+|something\s+)?(?:different|another|else)(?:\s+topic)?\b",
    r"\b(?:discuss|talk\s+about)\s+(?:a\s+|the\s+)?(?:different|another)\s+topic\b",
    r"\bno[,.]?\s+(?:i\s+)?(?:want\s+to\s+)?(?:discuss|talk)\s+another\b",
    r"\b(?:(?:i\s+)?(?:want\s+to|wanna)|let'?s|lets)?\s*(?:discuss|talk\s+about|switch\s+to|move\s+(?:on\s+)?to)\s+(?:the\s+|a\s+)?next\s+topic\b",
)]
GREETING_ONLY_RE = rx(r"^(?:hey|hi|hello|howdy|namaste|hola|good\s+(?:morning|afternoon|evening))[\s!.?,]*$", "i")
LIGHT_GREETING_RE = rx(r"^(?:hey|hi|hello)\b[\s!.?,]*(?:there|again|you|bro|bhai)?[\s!.?,]*$", "i")
THANKS_RE = rx(r"^(?:thanks|thank\s+you|thx|ty)[\s!.?,]*(?:a\s+lot|so\s+much|very\s+much)?[\s!.?,]*$", "i")
PURE_ACK_RE = rx(r"^(?:ok(?:ay)?|k|sure|got\s+it|understood|alright|yep|yeah|yes|cool|fine)[\s!.?,]*$", "i")
GENERIC_QUESTION_FOLLOW_UP_RE = rx(r"^(?:ok(?:ay)?|sure|yes|yeah|yep|go\s+ahead|please)(?:\s*,?\s*(?:tell\s+me|explain|go\s+on))?[\s!.?,]*$", "i")
SMALL_TALK_RE = rx(r"^(?:how\s+are\s+you(?:\s+doing)?|what\s+can\s+you\s+(?:help|do)|how\s+can\s+you\s+help)[\s!.?,]*$", "i")
AWAITING_NEW_TOPIC_ASSISTANT_RE = rx(r"\b(what would you like to discuss|what topic would you like|what would you like to explore|discuss next|talk about next|like to discuss\?|explore next|switch topic|change topic|different device|another component|moving to a different|focus on|look at now|what should we look|what do you want to talk)\b", "i")
RETRIEVAL_LEAD_RE = rx(r"\b(find|show|list|recommend|suggest|stock|price|pricing|cost|availability|datasheet|regulator|mpn|part\s+number|return\s+policy|warranty|obsolete|broker|spec|voltage|compare|explain|tell\s+me\s+about|what\s+is|how\s+does)\b", "i")
ALTERNATIVE_CUE_RE = rx(r"\b(alternativ\w*|replac\w*|substitut\w*|equivalent\w*|similar|cross[\s-]?ref\w*|second[\s-]source|drop[\s-]?in|compatible|manufacturer|vendor|brand|cheaper|options?|more\s+(?:parts|options)|in\s+stock)\b", "i")


def is_new_part_request(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 240 or _has_part(q):
        return False
    different = any(test(p, q, "i") for p in (
        r"\b(?:different|another|other|new)\s+(?:part|component|product|mpn|opn|device|chip)s?\b",
        r"\b(?:check|search|look)\s+(?:for\s+)?(?:a\s+)?(?:different|another|new|other)\b",
        r"\bforget\s+(?:this|that)\s+part\b", r"\b(?:i\s+have\s+a\s+)?new\s+part\s+number\b",
        r"\b(?:move|switch)\s+to\s+(?:a\s+)?(?:different|another)\s+(?:part|product)\b"))
    if not different:
        return False
    if RETRIEVAL_LEAD_RE.search(q) and test(r"\b(price|stock|datasheet)\b", q, "i") and test(r"\bfor\b", q, "i"):
        return False
    return True


def is_explicit_topic_switch_request(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 220 or _has_part(q):
        return False
    return any(r.search(q) for r in TOPIC_SWITCH_RES)


def last_assistant_body_before_current_user(messages=None) -> str:
    lst = messages if isinstance(messages, list) else []
    seen_user = False
    for m in reversed(lst):
        if not m:
            continue
        if m.get("role") == "user" and not seen_user:
            seen_user = True
            continue
        if m.get("role") == "assistant" and seen_user:
            return _strip_related(str(m.get("content") or ""))
    for m in reversed(lst):
        if (m or {}).get("role") == "assistant":
            return _strip_related(str(m.get("content") or ""))
    return ""


def _assistant_asked_follow_up_question(messages) -> bool:
    body = last_assistant_body_before_current_user(messages)
    if not body or not test(r"\?\s*$", body):
        return False
    return test(r"\b(?:would you|do you|should i|can i|which|what|could you|are you able)\b", body, "i")


def is_pure_conversational_acknowledgement(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 48 or _has_part(q) or RETRIEVAL_LEAD_RE.search(q):
        return False
    return bool(PURE_ACK_RE.search(q) or THANKS_RE.search(q))


def is_conversational_greeting(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 64 or _has_part(q) or RETRIEVAL_LEAD_RE.search(q):
        return False
    return bool(GREETING_ONLY_RE.search(q) or (LIGHT_GREETING_RE.search(q) and len(q) <= 48))


def is_conversational_small_talk(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 120 or _has_part(q) or RETRIEVAL_LEAD_RE.search(q):
        return False
    return bool(SMALL_TALK_RE.search(q))


def assistant_prompted_for_new_topic(messages=None) -> bool:
    body = last_assistant_body_before_current_user(messages)
    return bool(body) and bool(AWAITING_NEW_TOPIC_ASSISTANT_RE.search(body))


def assistant_asked_part_match_confirmation(messages=None) -> bool:
    body = last_assistant_body_before_current_user(messages)
    if not body:
        return False
    return any(test(p, body, "i") for p in (r"\blook like the part you meant\b", r"\bbest suffix match we list\b", r"\bclosest (?:catalogue )?match\b"))


def extract_assistant_suggested_match_mpn(messages=None) -> str:
    body = last_assistant_body_before_current_user(messages)
    if not body:
        return ""
    m = (search(r"Does \*\*([^*]+)\*\* look like the part you meant", body, "i") or search(r"best suffix match we list is \*\*([^*]+)\*\*", body, "i")
         or search(r"closest (?:catalogue )?match[^.!?\n]*\*\*([^*]+)\*\*", body, "i") or search(r"closest listed part is \*\*([^*]+)\*\*", body, "i"))
    if not m or not m.group(1):
        return ""
    return (extract_part_candidates(m.group(1), max=1) or [""])[0] or m.group(1).strip()


def _last_topic_reset_index(messages) -> int:
    reset = -1
    for i, m in enumerate(messages if isinstance(messages, list) else []):
        if (m or {}).get("role") == "user" and is_explicit_topic_switch_request(str(m.get("content") or "")):
            reset = i
    return reset


def _last_user_index(lst) -> int | None:
    idx = [i for i, m in enumerate(lst) if (m or {}).get("role") == "user"]
    return idx[-1] if idx else None


def _user_named_part_after_topic_reset(messages) -> bool:
    lst = messages if isinstance(messages, list) else []
    reset = _last_topic_reset_index(lst)
    if reset < 0:
        return bool(collect_user_introduced_parts(lst))
    last_user = _last_user_index(lst)
    for i in range(reset + 1, len(lst)):
        if (lst[i] or {}).get("role") != "user" or i == last_user:
            continue
        if _has_part(str(lst[i].get("content") or "")):
            return True
    return False


def _resolve_thread_part_for_commerce_turn(messages, user_query: str = "") -> str:
    q = str(user_query or "").strip()
    in_q = extract_part_candidates(q, max=1)
    if in_q:
        return in_q[0]
    user_parts = collect_user_introduced_parts(messages)
    if len(user_parts) == 1:
        return user_parts[-1]
    if len(user_parts) > 1:
        return sorted(user_parts, key=lambda p: -len(str(p)))[0]
    rec = collect_recommended_mpns_from_thread(messages, 3)
    if rec:
        return rec[-1]
    for m in reversed(messages if isinstance(messages, list) else []):
        if (m or {}).get("role") != "assistant":
            continue
        body = _strip_related(str(m.get("content") or ""))
        bold = [x.group(1).strip() for x in match_all(r"\*\*([^*]{4,40})\*\*", body, "g")]
        bold = [t for t in bold if _has_part(t)]
        if bold:
            return sorted(bold, key=lambda b: -len(normalize_part_key(b)))[0]
        parts = extract_part_candidates(body, max=6)
        if parts:
            return sorted(parts, key=lambda b: -len(normalize_part_key(b)))[0]
    return ""


def is_orphan_commerce_quantity_turn(user_query: str = "", messages=None) -> bool:
    q = str(user_query or "").strip()
    if not q or _has_part(q):
        return False
    qty = parse_requested_unit_count(q)
    stock_ask = test(r"\b(stock|availability|price|pricing|units?|pieces?|pcs|quantity|qty)\b", q, "i")
    if not qty and not stock_ask:
        return False
    if _last_topic_reset_index(messages) >= 0 or assistant_prompted_for_new_topic(messages):
        return not _user_named_part_after_topic_reset(messages)
    tp = _resolve_thread_part_for_commerce_turn(messages, q)
    if tp and len(normalize_part_key(tp)) >= 4:
        return False
    lst = messages if isinstance(messages, list) else []
    last_user = _last_user_index(lst)
    return not collect_user_introduced_parts([m for i, m in enumerate(lst) if i != last_user])


def build_orphan_quantity_clarify_reply(user_query: str = "") -> str:
    qty = parse_requested_unit_count(user_query)
    if qty:
        return f"I can check stock and pricing for **{to_locale_en(qty)} units** — which orderable part number should I use?"
    return "Which orderable part number should I check stock and pricing for?"


def _pick_variant(lines, avoid_similar_to: str = "") -> str:
    lst = [l for l in lines if l]
    if not lst:
        return ""
    if len(lst) == 1:
        return lst[0]
    avoid = replace(str(avoid_similar_to or ""), r"\s+", " ", "g").strip().lower()[:120]
    pool = lst
    if len(avoid) >= 20:
        filtered = []
        for line in lst:
            n = replace(str(line), r"\s+", " ", "g").strip().lower()
            if n != avoid and n[:48] not in avoid:
                filtered.append(line)
        if filtered:
            pool = filtered
    return random.choice(pool)


ROCHESTER_CONVERSATIONAL_REPLIES = {
    "topicSwitch": ["Absolutely! What topic would you like to discuss?", "Sure — happy to switch gears. What would you like to talk about next?",
                    "No problem. What should we focus on instead?", "Got it — let's move on to next topic. What would you like to explore?",
                    "Of course. Tell me what you'd like to cover next.", "Sounds good. What's the new topic you have in mind?"],
    "newPart": ["Sure — share the new orderable part number (MPN/OPN) and I'll look it up fresh.", "No problem. What part number should I check next?",
                "Got it. Send the new MPN and whether you need specs, stock, pricing, or the datasheet.",
                "Happy to switch parts — which catalogue part number should we use?",
                "Understood. Paste the new part number when you're ready and I'll start from a clean lookup."],
    "greeting": ["Hello! How can I help you today?",
                 "Hi there! I can help with Rochester parts, specs, live stock and pricing, or company and sourcing questions.",
                 "Hey — share a part number or describe what you're looking for and we'll take it from there.",
                 "Hello! Whether it's a datasheet, availability, or a policy question — what do you need?",
                 "Hi! Tell me the MPN or the kind of component you're selecting and I'll help.",
                 "Hey there. What can I help you with on Rochester parts or rocelec.com today?"],
    "smallTalk": ["I'm here to help with Rochester Electronics parts, technical specs, catalogue availability, and authorized-sourcing questions. What would you like to work on?",
                  "I can help you find parts, read datasheet details, check stock and pricing on rocelec.com, or answer Rochester policy questions. What do you need?",
                  "Think of me as your Rochester research assistant — parts, specs, stock, or sourcing policies. Where should we start?",
                  "I can search the catalogue, explain specs from datasheets, or clarify Rochester programs. What are you trying to solve?",
                  "Happy to help with component discovery, technical questions, or live availability on rocelec.com. What's on your mind?"],
    "thanks": ["You're welcome! Let me know if you need anything else.", "Happy to help! Ask anytime if you need more on parts, specs, or sourcing.",
               "Glad that helped. Just ask if something else comes up.", "Anytime — I'm here when you need another part or policy question answered.",
               "You're welcome. What would you like to tackle next?"],
    "ackAwaitingTopic": ["Sure! What would you like to discuss next?", "Great! What would you like to explore?", "Perfect — what's the next topic?",
                         "Sounds good. What should we look at now?", "Alright. What would you like to focus on?", "Got it. What do you want to talk about next?"],
    "ackGeneral": ["Got it! What would you like to know next?", "Great! What would you like to explore?", "Understood. What should we dig into next?",
                   "Okay — what's your next question?", "Sure thing. What can I help with now?"],
}


def build_rochester_conversational_reply(intent, awaiting_new_topic: bool = False, user_query: str = "", messages=None) -> str:
    q = str(user_query or "").strip()
    last = last_assistant_body_before_current_user(messages)
    r = ROCHESTER_CONVERSATIONAL_REPLIES
    key = {I["TOPIC_SWITCH"]: "topicSwitch", I["NEW_PART_REQUEST"]: "newPart", I["GREETING"]: "greeting", I["SMALL_TALK"]: "smallTalk"}.get(intent)
    if key:
        return _pick_variant(r[key], last)
    if intent == I["ACKNOWLEDGEMENT"]:
        if THANKS_RE.search(q):
            return _pick_variant(r["thanks"], last)
        return _pick_variant(r["ackAwaitingTopic"] if awaiting_new_topic else r["ackGeneral"], last)
    return ""


def classify_rochester_user_turn(user_query: str = "", messages=None) -> dict:
    q = str(user_query or "").strip()
    none = {"intent": I["NONE"], "skipRetrieval": False, "clearTopicContext": False, "reply": ""}
    if not q:
        return none
    last_assistant = next((m.get("content") for m in reversed(messages if isinstance(messages, list) else []) if (m or {}).get("role") == "assistant"), None)
    alternatives = bool(ALTERNATIVE_CUE_RE.search(q)) or test(r"##\s*Candidate alternatives|\|\s*MPN\s*\|", str(last_assistant or ""), "i")
    if is_new_part_request(q) and not alternatives:
        return {"intent": I["NEW_PART_REQUEST"], "skipRetrieval": True, "clearTopicContext": True,
                "reply": build_rochester_conversational_reply(I["NEW_PART_REQUEST"], messages=messages)}
    if is_replacement_without_original_part(q, messages):
        return {"intent": I["REPLACEMENT_NEEDS_ORIGINAL"], "skipRetrieval": True, "clearTopicContext": False,
                "reply": _build_replacement_needs_original_reply(q, messages)}
    if is_explicit_topic_switch_request(q):
        return {"intent": I["TOPIC_SWITCH"], "skipRetrieval": True, "clearTopicContext": True,
                "reply": build_rochester_conversational_reply(I["TOPIC_SWITCH"], messages=messages)}
    if GENERIC_QUESTION_FOLLOW_UP_RE.search(q) and test(r"\b(?:tell\s+me|explain|go\s+on)\b", q, "i") and _assistant_asked_follow_up_question(messages):
        return {"intent": I["ACKNOWLEDGEMENT"], "skipRetrieval": True, "clearTopicContext": False,
                "reply": "Sure — I can help with that. Please tell me which option from the previous question you want to focus on, or give the specific package, rating, quantity, or constraint you want changed."}
    if is_conversational_greeting(q):
        return {"intent": I["GREETING"], "skipRetrieval": True, "clearTopicContext": False,
                "reply": build_rochester_conversational_reply(I["GREETING"], messages=messages)}
    if is_conversational_small_talk(q):
        return {"intent": I["SMALL_TALK"], "skipRetrieval": True, "clearTopicContext": False,
                "reply": build_rochester_conversational_reply(I["SMALL_TALK"], messages=messages)}
    if is_pure_conversational_acknowledgement(q) and assistant_asked_part_match_confirmation(messages):
        return {"intent": I["CONFIRM_PART_MATCH"], "skipRetrieval": False, "clearTopicContext": False,
                "confirmedMpn": extract_assistant_suggested_match_mpn(messages), "reply": ""}
    if is_pure_conversational_acknowledgement(q):
        awaiting = assistant_prompted_for_new_topic(messages)
        return {"intent": I["ACKNOWLEDGEMENT"], "skipRetrieval": True, "clearTopicContext": awaiting,
                "reply": build_rochester_conversational_reply(I["ACKNOWLEDGEMENT"], awaiting, q, messages)}
    return none
