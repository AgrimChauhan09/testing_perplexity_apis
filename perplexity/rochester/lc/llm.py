"""LangChain chat models from the existing provider env (OpenAI-compatible endpoints: OpenAI, OpenRouter, Groq …)."""
from __future__ import annotations

from langchain_openai import ChatOpenAI

from ..shared.llm_provider_config import (open_ai_model_omits_temperature, resolve_rochester_synthesis_config,
                                          resolve_synthesis_fallback)
from ..util.jsre import replace


def _base_url(chat_url: str) -> str:
    return replace(str(chat_url or ""), r"\/chat\/completions\/?$", "", "i") or None


def _model(cfg: dict, temperature: float, max_tokens: int | None, streaming: bool) -> ChatOpenAI:
    kw = {"model": cfg["model"], "api_key": cfg["apiKey"], "base_url": _base_url(cfg["url"]), "streaming": streaming,
          "timeout": 60, "max_retries": 1, "stream_usage": True}
    if not open_ai_model_omits_temperature(cfg["url"], cfg["model"]):
        kw["temperature"] = temperature
    if max_tokens:
        kw["max_tokens"] = max_tokens
    return ChatOpenAI(**kw)


def synthesis_llm(temperature: float = 0.2, max_tokens: int | None = None, streaming: bool = True):
    """Writer model; falls back to LLM_SYNTHESIS_FALLBACK_* when that is configured."""
    primary = _model(resolve_rochester_synthesis_config(), temperature, max_tokens, streaming)
    fb = resolve_synthesis_fallback()
    return primary.with_fallbacks([_model(fb, temperature, max_tokens, streaming)]) if fb else primary


def classifier_llm():
    """Deterministic small calls (intent routing, query resolution)."""
    return _model(resolve_rochester_synthesis_config(), 0, None, False)


def call_chat_adapter(llm=None):
    """Adapter for ported modules that take `call_chat(payload) -> str` (OpenAI-style payload)."""
    base = llm or classifier_llm()

    async def call_chat(payload: dict) -> str:
        bound = base.bind(max_tokens=payload["max_tokens"]) if payload.get("max_tokens") else base
        msgs = [(m["role"] if m["role"] != "assistant" else "ai", m["content"]) for m in payload["messages"]]
        res = await bound.ainvoke(msgs)
        return str(res.content or "")

    return call_chat
