from __future__ import annotations

import json
from typing import Any


def extract_text_from_payload(payload: dict[str, Any]) -> str:
    choices = payload.get("choices") or []
    if not choices:
        return ""

    choice = choices[0]
    message = choice.get("message") or {}
    if message.get("content"):
        return str(message["content"])

    delta = choice.get("delta") or {}
    if delta.get("content"):
        return str(delta["content"])

    return ""


def merge_stream_chunk(accumulated: str, chunk: str) -> str:
    """Merge SSE chunks from either incremental or cumulative Perplexity streams."""
    if not chunk:
        return accumulated
    if not accumulated:
        return chunk
    if chunk.startswith(accumulated):
        return chunk
    if accumulated.startswith(chunk):
        return accumulated
    return accumulated + chunk


def parse_sse_response(raw_text: str) -> tuple[str, dict[str, Any] | None]:
    accumulated = ""
    last_payload: dict[str, Any] | None = None

    for line in raw_text.splitlines():
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if not data or data == "[DONE]":
            continue
        try:
            payload = json.loads(data)
        except json.JSONDecodeError:
            continue

        if payload.get("error"):
            raise RuntimeError(str(payload["error"]))

        last_payload = payload
        chunk = extract_text_from_payload(payload)
        accumulated = merge_stream_chunk(accumulated, chunk)

    return accumulated.strip(), last_payload
