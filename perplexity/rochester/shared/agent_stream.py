"""Agent API SSE → Sonar-shaped frames (port of server/shared/agentStream.js)."""
from __future__ import annotations

import json

from ..node_platform.client_config import filter_official_citations


def extract_agent_citation_urls(output=None, client_config=None, open_: bool = False) -> list[str]:
    urls, seen = [], set()

    def push(v):
        if not isinstance(v, str) or not v.strip() or v in seen:
            return
        seen.add(v)
        urls.append(v)

    for item in output or []:
        if not isinstance(item, dict):
            continue
        if item.get("type") == "search_results" and isinstance(item.get("results"), list):
            for r in item["results"]:
                push((r or {}).get("url") or (r or {}).get("link"))
        if isinstance(item.get("citations"), list):
            for c in item["citations"]:
                push(c if isinstance(c, str) else ((c or {}).get("url") or (c or {}).get("link")))
        if isinstance(item.get("content"), list):
            for block in item["content"]:
                if (block or {}).get("type") == "output_text" and isinstance(block.get("annotations"), list):
                    for ann in block["annotations"]:
                        push((ann or {}).get("url") or (ann or {}).get("link"))
    if open_ or not client_config:
        return urls
    return [s["url"] for s in filter_official_citations(urls, client_config)]


def create_agent_stream_state(client_config=None, open_citations: bool = False) -> dict:
    return {"openCitations": open_citations, "accumulatedText": "", "citations": [], "completedOutput": None,
            "pendingDelta": "", "error": None, "clientConfig": client_config}


def parse_agent_sse_chunk(raw_line: str, state: dict) -> dict:
    if not raw_line.startswith("data:"):
        return state
    raw = raw_line[5:].strip()
    if not raw or raw == "[DONE]":
        return state
    try:
        payload = json.loads(raw)
    except ValueError:
        return state
    if not isinstance(payload, dict):
        return state
    if payload.get("error"):
        e = payload["error"]
        state["error"] = (e.get("message") if isinstance(e, dict) else None) or e
        return state
    event = payload.get("type") or payload.get("event") or ""
    if event == "response.output_text.delta" and payload.get("delta"):
        state["accumulatedText"] += payload["delta"]
        state["pendingDelta"] = payload["delta"]
        return state
    resp = payload.get("response") if isinstance(payload.get("response"), dict) else {}
    if event == "response.completed" or payload.get("status") == "completed":
        output = resp.get("output") or payload.get("output")
        if isinstance(output, list):
            state["completedOutput"] = output
            cites = extract_agent_citation_urls(output, state["clientConfig"], state["openCitations"])
            if cites:
                state["citations"] = cites
        if resp.get("output_text"):
            state["accumulatedText"] = resp["output_text"]
        return state
    if isinstance(payload.get("output"), list):
        state["completedOutput"] = payload["output"]
        cites = extract_agent_citation_urls(payload["output"], state["clientConfig"], state["openCitations"])
        if cites:
            state["citations"] = cites
        if payload.get("output_text"):
            state["accumulatedText"] = payload["output_text"]
    choice = (payload.get("choices") or [{}])[0] or {}
    delta = payload.get("delta") or (choice.get("delta") or {}).get("content") or (choice.get("message") or {}).get("content")
    if isinstance(delta, str) and delta:
        state["accumulatedText"] += delta
        state["pendingDelta"] = delta
    return state


def to_sonar_delta_frame(text_delta: str) -> dict:
    return {"choices": [{"delta": {"content": text_delta}}]}
