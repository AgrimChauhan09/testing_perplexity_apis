"""Records token usage + cost for every outbound LLM / search API call (port of server/usage/llmUsageTracker.js).

Patches httpx (which the OpenAI SDK / LangChain and every Rochester HTTP call use) once per process. Calls to known
providers (OpenAI, Perplexity, Serper, Groq, OpenRouter) are timed, their usage is read from the JSON body or the SSE
stream as the caller consumes it, and saved with the current turn's usage context. Other URLs pass through untouched.
Missing usage (aborted stream, provider without usage) is estimated at ~4 chars/token (usageSource "estimated")."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import secrets
import threading
import time
from urllib.parse import urlparse

import httpx

from .context import get_usage_context
from .pricing import compute_cost, find_rate, normalize_model_name
from .store import save_usage_call

log = logging.getLogger("rochester.usage")
_INSTALLED = False


def classify_llm_url(raw_url: str):
    try:
        u = urlparse(str(raw_url))
    except ValueError:
        return None
    host, p = (u.hostname or "").lower(), (u.path or "").lower()
    if host == "api.openai.com":
        for frag, ep in (("/chat/completions", "chat"), ("/responses", "responses"), ("/embeddings", "embeddings")):
            if frag in p:
                return {"provider": "openai", "endpoint": ep}
        return None
    if host == "api.perplexity.ai":
        if re.match(r"^/(v1/)?search/?$", p):
            return {"provider": "perplexity", "endpoint": "search"}
        if "/chat/completions" in p:
            return {"provider": "perplexity", "endpoint": "chat"}
        if "/agent" in p or "/responses" in p:
            return {"provider": "perplexity", "endpoint": "agent"}
        return None
    if host == "google.serper.dev":
        return {"provider": "serper", "endpoint": "search"}
    if host == "api.groq.com" and "/chat/completions" in p:
        return {"provider": "groq", "endpoint": "chat"}
    if host == "openrouter.ai" and "/chat/completions" in p:
        return {"provider": "openrouter", "endpoint": "chat"}
    return None


def _num(v) -> float:
    try:
        return float(v) if v is not None else 0
    except (TypeError, ValueError):
        return 0


def normalize_usage(usage):
    """OpenAI chat / Responses / Perplexity usage shapes → one shape."""
    if not isinstance(usage, dict):
        return None
    g = lambda d, k: (d or {}).get(k) if isinstance(d, dict) else None  # noqa: E731
    inp = _num(usage.get("prompt_tokens", usage.get("input_tokens")))
    out = _num(usage.get("completion_tokens", usage.get("output_tokens")))
    cached = _num(next((v for v in (g(usage.get("prompt_tokens_details"), "cached_tokens"), g(usage.get("input_tokens_details"), "cached_tokens"),
                                    g(usage.get("input_tokens_details"), "cache_read_input_tokens"), usage.get("cached_tokens")) if v is not None), 0))
    reasoning = _num(next((v for v in (g(usage.get("completion_tokens_details"), "reasoning_tokens"),
                                       g(usage.get("output_tokens_details"), "reasoning_tokens"), usage.get("reasoning_tokens")) if v is not None), 0))
    c = usage.get("cost")
    reported = None
    if isinstance(c, (int, float)):
        reported = {"total": c}
    elif isinstance(c, dict):
        reported = {"total": c.get("total_cost", c.get("total")), "input": c.get("input_tokens_cost", c.get("input_cost")),
                    "output": c.get("output_tokens_cost", c.get("output_cost")), "request": c.get("request_cost")}
    if not inp and not out and not reported:
        return None
    return {"inputTokens": int(inp), "outputTokens": int(out), "cachedTokens": int(min(cached, inp)), "reasoningTokens": int(reasoning),
            "searchContextSize": usage.get("search_context_size") or "", "reportedCost": reported}


def classify_call_purpose(kind: dict, payload) -> str:
    """Why a call was made, so the dashboard explains a turn's calls ("query rewrite" + "intent" + "answer")."""
    ep = kind["endpoint"]
    if ep == "search":
        return "web_search"
    if ep == "agent":
        return "deep_research"
    if ep == "embeddings":
        return "embedding"
    msgs = payload.get("messages") if isinstance(payload, dict) and isinstance(payload.get("messages"), list) else []
    system = " ".join(m.get("content") for m in msgs if isinstance(m, dict) and m.get("role") == "system" and isinstance(m.get("content"), str))
    if re.match(r"Rewrite the latest user question", system, re.I):
        return "query_rewrite"
    if re.match(r"You classify the LATEST user message|You route messages for the Advanced Energy", system, re.I):
        return "intent"
    if re.search(r"conversation-intelligence layer", system, re.I):
        return "orchestrator"
    if re.match(r"You format the final Rochester commerce answer", system, re.I):
        return "answer"
    return "answer" if isinstance(payload, dict) and payload.get("stream") else "helper"


