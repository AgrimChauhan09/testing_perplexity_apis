"""Rate card (USD) and cost of one upstream call (port of server/usage/pricing.js).
Token prices are per 1M tokens; request and tool fees are per single request.
Override without code changes: LLM_PRICING_OVERRIDES='{"openai:gpt-4.1-mini":{"input":0.4,"cachedInput":0.1,"output":1.6}}'"""
from __future__ import annotations

import json
import logging
import math
import os
import re

log = logging.getLogger("rochester.usage")
PRICING_VERIFIED_AT = "2026-11-18"
_FEE = lambda lo, me, hi: {"low": lo, "medium": me, "high": hi}  # noqa: E731
BASE_RATES = {
    "openai:gpt-4.1-mini": {"input": 0.4, "cachedInput": 0.1, "output": 1.6},
    "openai:gpt-4.1-nano": {"input": 0.1, "cachedInput": 0.025, "output": 0.4},
    "openai:gpt-4.1": {"input": 2.0, "cachedInput": 0.5, "output": 8.0},
    "openai:gpt-4o-mini": {"input": 0.15, "cachedInput": 0.075, "output": 0.6},
    "openai:gpt-4o": {"input": 2.5, "cachedInput": 1.25, "output": 10.0},
    "openai:gpt-5-nano": {"input": 0.05, "cachedInput": 0.005, "output": 0.4},
    "openai:gpt-5-mini": {"input": 0.25, "cachedInput": 0.025, "output": 2.0},
    "openai:gpt-5": {"input": 1.25, "cachedInput": 0.125, "output": 10.0},
    "perplexity:sonar-reasoning-pro": {"input": 2.0, "output": 8.0, "requestFee": _FEE(0.006, 0.01, 0.014)},
    "perplexity:sonar-pro": {"input": 3.0, "output": 15.0, "requestFee": _FEE(0.006, 0.01, 0.014)},
    "perplexity:sonar-deep-research": {"input": 2.0, "output": 8.0, "requestFee": _FEE(0.005, 0.005, 0.005)},
    "perplexity:sonar": {"input": 1.0, "output": 1.0, "requestFee": _FEE(0.005, 0.008, 0.012)},
    "perplexity:search-api": {"input": 0, "output": 0, "requestFee": _FEE(0.005, 0.005, 0.005)},
    "perplexity:agent": {"input": 0.25, "cachedInput": 0.0625, "output": 2.5, "toolFees": {"web_search": 0.0025, "fetch_url": 0.0005}},
    "perplexity:perplexity/sonar": {"input": 0.25, "cachedInput": 0.0625, "output": 2.5},
    "serper:serper-search": {"input": 0, "output": 0, "requestFee": _FEE(0.001, 0.001, 0.001)},
    "groq:openai/gpt-oss-120b": {"input": 0.15, "cachedInput": 0.075, "output": 0.6},
    "groq:openai/gpt-oss-20b": {"input": 0.075, "cachedInput": 0.0375, "output": 0.3},
    "groq:llama-3.3-70b-versatile": {"input": 0.59, "output": 0.79},
    "groq:llama-3.1-8b-instant": {"input": 0.05, "output": 0.08},
}
_cached: dict | None = None


def rate_card() -> dict:
    global _cached
    if _cached is None:
        try:
            overrides = json.loads(os.environ.get("LLM_PRICING_OVERRIDES") or "{}") or {}
        except ValueError:
            log.warning("[usage] LLM_PRICING_OVERRIDES is not valid JSON; using built-in rates.")
            overrides = {}
        _cached = {**BASE_RATES, **overrides}
    return _cached


def normalize_model_name(model: str = "") -> str:
    """"gpt-4.1-mini-2025-04-14" → "gpt-4.1-mini"."""
    m = str(model or "").strip().lower()
    return re.sub(r"-\d{8}$", "", re.sub(r"-\d{4}-\d{2}-\d{2}$", "", m))


def find_rate(provider: str, model: str):
    p, m = str(provider or "").lower(), normalize_model_name(model)
    best, best_len = None, -1
    for key, rate in rate_card().items():
        kp, _, km = key.partition(":")
        if kp == p and (m == km or m.startswith(km)) and len(km) > best_len:
            best, best_len = {"key": key, **rate}, len(km)
    return best


def _r(n: float) -> float:
    return round(n * 1e8) / 1e8


def _fin(v) -> float | None:
    try:
        f = float(v)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def compute_cost(provider, model, input_tokens=0, cached_tokens=0, output_tokens=0, search_context_size="", request_count=1,
                 tool_calls=None, reported_cost=None) -> dict:
    """Provider-reported cost (Perplexity usage.cost) wins over the rate card."""
    rate = find_rate(provider, model)
    uncached = max(0, input_tokens - cached_tokens)
    inp = cac = out = req = 0.0
    if rate:
        inp = uncached * (rate.get("input") or 0) / 1e6
        cac = cached_tokens * (rate.get("cachedInput", rate.get("input")) or 0) / 1e6
        out = output_tokens * (rate.get("output") or 0) / 1e6
        if rate.get("requestFee"):
            size = search_context_size if search_context_size in ("low", "medium", "high") else "low"
            req = (rate["requestFee"].get(size) or 0) * request_count
        for tool, n in (tool_calls or {}).items() if rate.get("toolFees") else ():
            req += (rate["toolFees"].get(tool) or 0) * (_fin(n) or 0)
    source = "rate_card" if rate else "unpriced"
    total = _fin((reported_cost or {}).get("total"))
    if total and total > 0:
        ri, ro, rr = (_fin(reported_cost.get(k)) for k in ("input", "output", "request"))
        if ri is not None:
            inp = ri
        if ro is not None:
            out = ro
        if rr is not None:
            req = rr
        if ri is not None or ro is not None:
            cac = max(0.0, total - inp - out - req)
        else:
            ours = inp + cac + out + req
            k = total / ours if ours > 0 else 0
            if k:
                inp, cac, out, req = inp * k, cac * k, out * k, req * k
            else:
                req = total
        source = "provider_reported"
    return {"inputCostUsd": _r(inp), "cachedCostUsd": _r(cac), "outputCostUsd": _r(out), "requestFeeUsd": _r(req),
            "totalCostUsd": _r(inp + cac + out + req), "pricingKey": (rate or {}).get("key"), "costSource": source}
