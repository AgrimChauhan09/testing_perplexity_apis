"""Per-request retrieval mode (port of server/rag/rochesterRetrievalModeContext.js).
AsyncLocalStorage → contextvars: the Standard-tier flag follows the request's task tree."""
from __future__ import annotations

import contextvars
import json
import logging

ROCHESTER_RETRIEVAL_WEB = "web"
ROCHESTER_RETRIEVAL_MILVUS = "milvus_rag"
_web_only: contextvars.ContextVar[bool] = contextvars.ContextVar("rochester_web_only", default=False)
log = logging.getLogger("rochester.rag")


def enter_rochester_web_only_tier() -> None:
    _web_only.set(True)


def is_rochester_web_only_tier() -> bool:
    return bool(_web_only.get())


def normalize_rochester_retrieval_mode(mode) -> str:
    m = str("" if mode is None else mode).strip().lower()
    if m in ("milvus", "milvus_rag", "zilliz", "vector", "vectordb", "datasheet_rag", "datasheet", "hybrid"):
        return ROCHESTER_RETRIEVAL_MILVUS
    return ""


def resolve_rochester_retrieval_mode(request_override="") -> str:
    if is_rochester_web_only_tier():
        return ROCHESTER_RETRIEVAL_WEB
    return normalize_rochester_retrieval_mode(request_override) or ROCHESTER_RETRIEVAL_MILVUS


def _first_defined(d: dict, *keys):
    for k in keys:
        if d.get(k) is not None:
            return d[k]
    return None


def rochester_retrieval_mode_from_request(payload: dict | None = None) -> str:
    return normalize_rochester_retrieval_mode(_first_defined(payload or {}, "rochester_retrieval_mode", "rochesterRetrievalMode", "retrieval_mode", "retrievalMode"))


def resolve_rochester_retrieval_mode_from_request(payload: dict | None = None) -> str:
    return resolve_rochester_retrieval_mode(rochester_retrieval_mode_from_request(payload))


def effective_rochester_retrieval_mode(options: dict | None = None) -> str:
    return resolve_rochester_retrieval_mode(_first_defined(options or {}, "retrievalModeOverride", "rochesterRetrievalMode", "retrieval_mode"))


def is_milvus_rochester_retrieval_mode(mode) -> bool:
    return resolve_rochester_retrieval_mode(mode) == ROCHESTER_RETRIEVAL_MILVUS


def log_rochester_retrieval_mode_choice(ctx: dict | None = None) -> None:
    ctx = ctx or {}
    log.info("[Rochester RAG] %s", json.dumps({
        "retrieval_mode": resolve_rochester_retrieval_mode_from_request(ctx.get("requestPayload") or {}),
        "client_override": rochester_retrieval_mode_from_request(ctx.get("requestPayload") or {}) or None,
        "env_default": ROCHESTER_RETRIEVAL_MILVUS, "clientId": ctx.get("clientId") or "",
        "sessionId": str(ctx.get("sessionId") or "")[:120], "query": str(ctx.get("userQuery") or "")[:160]}))
