"""Rochester chat turn as an SSE stream (port of server/chat/rochesterChatHandler.js).

Tiers:
  standard → Serper (rocelec.com) + live catalogue + LLM   (LangGraph, tier="standard")
  pro      → Milvus datasheet RAG + live catalogue + LLM   (LangGraph, tier="pro")
  agent    → Perplexity Agent API (Max), rocelec.com + model knowledge, no datasheets

Users / plans stay on the Node platform: when Rochester is not an open-plan client, the trusted
Node proxy forwards the caller's plan in `x-user-plan` (pro / max / free).
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from typing import AsyncIterator

import httpx

from ..answer.deterministic_answers import is_rochester_datasheet_turn, rochester_user_requested_official_sources
from ..answer.evidence_match import pick_best_datasheet_url
from ..core.pipeline_debug import is_rochester_pipeline_debug, log_rochester_pipeline, summarize_ui_messages
from ..node_platform.client_config import ROCHESTER_CLIENT_ID, build_agent_payload, filter_official_citations, source_snippet
from ..node_platform.datasheet_view import map_citation_urls_for_browser
from ..rag.pdf_scope import rochester_pdf_scope, rochester_spec_table_part
from ..shared.agent_stream import create_agent_stream_state, parse_agent_sse_chunk, to_sonar_delta_frame
from ..shared.grounded_answer_finalize import (datasheet_url_from_result, is_generic_application_url, is_unusable_source_url,
                                               rank_search_results_for_query, select_results_for_official_sources)
from ..shared.llm_provider_config import (read_env_var, resolve_llm_api_key, resolve_rochester_synthesis_config,
                                          resolve_serper_api_key, validate_chat_completions_url)
from ..shared.parametric_presentation import parametric_rag_citation_urls
from ..shared.related_questions import sanitize_related_questions, split_embedded_related_questions
from ..util.jsre import replace
from .synthesis_payload import grounded_prompt_for_client
from .tools import TOOL_MODES, company_tool_query

log = logging.getLogger("rochester.chat")
AGENT_UPSTREAM_TIMEOUT_S = 300.0
PRO_PLANS = {"pro", "max", "enterprise"}
MAX_PLANS = {"max", "enterprise"}


def _frame(obj) -> str:
    return f"data: {json.dumps(obj, ensure_ascii=False)}\n\n"


def normalize_search_mode(mode) -> str:
    v = str(mode or "standard").strip().lower()
    if v in ("agent", "premium", "deep", "deep_research"):
        return "agent"
    if v in ("pro", "sonar", "basic"):
        return "pro"
    return "standard"


def rochester_site_only(payload: dict, client_config: dict) -> None:
    """Max answers from rocelec.com and its own knowledge; a follow-up gets a focused answer."""
    if isinstance(payload.get("input"), str):
        payload["input"] = replace(payload["input"], r"answer it as a full Deep Search report using only official (.+?) documentation\.$",
                                   "answer only that question.", "m")
    tool = next((t for t in (payload.get("tools") or []) if (t or {}).get("type") == "web_search"), None)
    if tool and tool.get("filters"):
        tool["filters"]["search_domain_filter"] = list(client_config.get("domains") or [])


def with_rochester_prompt(payload: dict, client_config: dict, agent: bool = False) -> dict:
    prompt = grounded_prompt_for_client(client_config, agent=agent)
    if isinstance(payload.get("messages"), list):
        payload["messages"] = [{**m, "content": prompt} if i == 0 and (m or {}).get("role") == "system" else m for i, m in enumerate(payload["messages"])]
    if payload.get("instructions"):
        payload["instructions"] = prompt
    return payload


def agent_citations(urls, user_query: str, evidence=None) -> list[str]:
    ranked = [r["url"] for r in rank_search_results_for_query([{"url": u, "title": u} for u in urls], user_query)]
    return list(dict.fromkeys([*(e["url"] for e in (evidence or [])), *ranked]))[:10]


def citations_from_search_results(results, query: str, client_config: dict, topic_hint: str = "", parametric_research: bool = False) -> list[str]:
    if parametric_research:
        rag = parametric_rag_citation_urls(results)
        if rag:
            return rag
    ranked = select_results_for_official_sources(results, topic_hint=str(topic_hint or "").strip(), query=query)
    urls = [u for u in ((datasheet_url_from_result(r) or r.get("url") or r.get("link")) for r in ranked)
            if u and not is_generic_application_url(u) and not is_unusable_source_url(u)]
    company = [s["url"] for s in filter_official_citations(urls, client_config)]
    hint = str(topic_hint or "").strip()
    if hint:
        pdf = (pick_best_datasheet_url(results, hint) or {}).get("url")
        if pdf and pdf not in company:
            company.append(pdf)
    return list(dict.fromkeys(company))


async def _log_telemetry(identity: dict, query: str, response_time_ms: int, sources: list, answer: str) -> None:
    base = os.environ.get("NODE_PLATFORM_URL") or f"http://127.0.0.1:{os.environ.get('SERVER_PORT') or 3001}"
    try:
        async with httpx.AsyncClient(timeout=5) as c:
            await c.post(f"{base}/api/telemetry/log-query", json={**identity, "query": query, "fromCache": False, "similarityScore": 0,
                                                                    "responseTimeMs": response_time_ms, "sources": sources, "answer": answer})
    except Exception:  # noqa: BLE001 — telemetry is fire-and-forget
        pass


def _plan_error(search_mode: str, plan: str) -> dict | None:
    plan = str(plan or "").strip().lower()
    if search_mode == "pro" and plan not in PRO_PLANS:
        return {"error": "Pro search requires a Pro or Max subscription. Upgrade to unlock more sources and longer memory.", "code": "PRO_REQUIRED"}
    if search_mode == "agent" and plan not in MAX_PLANS:
        return {"error": "Deep Search (Max) requires a Max subscription. Pro includes Standard and Pro modes only.", "code": "MAX_REQUIRED"}
    return None


async def _progressive(text: str) -> AsyncIterator[str]:
    """Typing effect from the final text (Node writeProgressiveDeltas): what is shown never changes."""
    # Word by word, paced so a whole answer types out in ~1.5-6 s (about 400 chars/s), never cut mid-word.
    words = re.findall(r"\S+\s*|\s+", text)
    if not words:
        return
    tick = 0.03
    per_tick = max(1, round(len(words) / (min(6.0, max(1.5, len(text) / 400)) / tick)))
    for i in range(0, len(words), per_tick):
        yield _frame(to_sonar_delta_frame("".join(words[i:i + per_tick])))
        await asyncio.sleep(tick)


async def handle_rochester_chat(request_payload: dict, client_config: dict, user_plan: str = "") -> AsyncIterator[str]:
    """Async generator of SSE frames for one chat turn."""
    rp = dict(request_payload or {})
    if rp.get("tool_mode") in TOOL_MODES and isinstance(rp.get("messages"), list):
        last = next((m for m in reversed(rp["messages"]) if (m or {}).get("role") == "user"), None)
        follow_up = rp["tool_mode"] == "product_recommendation" and any((m or {}).get("role") == "assistant" for m in rp["messages"])
        # casual turns (greeting, thanks, small talk, "ok") stay as written so the conversational step answers them; a
        # follow-up ("what's the dropout of the first one?") is asked as written too, not as a new "Find …" search
        from ..intent.conversational_intent import classify_rochester_user_turn
        casual = bool(last) and (lambda t: bool(t.get("skipRetrieval") and t.get("reply")))(
            classify_rochester_user_turn(str(last.get("content") or ""), [m for m in rp["messages"] if m is not last]))
        if last and not follow_up and not casual:
            last["content"] = company_tool_query(rp["tool_mode"], last.get("content"), client_config)
            if rp["tool_mode"] != "product_recommendation":
                rp["messages"] = [last]
        rp["search_mode"] = "pro"
        log.info("[Rochester tool] %s → RAG: %s", rp["tool_mode"], str((last or {}).get("content") or "")[:160])

    identity = {"clientId": client_config.get("clientId")}
    if rp.get("session_id"):
        identity["sessionId"] = str(rp["session_id"])[:120]
    if rp.get("user_id"):
        identity["userId"] = str(rp["user_id"])[:200]
    messages = rp["messages"] if isinstance(rp.get("messages"), list) else []
    user_query = next((m.get("content") for m in reversed(messages) if (m or {}).get("role") == "user"), "") or ""
    search_mode = normalize_search_mode(rp.get("search_mode") or rp.get("searchMode"))
    start = time.monotonic()

    def ms() -> int:
        return int((time.monotonic() - start) * 1000)

    yield ": connected\n\n"

    open_clients = [s.strip() for s in str(os.environ.get("OPEN_PLAN_CLIENTS", ROCHESTER_CLIENT_ID)).split(",") if s.strip()]
    if client_config.get("clientId") not in open_clients and rp.get("tool_mode") not in TOOL_MODES:
        err = _plan_error(search_mode, user_plan)
        if err:
            yield _frame(err)
            yield "data: [DONE]\n\n"
            return

    selected_pdf = rp.get("datasheet") if rp.get("datasheet") is not None else rp.get("datasheetUrl")
    if search_mode != "agent" and (rochester_pdf_scope(user_query, selected_pdf) or rochester_spec_table_part(user_query)):
        from ..rag.datasheet_ask import answer_datasheet_rag
        try:
            result = await answer_datasheet_rag(user_query, 8, datasheet=selected_pdf)
        except Exception as err:  # noqa: BLE001
            log.error("[Rochester datasheet table] %s", err)
            yield _frame({"error": "Could not retrieve the requested datasheet evidence."})
            yield "data: [DONE]\n\n"
            return
        if result.get("synthesisError"):
            yield _frame({"error": result["synthesisError"]})
            yield "data: [DONE]\n\n"
            return
        cites = list(dict.fromkeys(s.get("url") for s in result.get("searchResults") or [] if s.get("url")))
        yield _frame(to_sonar_delta_frame(result.get("answer") or ""))
        yield _frame({"response_time_ms": ms(), "search_mode": search_mode, "citations": cites})
        yield "data: [DONE]\n\n"
        return

    if search_mode in ("pro", "standard"):
        from .pro_turn import restate_part_pointer_turn
        rp = restate_part_pointer_turn(rp)
        messages = rp["messages"] if isinstance(rp.get("messages"), list) else []
        user_query = next((m.get("content") for m in reversed(messages) if (m or {}).get("role") == "user"), "") or ""
        syn = resolve_rochester_synthesis_config()
        if search_mode == "pro" and not (syn.get("apiKey") and syn.get("url")):
            yield _frame({"error": "Set OPENAI_API_KEY and LLM_STANDARD_CHAT_URL=https://api.openai.com/v1/chat/completions (LLM_STANDARD_MODEL, e.g. gpt-4.1-mini) for Pro synthesis."})
            yield "data: [DONE]\n\n"
            return
        if search_mode == "standard":
            url_err = validate_chat_completions_url(syn.get("url"))
            if url_err or not syn.get("apiKey"):
                yield _frame({"error": url_err or "Set OPENAI_API_KEY and LLM_STANDARD_CHAT_URL for grounded answer synthesis."})
                yield "data: [DONE]\n\n"
                return
            if not resolve_serper_api_key():
                log.info("[Rochester standard] no SERPER_API_KEY: catalogue evidence only")
        if is_rochester_pipeline_debug():
            log_rochester_pipeline("DIRECTLINE_UI", {"tier": search_mode, "userQuery": user_query, "messageCount": len(messages),
                                                     "uiThread": summarize_ui_messages(messages, 12), "synthesisModel": syn.get("model"),
                                                     "synthesisUrl": syn.get("url")})
        from ..lc.graph import get_chat_graph
        queue: asyncio.Queue = asyncio.Queue()

        async def run():
            try:
                return await get_chat_graph().ainvoke({"question": user_query, "messages": messages[:-1] if messages and messages[-1].get("role") == "user" else messages,
                                                       "tier": search_mode})
            finally:
                await queue.put(None)

        task = asyncio.create_task(run())
        # Heartbeats while the graph runs (proxies must not time the stream out).
        while True:
            try:
                item = await asyncio.wait_for(queue.get(), timeout=15)
            except asyncio.TimeoutError:
                yield ": keepalive\n\n"
                continue
            if item is None:
                break
        try:
            state = task.result()
        except Exception as err:  # noqa: BLE001
            log.exception("[Rochester %s] graph failed", search_mode)
            yield _frame({"error": str(err) or "Answer generation failed"})
            yield "data: [DONE]\n\n"
            return
        text = str(state.get("answer") or "")
        split = split_embedded_related_questions(text)
        related = sanitize_related_questions(split["questions"]) if split["questions"] else []
        text = split["answerText"] if split["questions"] else text
        results = state.get("search_results") or []
        topic = state.get("topic_hint") or ""
        pf = state.get("part_finder_context")
        datasheet_turn = is_rochester_datasheet_turn(user_query, topic)
        if pf and results:
            cites = list(dict.fromkeys(r.get("url") for r in results if r.get("url")))[:12]
        elif datasheet_turn:
            pdf = pick_best_datasheet_url(results, topic)
            cites = [pdf["url"]] if pdf and pdf.get("url") else []
        elif rochester_user_requested_official_sources(user_query, topic) or state.get("rag_policy_turn"):
            cites = citations_from_search_results(results, user_query, client_config, "" if state.get("rag_policy_turn") else topic,
                                                  parametric_research=bool(state.get("parametric_context")))
        else:
            cites = []
        if cites:
            cites = map_citation_urls_for_browser(cites, client_config.get("clientId"))
        async for f in _progressive(text):
            yield f
        meta = {"response_time_ms": ms(), "search_mode": search_mode, "display_text": text}
        if cites:
            meta["citations"] = cites
        if related and not datasheet_turn:
            meta["related_questions"] = related
        yield _frame(meta)
        yield "data: [DONE]\n\n"
        if user_query and len(text.strip()) > 10:
            snippet = source_snippet(client_config) if search_mode == "pro" else None
            asyncio.create_task(_log_telemetry(identity, user_query, ms(), [{"title": u, "url": u, **({"snippet": snippet} if snippet else {})} for u in cites], text))
        return

    # ── Max: Perplexity Agent API, rocelec.com + model knowledge ─────────────
    agent_key = resolve_llm_api_key(read_env_var, None, "perplexity")
    if not agent_key:
        yield _frame({"error": "Deep research requires PERPLEXITY_API_KEY in .env."})
        yield "data: [DONE]\n\n"
        return
    upstream = with_rochester_prompt(build_agent_payload(rp, client_config), client_config, agent=True)
    evidence: list[dict] = []  # no datasheet evidence for Max
    rochester_site_only(upstream, client_config)

    def official(urls):
        return [s["url"] for s in filter_official_citations(urls, client_config)]

    state = create_agent_stream_state(client_config, open_citations=False)
    text, cites_stream = "", []
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(AGENT_UPSTREAM_TIMEOUT_S)) as client:
            async with client.stream("POST", "https://api.perplexity.ai/v1/agent", json=upstream,
                                     headers={"Authorization": f"Bearer {agent_key}", "Content-Type": "application/json"}) as res:
                log.info("[Agent timing] upstream headers %s", json.dumps({"clientId": client_config.get("clientId"), "preset": upstream.get("preset") or "",
                                                                            "status": res.status_code, "sinceRequestMs": ms()}))
                if res.status_code >= 400:
                    body = (await res.aread()).decode("utf-8", "replace")
                    yield _frame({"error": f"LLM agent API error ({res.status_code}): {body or res.reason_phrase}"})
                    yield "data: [DONE]\n\n"
                    return
                if "text/event-stream" not in (res.headers.get("content-type") or ""):
                    raw = (await res.aread()).decode("utf-8", "replace")
                    try:
                        parsed = json.loads(raw)
                        msg = next((i for i in (parsed.get("output") or []) if i.get("type") == "message"), {})
                        t = parsed.get("output_text") or ((msg.get("content") or [{}])[0] or {}).get("text") or ""
                        urls = [r.get("url") or r.get("link") for i in (parsed.get("output") or []) if i.get("type") == "search_results"
                                for r in (i.get("results") or []) if r.get("url") or r.get("link")]
                        if t:
                            yield _frame(to_sonar_delta_frame(t))
                        yield _frame({"response_time_ms": max(100, ms()), "search_mode": "agent", "citations": official(urls)})
                    except ValueError:
                        yield f"data: {raw}\n\n"
                    yield "data: [DONE]\n\n"
                    return
                async for line in res.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    raw = line[5:].strip()
                    if not raw or raw == "[DONE]":
                        continue
                    parse_agent_sse_chunk(line, state)
                    if state["error"]:
                        yield _frame({"error": state["error"]})
                        state["error"] = None
                        continue
                    if state["pendingDelta"]:
                        text = state["accumulatedText"]
                        yield _frame(to_sonar_delta_frame(state["pendingDelta"]))
                        state["pendingDelta"] = ""
                    if state["citations"]:
                        cites_stream = state["citations"]
    except httpx.TimeoutException:
        yield _frame({"error": "Deep research timed out — please retry with a narrower question."})
        yield "data: [DONE]\n\n"
        return
    except httpx.HTTPError as err:
        yield _frame({"error": str(err) or "LLM API request failed"})
        yield "data: [DONE]\n\n"
        return
    text = state["accumulatedText"] or text
    if state["citations"]:
        cites_stream = state["citations"]
    rt = max(100, ms())
    related = []
    if text:
        sp = split_embedded_related_questions(text)
        if sp["questions"]:
            related = sanitize_related_questions(sp["questions"])
    cites = agent_citations(official(cites_stream), user_query, evidence)
    meta = {"response_time_ms": rt, "search_mode": "agent", "related_questions": related}
    if cites:
        meta["citations"] = cites
    yield _frame(meta)
    if user_query and len(text.strip()) > 10:
        asyncio.create_task(_log_telemetry(identity, user_query, rt, [{"title": u, "url": u, "snippet": source_snippet(client_config)}
                                                                      for u in official(cites_stream)], text))
