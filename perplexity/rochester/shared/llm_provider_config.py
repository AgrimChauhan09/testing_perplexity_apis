"""Resolve LLM upstream settings from env (port of server/shared/llmProviderConfig.js).
`read` replaces readEnvVar (default: trimmed os.environ lookup); `initial` replaces initialEnv."""
from __future__ import annotations

import json
import os
from typing import Callable
from urllib.parse import urlparse

from ..util.js import parse_int
from ..util.jsre import replace, test

OPENAI_KEY_ENV_KEYS = ["OPENROUTER_API_KEY", "SUPERDEV_API_KEY", "LLM_API_KEY", "VITE_OPENROUTER_API_KEY", "VITE_SUPERDEV_API_KEY", "VITE_LLM_API_KEY"]
ROCHESTER_SYNTHESIS_KEY_ENV_KEYS = ["OPENAI_API_KEY", "LLM_API_KEY", "SUPERDEV_API_KEY", "OPENROUTER_API_KEY", "VITE_LLM_API_KEY"]
ROCHESTER_SYNTHESIS_MODEL = "gpt-4.1-mini"
ROCHESTER_SYNTHESIS_CHAT_URL = "https://api.openai.com/v1"
PERPLEXITY_KEY_ENV_KEYS = ["VITE_PERPLEXITY_API_KEY", "PERPLEXITY_API_KEY"]


def read_env_var(key: str) -> str:
    return str(os.environ.get(key) or "").strip()


Read = Callable[[str], str]


def _first_env(read: Read, keys, initial=None) -> str:
    initial = initial or {}
    for k in keys:
        v = read(k)
        if v:
            return v
        iv = initial.get(k)
        if iv and str(iv).strip():
            return str(iv).strip()
    return ""


def _pick(read: Read, initial, *keys, default: str = "") -> str:
    initial = initial or {}
    for k in keys:
        v = read(k) or initial.get(k)
        if v:
            return v
    return default


def resolve_llm_provider(read: Read = read_env_var, initial=None) -> str:
    raw = _pick(read, initial, "LLM_PROVIDER") or os.environ.get("LLM_PROVIDER") or ""
    return "perplexity" if str(raw).strip().lower() in ("perplexity", "pplx") else "openai"


def resolve_llm_api_key(read: Read = read_env_var, initial=None, provider: str = "openai") -> str:
    return _first_env(read, PERPLEXITY_KEY_ENV_KEYS if provider == "perplexity" else OPENAI_KEY_ENV_KEYS, initial)


def resolve_standard_model(read: Read = read_env_var, initial=None, client_id: str = "") -> str:
    return _pick(read, initial, "LLM_STANDARD_MODEL", "LLM_MODEL") or ROCHESTER_SYNTHESIS_MODEL


def normalize_open_ai_chat_completions_url(url: str = "") -> str:
    t = str(url or "").strip()
    if not t:
        return ""
    if test(r"\/chat\/completions\/?$", t, "i"):
        return replace(t, r"\/+$", "")
    base = replace(t, r"\/+$", "")
    if test(r"\/v1$", base, "i") or test(r"\/openai\/v1$", base, "i"):
        return f"{base}/chat/completions"
    return t


def resolve_standard_chat_url(read: Read = read_env_var, initial=None) -> str:
    return normalize_open_ai_chat_completions_url(_pick(read, initial, "LLM_STANDARD_CHAT_URL", "LLM_CHAT_URL"))


def resolve_rochester_synthesis_config(read: Read = read_env_var, initial=None) -> dict:
    return {"url": resolve_standard_chat_url(read, initial) or normalize_open_ai_chat_completions_url(ROCHESTER_SYNTHESIS_CHAT_URL),
            "apiKey": _first_env(read, ROCHESTER_SYNTHESIS_KEY_ENV_KEYS, initial),
            "model": _pick(read, initial, "LLM_STANDARD_MODEL") or ROCHESTER_SYNTHESIS_MODEL}


def resolve_synthesis_fallback(read: Read = read_env_var, initial=None):
    api_key = _first_env(read, ["LLM_SYNTHESIS_FALLBACK_API_KEY", "LLM_FALLBACK_API_KEY"], initial)
    if not api_key:
        return None
    url = normalize_open_ai_chat_completions_url(_pick(read, initial, "LLM_SYNTHESIS_FALLBACK_CHAT_URL") or ROCHESTER_SYNTHESIS_CHAT_URL)
    if test(r"groq\.com", url, "i"):
        return None
    return {"url": url, "apiKey": api_key, "model": _pick(read, initial, "LLM_SYNTHESIS_FALLBACK_MODEL") or resolve_standard_model(read, initial)}


