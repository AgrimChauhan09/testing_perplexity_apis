from __future__ import annotations

import os
import time
from dataclasses import dataclass
from typing import Any

import httpx

from .sse_parser import parse_sse_response

PERPLEXITY_API_URL = "https://api.perplexity.ai/chat/completions"

REFERENCE_SYSTEM_PROMPT = (
    "You are a Perplexity-style research assistant for Advanced Energy (advancedenergy.com). "
    "Answer using only official Advanced Energy product pages and datasheets. "
    "Open with a direct answer naming relevant series/models, then use one clear markdown table when listing products. "
    "Use **bold** for models and standards. Be information-dense and factual. "
    "Do not end with follow-up questions or 'If you want, I can narrow...' offers."
)


@dataclass(frozen=True)
class ApiAnswer:
    text: str
    response_time_ms: int
    model: str
    source: str


def _resolve_api_key() -> str:
    api_key = (
        os.getenv("PERPLEXITY_API_KEY")
        or os.getenv("VITE_PERPLEXITY_API_KEY")
        or ""
    ).strip()
    if not api_key:
        raise RuntimeError(
            "Missing PERPLEXITY_API_KEY (or VITE_PERPLEXITY_API_KEY) for Perplexity reference."
        )
    return api_key


def _domain_filter() -> list[str]:
    raw = (os.getenv("PERPLEXITY_DOMAIN_FILTER") or "advancedenergy.com").strip()
    return [part.strip() for part in raw.split(",") if part.strip()]


def fetch_perplexity_answer(
    question: str,
    *,
    model: str | None = None,
    timeout_seconds: float = 120.0,
    stream: bool = False,
) -> ApiAnswer:
    """Answer A: Perplexity reference with advancedenergy.com domain filter only."""
    api_key = _resolve_api_key()
    selected_model = model or os.getenv("PERPLEXITY_MODEL", "sonar")

    payload: dict[str, Any] = {
        "model": selected_model,
        "messages": [
            {"role": "system", "content": REFERENCE_SYSTEM_PROMPT},
            {"role": "user", "content": question},
        ],
        "search_domain_filter": _domain_filter(),
        "return_citations": True,
        "temperature": 0.2,
        "stream": stream,
        "max_tokens": int(os.getenv("PERPLEXITY_MAX_TOKENS", "4096")),
        "web_search_options": {"search_context_size": "high"},
    }

    started = time.perf_counter()
    with httpx.Client(timeout=timeout_seconds) as client:
        response = client.post(
            PERPLEXITY_API_URL,
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
            },
            json=payload,
        )
        response.raise_for_status()
        content_type = response.headers.get("content-type", "")

        if stream or "text/event-stream" in content_type:
            text, _ = parse_sse_response(response.text)
        else:
            data = response.json()
            choices = data.get("choices") or []
            text = ""
            if choices:
                message = choices[0].get("message") or {}
                text = str(message.get("content") or "")

    elapsed_ms = int((time.perf_counter() - started) * 1000)
    if not text.strip():
        raise RuntimeError("Perplexity returned an empty answer.")

    return ApiAnswer(
        text=text.strip(),
        response_time_ms=elapsed_ms,
        model=selected_model,
        source="perplexity_ae_domain",
    )
