"""Rochester Python service (FastAPI).

Run (from perplexity/):
    python -m uvicorn rochester.main:app --host 0.0.0.0 --port 8090

The Node platform (server/rochesterProxy.js) keeps users / plans / sessions and proxies Rochester turns here;
usage & cost of every LLM / search call is recorded here (usage/)
(chat SSE, datasheet-RAG API, admin index routes, market rows) — see routes/rochester.py.
"""
from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager

from fastapi import FastAPI, Header, HTTPException

from .embeddings.onnx_embedder import milvus_embedder, v2_embedding_label
from .env import load_env
from .milvus.zilliz_client import ZillizClient, load_milvus_config
from .routes.rochester import router as rochester_router
from .usage.tracker import install_llm_usage_tracker

load_env()
install_llm_usage_tracker()  # usage & cost rows for every LLM / search call (usage/tracker.py)
logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"))
log = logging.getLogger("rochester")

CLIENT_ID = "rochester-electronics"
_milvus: ZillizClient | None = None


def milvus_client() -> ZillizClient:
    global _milvus
    if _milvus is None:
        _milvus = ZillizClient(load_milvus_config(target="rochester"))
    return _milvus


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if os.environ.get("ROCHESTER_PY_WARMUP", "1") not in ("0", "false", "off"):
        try:
            milvus_embedder().embed_query_sync("warm up")
            log.info("embedder warm: %s", v2_embedding_label())
        except Exception as err:  # noqa: BLE001 — warm-up is best effort
            log.warning("embedder warm-up failed: %s", err)
    yield
    if _milvus is not None:
        await _milvus.aclose()


app = FastAPI(title="Rochester assistant (Python)", lifespan=lifespan)
app.include_router(rochester_router)


def _check_internal(token: str | None) -> None:
    """Diagnostic routes need ROCHESTER_PY_INTERNAL_TOKEN (shared secret with the Node proxy)."""
    expected = os.environ.get("ROCHESTER_PY_INTERNAL_TOKEN", "")
    if not expected or token != expected:
        raise HTTPException(status_code=401, detail="unauthorized")


@app.get("/health")
async def health():
    return {"ok": True, "clientId": CLIENT_ID, "embedding": v2_embedding_label()}


@app.get("/internal/milvus")
async def milvus_status(x_internal_token: str | None = Header(default=None)):
    _check_internal(x_internal_token)
    client = milvus_client()
    stats = {c: await client.stats(c) for c in client.cfg.collections}
    return {"target": client.cfg.target, "collections": stats}