def is_open_router_billing_error(status: int = 0, body_text: str = "") -> bool:
    return status == 402 or test(r"insufficient credits|never purchased credits|openrouter_credits", str(body_text or ""), "i")


def format_synthesis_http_error(status: int = 0, body_text: str = "") -> str:
    if is_open_router_billing_error(status, body_text):
        return ("OpenRouter has no credits on this account (HTTP 402). Add prepaid credits at https://openrouter.ai/settings/credits — "
                "or point LLM_STANDARD_CHAT_URL at OpenAI (gpt-4.1-mini) with an OpenAI key.")
    try:
        parsed = json.loads(body_text)
        detail = ((parsed.get("error") or {}).get("message") if isinstance(parsed.get("error"), dict) else None) or parsed.get("message") or ""
    except (ValueError, AttributeError):
        detail = str(body_text or "")[:280]
    return f"Synthesis error ({status}): {detail}" if detail else f"Synthesis error ({status})"


def resolve_serper_api_key(read: Read = read_env_var, initial=None) -> str:
    return _first_env(read, ["SERPER_API_KEY", "VITE_SERPER_API_KEY"], initial)


def resolve_serper_search_url(read: Read = read_env_var, initial=None) -> str:
    return (_pick(read, initial, "LLM_STANDARD_SEARCH_URL", "SERPER_SEARCH_URL") or "https://google.serper.dev/search").strip()


def resolve_tavily_api_key(read: Read = read_env_var, initial=None) -> str:
    return _first_env(read, ["TAVILY_API_KEY", "VITE_TAVILY_API_KEY", "Tvailly_API_KEY", "TVAILLY_API_KEY"], initial)


def resolve_tavily_search_url(read: Read = read_env_var, initial=None) -> str:
    return (_pick(read, initial, "LLM_STANDARD_SEARCH_URL", "TAVILY_SEARCH_URL") or "https://api.tavily.com/search").strip()


def resolve_standard_search_provider(read: Read = read_env_var, initial=None) -> str:
    raw = str(_pick(read, initial, "LLM_STANDARD_SEARCH_PROVIDER") or "serper").strip().lower()
    if raw in ("perplexity", "pplx"):
        return "perplexity"
    if raw == "tavily":
        return "tavily"
    if raw in ("groq-only", "groq", "off"):
        return "groq-only"
    return "serper"


def resolve_pro_search_url(read: Read = read_env_var, initial=None) -> str:
    return (_pick(read, initial, "LLM_PRO_SEARCH_URL") or "https://api.perplexity.ai/search").strip()


def resolve_pro_synthesis_model(read: Read = read_env_var, initial=None) -> str:
    return (_pick(read, initial, "LLM_PRO_SYNTHESIS_MODEL", "LLM_PRO_MODEL") or "").strip()


def resolve_llm_model(read: Read = read_env_var, initial=None, search_mode: str = "standard") -> str:
    if search_mode == "standard":
        return resolve_standard_model(read, initial)
    if search_mode == "agent":
        return _pick(read, initial, "LLM_AGENT_MODEL", "LLM_MODEL") or "gpt-4.1-mini"
    return _pick(read, initial, "LLM_MODEL") or "gpt-4.1-mini"


def resolve_chat_completions_url(read: Read = read_env_var, initial=None, search_mode: str = "standard") -> str:
    if search_mode == "standard":
        return normalize_open_ai_chat_completions_url(resolve_standard_chat_url(read, initial))
    if search_mode == "agent":
        u = _pick(read, initial, "LLM_AGENT_CHAT_URL", "LLM_CHAT_URL")
        if u:
            return u.strip()
    return (_pick(read, initial, "LLM_CHAT_URL") or "").strip()


def missing_llm_key_message(provider: str = "openai") -> str:
    return "Missing PERPLEXITY_API_KEY" if provider == "perplexity" else "Missing LLM API key — set SUPERDEV_API_KEY or LLM_API_KEY in .env"


def build_synthesis_request_headers(api_key: str, chat_url: str = "", extra=None) -> dict:
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json", **(extra or {})}
    if test(r"openrouter\.ai", str(chat_url or ""), "i"):
        headers["HTTP-Referer"] = os.environ.get("OPENROUTER_HTTP_REFERER") or os.environ.get("SITE_URL") or "http://localhost:5174"
        headers["X-Title"] = os.environ.get("OPENROUTER_APP_TITLE") or "Perplexity Widget"
    return headers


def _gpt5_like(chat_url: str, model: str) -> bool:
    return test(r"api\.openai\.com", str(chat_url or ""), "i") and (test(r"^gpt-5", str(model or "").lower()) or test(r"^o\d", str(model or "").lower()))


def open_ai_chat_uses_max_completion_tokens(chat_url: str = "", model: str = "") -> bool:
    return _gpt5_like(chat_url, model)


