"""Verbose Rochester pipeline tracing (port of server/core/rochesterPipelineDebug.js).
Enable with ROCHESTER_PIPELINE_DEBUG=1."""
from __future__ import annotations

import logging
import os

from ..util.js import js_json
from ..util.jsre import replace

PREFIX = "[Rochester pipeline]"
log = logging.getLogger("rochester.pipeline")


def is_rochester_pipeline_debug(env=None) -> bool:
    env = env if env is not None else os.environ
    v = str(env.get("ROCHESTER_PIPELINE_DEBUG") or env.get("DEBUG_ROCHESTER_PIPELINE") or "").strip().lower()
    return v in ("1", "true", "yes", "on")


def _preview(text="", max_=320) -> str:
    return replace(str(text or ""), r"\s+", " ", "g").strip()[:max_]


def summarize_ui_messages(messages=None, tail: int = 8) -> list[dict]:
    lst = messages if isinstance(messages, list) else []
    last = lst[-tail:]
    return [{"index": len(lst) - len(last) + i, "role": (m or {}).get("role"), "chars": len(str((m or {}).get("content") or "")),
             "preview": _preview((m or {}).get("content"), 400)} for i, m in enumerate(last)]


def summarize_evidence_rows(rows=None, limit: int = 15) -> list[dict]:
    return [{"rank": i + 1, "title": _preview(r.get("title") or r.get("listProductMpn"), 100),
             "mpn": str(r.get("listProductMpn") or "").strip() or None, "url": _preview(r.get("url") or r.get("link"), 140),
             "sourceType": r.get("sourceType") or ("catalog" if r.get("officialCatalogRecord") else None),
             "snippetPreview": _preview(r.get("snippet"), 220)} for i, r in enumerate((rows if isinstance(rows, list) else [])[:limit])]


def summarize_open_router_payload(payload=None, meta=None) -> dict:
    payload, meta = payload or {}, meta or {}
    messages = payload.get("messages") if isinstance(payload.get("messages"), list) else []
    return {
        "synthesisUrl": replace(str(meta["synthesisUrl"]), r"\/chat\/completions.*$", "/…/chat/completions", "i") if meta.get("synthesisUrl") else None,
        "model": payload.get("model"), "max_tokens": payload.get("max_tokens"), "stream": payload.get("stream"),
        "temperature": payload.get("temperature"), "messageCount": len(messages),
        "messages": [{"index": i, "role": m.get("role"), "chars": len(str(m.get("content") or "")),
                      "preview": _preview(m.get("content"), meta.get("messagePreviewChars", 360))} for i, m in enumerate(messages)],
        "searchBlockChars": meta.get("searchBlockChars") or 0,
        "searchBlockPreview": _preview(meta.get("searchBlockPreview") or meta.get("searchBlock"), 500),
        "deterministicAnswer": _preview(meta["deterministicAnswer"], 400) if meta.get("deterministicAnswer") else None,
    }


def log_rochester_pipeline(stage: str = "", data=None) -> None:
    if not is_rochester_pipeline_debug():
        return
    payload = js_json(data) if isinstance(data, (dict, list)) else str(data)
    log.info("%s %s %s", PREFIX, stage, payload)


def summarize_rochester_request_routing(meta=None) -> dict:
    meta = meta or {}
    return {
        "correlationId": meta.get("correlationId") or None, "conversationId": meta.get("conversationId") or None,
        "userIntent": meta.get("userIntent") or meta.get("turnId") or None, "intentReason": meta.get("intentReason") or None,
        "activeMpn": meta.get("activeMpn") or None, "followUp": meta.get("isFollowUp"), "narrowFollowUp": meta.get("isNarrowFollowUp"),
        "commerceClass": meta.get("commerceClass"), "responseMode": meta.get("turnId") or meta.get("responseMode"),
        "tools": meta.get("tools"), "instructionBlocks": meta.get("instructionBlocks"),
        "constraintsIncluded": meta.get("includesConversationConstraints"), "promptBlockIncluded": meta.get("includesPromptBlock"),
        "historyMessages": meta.get("historyMessageCount"), "ragMode": meta.get("datasheetRagMode"),
        "ragFallback": meta.get("ragPerplexityFallbackTurn"), "retrievalCounts": meta.get("retrievalCounts"),
        "evidenceMpns": meta.get("evidenceMpns"), "model": meta.get("model"), "status": meta.get("status"), "error": meta.get("error"),
    }