def _text_of(obj: dict) -> str:
    ch = (obj.get("choices") or [{}])[0] if isinstance(obj.get("choices"), list) and obj.get("choices") else {}
    return str((ch.get("delta") or {}).get("content") or (ch.get("message") or {}).get("content") or ch.get("text")
               or (obj.get("delta") if isinstance(obj.get("delta"), str) else "") or obj.get("output_text") or "")


def _inspect(obj, acc: dict) -> None:
    if not isinstance(obj, dict):
        return
    usage = normalize_usage(obj.get("usage")) or normalize_usage((obj.get("response") or {}).get("usage") if isinstance(obj.get("response"), dict) else None)
    if usage:
        acc["usage"] = usage
    if _num(obj.get("credits")) > 0:  # Serper: 2 credits when num > 10
        acc["credits"] = _num(obj.get("credits"))
    resp = obj.get("response") if isinstance(obj.get("response"), dict) else {}
    model = obj.get("model") or resp.get("model")
    if model:
        acc["model"] = model
    acc["outputChars"] += len(_text_of(obj))
    for item in resp.get("output") or obj.get("output") or [] if isinstance(resp.get("output") or obj.get("output"), list) else []:
        t = str((item or {}).get("type") or "") if isinstance(item, dict) else ""
        if "search" in t:
            acc["toolCalls"]["web_search"] = acc["toolCalls"].get("web_search", 0) + 1
        if "fetch" in t:
            acc["toolCalls"]["fetch_url"] = acc["toolCalls"].get("fetch_url", 0) + 1


def _read_body(content_type: str, data: bytes, acc: dict) -> None:
    text = data.decode("utf-8", "replace")
    if "text/event-stream" in content_type:
        for line in text.split("\n"):
            if not line.startswith("data:"):
                continue
            raw = line[5:].strip()
            if raw and raw != "[DONE]":
                try:
                    _inspect(json.loads(raw), acc)
                except ValueError:
                    pass
    else:
        try:
            _inspect(json.loads(text), acc)
        except ValueError:
            acc["outputChars"] += len(text)


def _estimate_input_chars(payload) -> int:
    if not isinstance(payload, dict):
        return 0
    if isinstance(payload.get("messages"), list):
        return sum(len(m.get("content") if isinstance(m.get("content"), str) else json.dumps(m.get("content") or "")) for m in payload["messages"]
                   if isinstance(m, dict))
    if payload.get("input"):
        return len(payload["input"] if isinstance(payload["input"], str) else json.dumps(payload["input"]))
    return len(str(payload.get("query") or ""))


def _who() -> dict:
    ctx = get_usage_context()
    if not ctx:
        return {"turnId": None, "clientId": "system", "app": "system", "userId": "system", "userEmail": "", "sessionId": "", "searchMode": "",
                "route": "background"}
    ctx["calls"] = ctx.get("calls", 0) + 1
    return {k: ctx.get(k) or d for k, d in (("turnId", None), ("clientId", ""), ("app", ""), ("userId", "guest"), ("userEmail", ""),
                                            ("sessionId", ""), ("searchMode", ""), ("route", ""))}


