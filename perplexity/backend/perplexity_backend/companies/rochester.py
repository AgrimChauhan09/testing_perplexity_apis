"""Rochester chat turn over the LangGraph flow (Python replacement of rochesterChatHandler.js, in progress)."""
from __future__ import annotations

import json
import time
from typing import AsyncIterator

from rochester.env import load_env
from rochester.lc.graph import build_chat_graph
from rochester.node_platform.datasheet_view import map_citation_urls_for_browser

load_env()
CLIENT_ID = "rochester-electronics"
_graph = None


def _frame(obj) -> str:
    return f"data: {json.dumps(obj, ensure_ascii=False)}\n\n"


def _normalize_search_mode(mode) -> str:
    v = str(mode or "standard").strip().lower()
    if v in ("agent", "premium", "deep", "deep_research"):
        return "agent"
    if v in ("pro", "sonar", "basic"):
        return "pro"
    return "standard"


async def handle_chat(payload: dict) -> AsyncIterator[str]:
    """Yields SSE chunks in the same format the React client reads from Node."""
    global _graph
    _graph = _graph or build_chat_graph()
    t0 = time.monotonic()
    messages = [m for m in payload.get("messages") or [] if isinstance(m, dict)]
    question = next((str(m.get("content") or "") for m in reversed(messages) if m.get("role") == "user"), "").strip()
    mode = _normalize_search_mode(payload.get("search_mode") or payload.get("searchMode"))
    if not question:
        yield _frame({"error": "Missing user query"})
        yield "data: [DONE]\n\n"
        return
    final: dict = {}
    streamed = False
    try:
        # Like Node (holdClientStreamUntilFinalize): the writer's draft is validated and finalized
        # before anything reaches the client, so only the final answer is sent.
        async for item in _graph.astream({"question": question, "messages": messages}, stream_mode="values"):
            final = item
    except Exception as err:  # noqa: BLE001
        yield _frame({"error": str(err) or "Synthesis request failed"})
        yield "data: [DONE]\n\n"
        return
    answer = final.get("answer") or ""
    if final.get("pending"):
        answer = ("This question type is still being moved to the new Python backend "
                  f"(route: {final['pending']}). Please use the current site for now.")
    if not streamed and answer:
        yield _frame({"choices": [{"delta": {"content": answer}}]})
    cites = list(dict.fromkeys(r.get("url") for r in final.get("search_results") or [] if r.get("url")))[:3]
    meta = {"response_time_ms": int((time.monotonic() - t0) * 1000), "search_mode": mode}
    if cites:
        meta["citations"] = map_citation_urls_for_browser(cites, CLIENT_ID)
    if answer:
        meta["display_text"] = answer
    yield _frame(meta)
