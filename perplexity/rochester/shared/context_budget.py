"""Keep grounded synthesis requests under the input budget (port of server/shared/groqContextBudget.js).

Env names keep the historic GROQ_ prefix.
"""
from __future__ import annotations

import math
import os

from ..util.jsre import search
from .conversation_context import strip_related_questions_section

DEFAULT_MAX_INPUT_CHARS = 26_000
DEFAULT_MAX_ASSISTANT_CHARS = 1_200
DEFAULT_MAX_USER_HISTORY_CHARS = 600
DEFAULT_MAX_HISTORY_MESSAGES = 6
DEFAULT_MAX_SEARCH_BLOCK_CHARS = 5_500
DEFAULT_SNIPPET_CHARS = 320


def truncate_text(text="", max_chars=0) -> str:
    source = str(text)
    if not max_chars or len(source) <= max_chars:
        return source
    if max_chars <= 1:
        return "…"
    return source[:max_chars - 1] + "…"


def parse_budget_from_env(read_env_var=None, initial_env=None) -> dict:
    initial_env = initial_env or {}

    def read(key, fallback):
        raw = (read_env_var(key) if read_env_var else None) or initial_env.get(key) or os.environ.get(key)
        try:
            n = int(str(raw if raw is not None else "").strip().split(".")[0] or "x")
        except ValueError:
            return fallback
        return n if n > 0 else fallback

    return {
        "maxInputChars": read("GROQ_MAX_INPUT_CHARS", DEFAULT_MAX_INPUT_CHARS),
        "maxAssistantChars": read("GROQ_MAX_ASSISTANT_CHARS", DEFAULT_MAX_ASSISTANT_CHARS),
        "maxUserHistoryChars": read("GROQ_MAX_USER_HISTORY_CHARS", DEFAULT_MAX_USER_HISTORY_CHARS),
        "maxHistoryMessages": read("GROQ_MAX_HISTORY_MESSAGES", DEFAULT_MAX_HISTORY_MESSAGES),
        "maxSearchBlockChars": read("GROQ_MAX_SEARCH_BLOCK_CHARS", DEFAULT_MAX_SEARCH_BLOCK_CHARS),
        "snippetChars": read("GROQ_SEARCH_SNIPPET_CHARS", DEFAULT_SNIPPET_CHARS),
        "maxOutputTokens": read("GROQ_MAX_OUTPUT_TOKENS", 4096),
    }


def _b(budget, key, default):
    v = (budget or {}).get(key)
    return default if v is None else v


def trim_history_for_groq(history=None, budget=None) -> list[dict]:
    max_a = _b(budget, "maxAssistantChars", DEFAULT_MAX_ASSISTANT_CHARS)
    max_u = _b(budget, "maxUserHistoryChars", DEFAULT_MAX_USER_HISTORY_CHARS)
    max_m = _b(budget, "maxHistoryMessages", DEFAULT_MAX_HISTORY_MESSAGES)
    lst = [m for m in (history if isinstance(history, list) else []) if m and m.get("role") in ("user", "assistant")]
    if len(lst) > max_m:
        lst = lst[-max_m:]
    return [{"role": m["role"], "content": truncate_text(strip_related_questions_section(str(m.get("content") or "")),
                                                         max_a if m["role"] == "assistant" else max_u)} for m in lst]


def estimate_payload_chars(payload=None) -> int:
    return sum(len(str((m or {}).get("content") or "")) for m in (payload or {}).get("messages") or [])


def _shrink_search_in_user_content(content, max_search_chars) -> str:
    text = str(content)
    marker = "\n\nQuestion: "
    idx = text.find(marker)
    if idx == -1:
        return truncate_text(text, max_search_chars + 500)
    return truncate_text(text[:idx], max_search_chars) + marker + text[idx + len(marker):]


def fit_groq_synthesis_payload(payload=None, budget=None) -> dict:
    """Drop oldest turns and shrink the search block until the payload fits the input limit."""
    payload = payload or {}
    max_input = _b(budget, "maxInputChars", DEFAULT_MAX_INPUT_CHARS)
    max_search = _b(budget, "maxSearchBlockChars", DEFAULT_MAX_SEARCH_BLOCK_CHARS)
    msgs = payload.get("messages")
    if not isinstance(msgs, list) or len(msgs) < 2:
        return payload
    system, middle, last = msgs[0], msgs[1:-1], msgs[-1]
    middle = trim_history_for_groq(middle, budget)

    def build():
        return {**payload, "messages": [system, *middle, last]}

    current = build()
    chars = estimate_payload_chars(current)
    keep_recent = 2
    while chars > max_input and len(middle) > keep_recent:
        middle = middle[2 if len(middle) - keep_recent >= 2 else 1:]
        current = build()
        chars = estimate_payload_chars(current)
    if chars > max_input and (last or {}).get("role") == "user":
        content = str(last.get("content") or "")
        q_at = content.find("\n\nQuestion: ")
        search_len = len(content) if q_at == -1 else q_at
        target = max(1200, min(search_len, search_len - (chars - max_input) - 200))
        last = {**last, "content": _shrink_search_in_user_content(last.get("content"), max(target, min(search_len, max_search - 800)))}
        current = {**payload, "messages": [system, *middle, last]}
        chars = estimate_payload_chars(current)
    if chars > max_input and middle:
        middle = [{**m, "content": truncate_text(str(m.get("content") or ""), 500)} for m in middle]
        current = build()
        chars = estimate_payload_chars(current)
    while chars > max_input and middle:
        middle = middle[1:]
        current = build()
        chars = estimate_payload_chars(current)
    if chars > max_input and (last or {}).get("role") == "user":
        last = {"role": "user", "content": truncate_text(str(last.get("content")), math.floor(max_input * 0.45))}
        current = {**payload, "messages": [system, *middle, last]}
    return current


def snippet_limit_from_budget(budget=None) -> int:
    return _b(budget, "snippetChars", DEFAULT_SNIPPET_CHARS)


def parse_groq_capacity_error(err_text: str = "") -> dict:
    text = str(err_text)

    def number(label):
        m = search(f"{label}\\s+(\\d+)", text, "i")
        return int(m.group(1)) if m else None

    wait = search(r"try again in\s+([0-9.]+)\s*s", text, "i")
    limit, used = number("Limit"), number("Used")
    wait_ms = math.ceil(float(wait.group(1)) * 1000) if wait else 0
    if not wait_ms and limit and used and used / limit >= 0.88:
        wait_ms = 18_000
    return {"limit": limit, "requested": number("Requested"), "used": used, "waitMs": min(45_000, max(0, wait_ms))}


def shrink_groq_payload_for_capacity(payload=None, info=None) -> dict:
    info = info or {}
    fitted = fit_groq_synthesis_payload(payload, {"maxInputChars": 10_000, "maxAssistantChars": 400, "maxUserHistoryChars": 300,
                                                  "maxHistoryMessages": 2, "maxSearchBlockChars": 1_200})
    limit = info.get("limit") or 200_000
    room = max(256, limit - (info.get("used") or 0))
    safe_out = min(384, max(128, math.floor(room * 0.35)))
    fitted["max_tokens"] = min(fitted.get("max_tokens") or safe_out, safe_out)
    return fitted