async def record(kind: dict, payload, started_at: int, http_status: int, error, acc: dict | None, who: dict) -> dict:
    ep = kind["endpoint"]
    acc = acc or {}
    model = acc.get("model") or (payload or {}).get("model") or ("search-api" if ep == "search" else ((payload or {}).get("preset") or "agent") if ep == "agent" else "")
    if kind["provider"] == "perplexity" and ep == "search":
        model = "search-api"
    if kind["provider"] == "serper":
        model = "serper-search"
    usage = acc.get("usage")
    source = ("provider_cost" if usage.get("reportedCost") else "provider") if usage else "none"
    ok = not error and 200 <= http_status < 300
    if not usage and ok and ep != "search":
        usage = {"inputTokens": -(-_estimate_input_chars(payload) // 4), "outputTokens": -(-acc.get("outputChars", 0) // 4), "cachedTokens": 0,
                 "reasoningTokens": 0, "searchContextSize": "", "reportedCost": None}
        source = "estimated"
    usage = usage or {"inputTokens": 0, "outputTokens": 0, "cachedTokens": 0, "reasoningTokens": 0, "searchContextSize": "", "reportedCost": None}
    p = payload or {}
    scs = usage.get("searchContextSize") or (p.get("web_search_options") or {}).get("search_context_size") or p.get("search_context_size") or "low"
    pricing_model = "agent" if kind["provider"] == "perplexity" and ep == "agent" and not find_rate("perplexity", model) else model
    cost = (compute_cost(kind["provider"], pricing_model, usage["inputTokens"], usage["cachedTokens"], usage["outputTokens"], scs,
                         acc.get("credits") or 1, acc.get("toolCalls"), usage.get("reportedCost")) if ok else
            {"inputCostUsd": 0, "cachedCostUsd": 0, "outputCostUsd": 0, "requestFeeUsd": 0, "totalCostUsd": 0, "pricingKey": None, "costSource": "not_billed"})
    doc = {"id": f"call_{int(time.time() * 1000):x}_{secrets.token_hex(4)}", "ts": started_at, **who, "provider": kind["provider"], "endpoint": ep,
           "purpose": classify_call_purpose(kind, p), "model": normalize_model_name(model) or "unknown", "stream": bool(p.get("stream")),
           "inputTokens": usage["inputTokens"], "cachedTokens": usage["cachedTokens"], "outputTokens": usage["outputTokens"],
           "reasoningTokens": usage["reasoningTokens"], "totalTokens": usage["inputTokens"] + usage["outputTokens"],
           "searchContextSize": scs if kind["provider"] == "perplexity" else "", **cost, "usageSource": source,
           "latencyMs": int(time.time() * 1000) - started_at, "status": "success" if ok else "error", "httpStatus": http_status or 0,
           "error": str(error)[:300] if error else ""}
    await save_usage_call(doc)
    return doc


def _spawn(coro) -> None:
    try:
        loop = asyncio.get_running_loop()
        task = loop.create_task(coro)
        task.add_done_callback(lambda t: t.exception() and log.warning("[usage] record failed: %s", t.exception()))
    except RuntimeError:
        threading.Thread(target=asyncio.run, args=(coro,), daemon=True).start()


def _payload_of(request: httpx.Request):
    try:
        return json.loads(request.content or b"null")
    except Exception:  # noqa: BLE001 — unread / non-JSON body
        return None


def _tee_stream_class(mod):
    class _TeeStream(mod.AsyncByteStream):
        """Passes the provider's stream through unchanged and records usage once the caller finishes (or aborts) reading it."""

        def __init__(self, inner, on_done):
            self._inner, self._on_done, self._buf, self._done = inner, on_done, bytearray(), False

        async def __aiter__(self):
            try:
                async for chunk in self._inner:
                    self._buf.extend(chunk)
                    yield chunk
            finally:
                self._finish()

        async def aclose(self):
            self._finish()
            await self._inner.aclose()

        def _finish(self):
            if not self._done:
                self._done = True
                self._on_done(bytes(self._buf))

    return _TeeStream


def _patch(mod) -> None:
    """Wrap mod.AsyncClient.send (httpx, and httpx2 which the OpenAI SDK / LangChain use)."""
    orig_async = mod.AsyncClient.send
    tee = _tee_stream_class(mod)

    async def send(self, request, *args, **kwargs):
        kind = classify_llm_url(str(request.url))
        if not kind:
            return await orig_async(self, request, *args, **kwargs)
        who, payload, started = _who(), _payload_of(request), int(time.time() * 1000)
        try:
            res = await orig_async(self, request, *args, **kwargs)
        except Exception as err:
            _spawn(record(kind, payload, started, 0, "timeout" if "Timeout" in type(err).__name__ else err, None, who))
            raise
        if res.status_code >= 400:
            _spawn(record(kind, payload, started, res.status_code, f"HTTP {res.status_code}", None, who))
            return res
        ctype = res.headers.get("content-type", "")

        def done(data: bytes):
            acc = {"usage": None, "model": "", "outputChars": 0, "toolCalls": {}, "credits": 0}
            _read_body(ctype, data, acc)
            _spawn(record(kind, payload, started, res.status_code, "", acc, who))

        if kwargs.get("stream"):
            res.stream = tee(res.stream, done)
        else:
            done(res.content)
        return res

    mod.AsyncClient.send = send


def install_llm_usage_tracker() -> None:
    global _INSTALLED
    if _INSTALLED or re.match(r"^(0|false|off|no)$", str(os.environ.get("LLM_USAGE_TRACKING", "1")).strip(), re.I):
        return
    _INSTALLED = True
    _patch(httpx)
    try:
        import httpx2
        _patch(httpx2)
    except ImportError:
        pass
    log.info("[usage] LLM usage tracker installed")
