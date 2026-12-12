"""RAG budget helpers (port of server/rag/rochesterRagSynthesis.js + numericClockAnswer.formatNumericClockHint)."""
from __future__ import annotations

import os

from ..util.js import is_finite, num, num_str


def rag_top_k() -> float:
    return num(os.environ.get("RAG_TOP_K") or 8)


def rag_snippet_chars() -> float:
    return num(os.environ.get("RAG_SNIPPET_CHARS") or 2800)


def rag_groq_budget(base: dict | None = None) -> dict:
    base = base or {}
    configured = num(os.environ.get("RAG_GROQ_MAX_OUTPUT_TOKENS") or 2048)
    max_out = min(4096, max(768, configured if is_finite(configured) else 2048))

    def g(k, d):
        v = base.get(k)
        return d if v is None else v

    return {**base,
            "maxOutputTokens": max_out,
            "maxSearchBlockChars": min(10_000, max(g("maxSearchBlockChars", 5_500), 7_500)),
            "snippetChars": min(1_800, max(g("snippetChars", 320), rag_snippet_chars())),
            "maxAssistantChars": min(2_400, max(g("maxAssistantChars", 1_200), 1_600)),
            "maxInputChars": min(80_000, max(g("maxInputChars", 26_000), 64_000)),
            "maxHistoryMessages": min(10, max(g("maxHistoryMessages", 6), 8))}


def format_numeric_clock_hint(computed) -> str | None:
    if not computed:
        return None
    part = f" for {computed['requestedPart']}" if computed.get("requestedPart") else ""
    period = f" (min CLKIN period {num_str(computed['minPeriodNs'])} ns)" if computed.get("minPeriodNs") is not None else ""
    return f"Numeric datasheet evidence{part}: maximum clock ≈ {num_str(computed.get('maxClockMhz'))} MHz{period}."


def append_rag_numeric_hint(search_block: str, numeric_clock) -> str:
    hint = format_numeric_clock_hint(numeric_clock)
    return f"{search_block}\n\n{hint}" if hint else search_block
