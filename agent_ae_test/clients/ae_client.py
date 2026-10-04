from __future__ import annotations

import os
import time
from dataclasses import dataclass
from typing import Any

import httpx

from .groq_retry import groq_rate_limit_wait_seconds, is_groq_rate_limit_error
from .sse_parser import parse_sse_response

DEFAULT_AE_BASE_URL = "http://localhost:3001"


@dataclass(frozen=True)
class ApiAnswer:
    text: str
    response_time_ms: int
    model: str
    source: str


def _resolve_base_url() -> str:
    base = (os.getenv("AE_BASE_URL") or DEFAULT_AE_BASE_URL).strip().rstrip("/")
    if not base:
        raise RuntimeError("Missing AE_BASE_URL for AE model requests.")
    return base


def fetch_ae_answer(
    question: str,
    *,
    timeout_seconds: float = 180.0,
) -> ApiAnswer:
    """Answer B: AE backend via /api/perplexity/chat (server picks LLM_MODEL from .env)."""
    base_url = _resolve_base_url()
    endpoint = f"{base_url}/api/perplexity/chat"

    payload: dict[str, Any] = {
        "messages": [{"role": "user", "content": question}],
        "stream": True,
    }

    started = time.perf_counter()
    max_attempts = int(os.getenv("AE_FETCH_MAX_RETRIES", "4"))
    text = ""
    last_payload: dict | None = None

    with httpx.Client(timeout=timeout_seconds) as client:
        for attempt in range(max_attempts):
            response = client.post(
                endpoint,
                headers={"Content-Type": "application/json"},
                json=payload,
            )
            response.raise_for_status()
            text, last_payload = parse_sse_response(response.text)
            if text.strip():
                break
            error = str((last_payload or {}).get("error") or "")
            if error and is_groq_rate_limit_error(error) and attempt + 1 < max_attempts:
                time.sleep(groq_rate_limit_wait_seconds(error))
                continue
            if error:
                raise RuntimeError(f"AE model error: {error}")
            raise RuntimeError("AE model returned an empty answer.")

    elapsed_ms = int((time.perf_counter() - started) * 1000)

    model = str((last_payload or {}).get("model") or os.getenv("AE_EXPECTED_MODEL", "ae_backend"))
    return ApiAnswer(
        text=text.strip(),
        response_time_ms=elapsed_ms,
        model=model,
        source="ae_perplexity_chat",
    )