def open_ai_model_omits_temperature(chat_url: str = "", model: str = "") -> bool:
    return _gpt5_like(chat_url, model)


def normalize_open_ai_chat_completions_payload(payload=None, chat_url: str = "", model: str | None = None) -> dict:
    payload = payload or {}
    resolved = model or payload.get("model") or ""
    out = dict(payload)
    if open_ai_chat_uses_max_completion_tokens(chat_url, resolved) and out.get("max_tokens") is not None:
        limit = out.pop("max_tokens")
        if out.get("max_completion_tokens") is None:
            out["max_completion_tokens"] = limit
    if open_ai_model_omits_temperature(chat_url, resolved):
        out.pop("temperature", None)
    return out


def validate_chat_completions_url(url) -> str:
    t = normalize_open_ai_chat_completions_url(url)
    if not t:
        return "Missing LLM_CHAT_URL — set the full …/chat/completions URL from your LLM provider"
    try:
        p = urlparse(t)
        if not p.scheme or not p.netloc:
            raise ValueError
    except ValueError:
        return "LLM_CHAT_URL is not a valid URL"
    host_path = f"{p.hostname}{p.path}".lower()
    if "groq.com" in host_path:
        return "Groq is no longer used — set LLM_STANDARD_CHAT_URL=https://api.openai.com/v1/chat/completions and LLM_STANDARD_MODEL=gpt-4.1-mini."
    if "serper.dev" in host_path:
        return ("LLM_STANDARD_CHAT_URL points to Serper (/search), not an LLM. "
                "Set SERPER_API_KEY for Standard search and keep LLM_STANDARD_CHAT_URL as https://api.openai.com/v1/chat/completions.")
    if "tavily.com" in host_path:
        return ("LLM_STANDARD_CHAT_URL points to Tavily (/search), which is a web search API — not an LLM. "
                "Set TAVILY_API_KEY=tvly-… and LLM_STANDARD_SEARCH_PROVIDER=tavily for search, "
                "and keep LLM_STANDARD_CHAT_URL as https://api.openai.com/v1/chat/completions for answer synthesis.")
    if not test(r"\/chat\/completions\/?$", p.path, "i") and not test(r"\/v1\/responses\/?$", p.path, "i"):
        return f"LLM_CHAT_URL should usually end with /v1/chat/completions (OpenAI-compatible). Got: {t}"
    return ""


def resolve_search_include_domains(read: Read = read_env_var, initial=None) -> list[str]:
    raw = _pick(read, initial, "LLM_SEARCH_INCLUDE_DOMAINS") or "rocelec.com"
    return [s_.strip() for s_ in str(raw).split(",") if s_.strip()]


def resolve_web_search_mode(read: Read = read_env_var, initial=None, model: str = "", chat_url: str = "") -> str:
    raw = str(_pick(read, initial, "LLM_WEB_SEARCH") or "auto").strip().lower()
    if raw in ("off", "false", "0", "none"):
        return "off"
    if raw in ("openrouter", "or") or test(r"openrouter\.ai", chat_url, "i"):
        return "openrouter"
    return "off"


def build_web_search_options(read: Read = read_env_var, initial=None, model: str = "", chat_url: str = "") -> dict:
    mr = parse_int(_pick(read, initial, "LLM_WEB_SEARCH_MAX_RESULTS") or "8")
    mt = parse_int(_pick(read, initial, "LLM_WEB_SEARCH_MAX_TOTAL_RESULTS") or "15")
    return {
        "mode": resolve_web_search_mode(read, initial, model, chat_url),
        "includeDomains": resolve_search_include_domains(read, initial),
        "engine": _pick(read, initial, "LLM_WEB_SEARCH_ENGINE") or "parallel",
        "parallelMode": _pick(read, initial, "LLM_WEB_SEARCH_PARALLEL_MODE") or "turbo",
        "searchContextSize": _pick(read, initial, "LLM_WEB_SEARCH_CONTEXT_SIZE") or "medium",
        "maxResults": min(25, max(1, int(mr) if mr == mr and mr else 8)),
        "maxTotalResults": min(50, max(1, int(mt) if mt == mt and mt else 15)),
        "isOpenRouterUrl": test(r"openrouter\.ai", chat_url, "i"),
        "isGroqCompound": False,
    }


def validate_open_router_web_setup(web_options, chat_url) -> str:
    if not web_options or web_options.get("mode") != "openrouter" or test(r"openrouter\.ai", chat_url, "i"):
        return ""
    return "LLM_WEB_SEARCH=openrouter requires OpenRouter chat URL (LLM_CHAT_URL=https://openrouter.ai/api/v1/chat/completions)"
