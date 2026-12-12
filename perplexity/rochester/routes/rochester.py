"""Rochester HTTP routes (port of server/routes/rochesterRoutes.js + the chat entry of rochesterChatHandler.js).

  POST /api/perplexity/chat                  chat turn (SSE), client_id rochester-electronics
  GET  /api/admin/rochester/index/stats      smart-index stats (admin)
  POST /api/admin/rochester/index/sync       sitemap discovery + LWR refresh batch (admin)
  POST /api/rochester/datasheet-rag/search   datasheet RAG search (client secret)
  POST /api/rochester/datasheet-rag/ask      datasheet RAG answer (client secret)
  POST /api/rochester/market-rows            Rochester rows for the market-pricing widget (internal)

Admin auth (JWT users) stays on the Node platform: admin and internal routes need the shared
ROCHESTER_PY_INTERNAL_TOKEN that only the Node proxy sends, after its own adminAuthMiddleware.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
import os

from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

from ..catalog.crawl_index import get_rochester_index_stats
from ..catalog.index_maintenance import run_rochester_index_maintenance
from ..chat.handler import handle_rochester_chat, normalize_search_mode
from ..usage.context import new_turn_context, set_usage_context
from ..usage.store import save_usage_turn
from ..commerce.market_rows import apply_rochester_market_rows, rochester_own_listing
from ..node_platform.client_config import assert_client_secret, get_client_config
from ..rag.datasheet_ask import answer_datasheet_rag, search_datasheet_rag

log = logging.getLogger("rochester.routes")
router = APIRouter()
ROCHESTER = "rochester-electronics"


def check_internal(token: str | None) -> None:
    expected = os.environ.get("ROCHESTER_PY_INTERNAL_TOKEN", "")
    if not expected or token != expected:
        raise HTTPException(status_code=401, detail="unauthorized")


async def _body(request: Request) -> dict:
    try:
        b = await request.json()
    except Exception:  # noqa: BLE001
        return {}
    return b if isinstance(b, dict) else {}


def _top_k(body: dict) -> int:
    try:
        return int(float(body.get("topK") or body.get("top_k") or os.environ.get("RAG_TOP_K") or 8))
    except (TypeError, ValueError):
        return 8


def _client_secret_ok(request: Request, body: dict) -> bool:
    secret = request.headers.get("x-client-secret") or request.headers.get("x-rochester-client-secret") or body.get("client_secret")
    try:
        assert_client_secret(get_client_config(ROCHESTER), secret)
        return True
    except PermissionError:
        return False


async def _usage_turn(frames, body: dict, user: dict | None):
    """Turn lifecycle (port of server/usage/usageTurn.js): every upstream call of this turn is tagged with the turn,
    and the turn row (query, response time, status, call count) is stored when the stream ends."""
    ctx = new_turn_context(user)
    msgs = body.get("messages") if isinstance(body.get("messages"), list) else []
    ctx["query"] = str(next((m.get("content") for m in reversed(msgs) if (m or {}).get("role") == "user"), "") or "")[:500]
    ctx["searchMode"] = normalize_search_mode(body.get("search_mode") or body.get("searchMode"))
    ctx["route"] = "/api/perplexity/chat"
    token = set_usage_context(ctx)
    try:
        async for frame in frames:
            if not ctx["errorSeen"] and str(frame).startswith('data: {"error"'):
                ctx["errorSeen"] = True
            yield frame
    finally:
        set_usage_context(None)
        del token
        if ctx["query"] or ctx["calls"]:
            turn = {k: ctx[k] for k in ("turnId", "clientId", "app", "userId", "userEmail", "sessionId", "searchMode", "query", "route")}
            turn.update({"ts": ctx["startedAt"], "responseTimeMs": int(time.time() * 1000) - ctx["startedAt"],
                         "status": "error" if ctx["errorSeen"] else "success", "llmCalls": ctx["calls"]})
            asyncio.get_running_loop().create_task(save_usage_turn(turn))


_SECRET_ERROR = {"error": "Invalid client secret. Send header x-client-secret (ROCHESTER_CLIENT_SECRET from .env)."}


@router.post("/api/perplexity/chat")
async def chat(request: Request, x_user_plan: str | None = Header(default=None), x_internal_token: str | None = Header(default=None),
               x_usage_user: str | None = Header(default=None)):
    body = await _body(request)
    cfg = get_client_config(body.get("client_id") or ROCHESTER)
    # The plan and user headers are trusted only from the Node proxy (it resolves users / plans).
    trusted = bool(x_internal_token and x_internal_token == os.environ.get("ROCHESTER_PY_INTERNAL_TOKEN"))
    plan = x_user_plan if trusted else ""
    user = None
    if trusted and x_usage_user:
        try:
            user = json.loads(x_usage_user)
        except ValueError:
            user = None
    return StreamingResponse(_usage_turn(handle_rochester_chat(body, cfg, plan or ""), body, user), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache, no-transform", "Connection": "keep-alive", "X-Accel-Buffering": "no"})


@router.get("/api/admin/rochester/index/stats")
async def index_stats(x_internal_token: str | None = Header(default=None)):
    check_internal(x_internal_token)
    try:
        return get_rochester_index_stats()
    except Exception as err:  # noqa: BLE001
        log.error("Rochester index stats error: %s", err)
        return JSONResponse({"error": "Failed to read Rochester index stats"}, status_code=500)


@router.post("/api/admin/rochester/index/sync")
async def index_sync(request: Request, x_internal_token: str | None = Header(default=None)):
    check_internal(x_internal_token)
    body = await _body(request)
    try:
        try:
            max_urls = int(float(body.get("maxSitemapUrls") or 0)) or 2500
        except (TypeError, ValueError):
            max_urls = 2500
        result = await run_rochester_index_maintenance(max_sitemap_urls=max_urls, refresh_volatile_pages=bool(body.get("refreshVolatilePages")),
                                                       sample_product_ids=body.get("sampleProductIds") if isinstance(body.get("sampleProductIds"), list) else [])
        return {"message": "Rochester index sync completed", "result": result}
    except Exception as err:  # noqa: BLE001
        log.error("Rochester index sync error: %s", err)
        return JSONResponse({"error": "Failed to sync Rochester index"}, status_code=500)


@router.post("/api/rochester/datasheet-rag/search")
async def rag_search(request: Request):
    body = await _body(request)
    if not _client_secret_ok(request, body):
        return JSONResponse(_SECRET_ERROR, status_code=401)
    query = str(body.get("query") or "").strip()
    if not query:
        return JSONResponse({"error": "query is required"}, status_code=400)
    try:
        ds = body.get("datasheet") if body.get("datasheet") is not None else body.get("datasheetUrl")
        return await search_datasheet_rag(query, _top_k(body), ds)
    except Exception as err:  # noqa: BLE001
        log.exception("[rochester/datasheet-rag/search]")
        return JSONResponse({"error": str(err) or "Search failed"}, status_code=500)


@router.post("/api/rochester/datasheet-rag/ask")
async def rag_ask(request: Request):
    body = await _body(request)
    if not _client_secret_ok(request, body):
        return JSONResponse(_SECRET_ERROR, status_code=401)
    query = str(body.get("query") or "").strip()
    if not query:
        return JSONResponse({"error": "query is required"}, status_code=400)
    try:
        ds = body.get("datasheet") if body.get("datasheet") is not None else body.get("datasheetUrl")
        return await answer_datasheet_rag(query, _top_k(body), datasheet=ds, messages=body.get("messages") if isinstance(body.get("messages"), list) else [],
                                          is_follow_up=bool(body.get("isFollowUp")), topic_hint=body.get("topicHint") or "")
    except Exception as err:  # noqa: BLE001
        log.exception("[rochester/datasheet-rag/ask]")
        return JSONResponse({"error": str(err) or "Ask failed"}, status_code=500)


@router.post("/api/rochester/market-rows")
async def market_rows(request: Request, x_internal_token: str | None = Header(default=None)):
    """Node's market-pricing tool sends its distributor result; Rochester's own rows go in front."""
    check_internal(x_internal_token)
    body = await _body(request)
    part = str(body.get("partNumber") or "").strip()
    result = body.get("result") if isinstance(body.get("result"), dict) else {}
    if not part:
        return JSONResponse({"error": "partNumber is required"}, status_code=400)
    return apply_rochester_market_rows(result, await rochester_own_listing(part), part)
