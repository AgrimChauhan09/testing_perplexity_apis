"""Rochester's entry of the platform client registry + the helpers Rochester uses from
server/clientConfig.js (citation domains, official-citation filter, Agent API payload)."""
from __future__ import annotations

import hmac
import os
from urllib.parse import urlparse, urlunparse

from ..util.jsre import replace, rx

ROCHESTER_CLIENT_ID = "rochester-electronics"


class _Config(dict):
    """Dict whose systemPrompt is read lazily (rochester_prompt imports this module)."""

    def get(self, key, default=None):  # noqa: D401
        if key == "systemPrompt":
            from ..prompts.rochester_prompt import ROCHESTER_SYSTEM_PROMPT
            return ROCHESTER_SYSTEM_PROMPT
        return super().get(key, default)

    def __getitem__(self, key):
        if key == "systemPrompt":
            return self.get(key)
        return super().__getitem__(key)


ROCHESTER_CLIENT_CONFIG = _Config({
    "clientId": ROCHESTER_CLIENT_ID,
    "domains": ["rocelec.com"],
    "documentDomains": ["rocelec.widen.net", "embed.widencdn.net", "widencdn.net"],
    "manufacturerDatasheetDomains": ["st.com", "ti.com", "onsemi.com", "nxp.com", "microchip.com", "analog.com", "nexperia.com"],
    "crawlLinkedPdfs": False,
    "catalog": {"type": "salesforce-commerce", "crawler": True, "origin": "https://www.rocelec.com",
                "webstoreId": "0ZE4w0000008UotGAE", "apiVersion": "v68.0", "productPath": "/part/"},
    "model": "sonar",
    "maxTokens": 4096,
    "searchContextSize": "high",
    "defaultSource": {"title": "Rochester Electronics", "url": "https://www.rocelec.com/"},
    "collection": "rochester-electronics",
    "appDataPrefix": "rochester",
    "legacyCacheIds": False,
    "clientSecret": "rochester_demo_secret_2026",
    "separateAdmin": True,
})


def get_client_config(client_id: str | None = None) -> dict:
    """Only Rochester lives in this service; any id resolves to its config."""
    return ROCHESTER_CLIENT_CONFIG


def assert_client_secret(config: dict, provided) -> None:
    expected = str(os.environ.get("ROCHESTER_CLIENT_SECRET") or config.get("clientSecret") or "")
    if expected and not hmac.compare_digest(expected.encode(), str(provided or "").encode()):
        raise PermissionError("Invalid client secret")


def citation_domains(config: dict | None) -> list[str]:
    config = config or {}
    return [*(config.get("domains") or []), *(config.get("documentDomains") or []),
            *(config.get("manufacturerDatasheetDomains") or [])]


def is_allowed_domain(url_str, allowed_domains=None) -> bool:
    if not url_str or not isinstance(allowed_domains, list) or not allowed_domains:
        return False
    try:
        u = urlparse(str(url_str))
        if not u.scheme or not u.netloc:
            return False
        host = (u.hostname or "").lower()
    except ValueError:
        return False
    for domain in allowed_domains:
        d = replace(str(domain or "").lower(), r"^\.+", "")
        if d and (host == d or host.endswith(f".{d}")):
            return True
    return False


def source_snippet(config: dict | None) -> str:
    domain = ((config or {}).get("domains") or ["the official site"])[0]
    return f"Official product documentation on {domain}"


def _js_url_string(u) -> str:
    """new URL(x).toString(): path "/" when empty."""
    path = u.path or "/"
    return urlunparse((u.scheme, u.netloc, path, u.params, u.query, u.fragment))


def normalize_official_url(url_str: str, config: dict | None) -> str:
    try:
        u = urlparse(str(url_str))
        if not u.scheme or not u.netloc:
            return url_str
        if u.scheme == "http":
            u = u._replace(scheme="https")
        official = ((config or {}).get("defaultSource") or {}).get("url")
        if official:
            official_host = (urlparse(official).hostname or "").lower()
            host = (u.hostname or "").lower()
            if replace(host, r"^www\.", "") == replace(official_host, r"^www\.", "") and host != official_host:
                netloc = official_host + (f":{u.port}" if u.port else "")
                u = u._replace(netloc=netloc)
        u = u._replace(netloc=u.netloc.lower())
        return _js_url_string(u)
    except ValueError:
        return url_str


def filter_official_citations(citations, config: dict | None) -> list[dict]:
    sources, seen = [], set()
    for item in citations or []:
        raw = item if isinstance(item, str) else (item or {}).get("url") if isinstance(item, dict) else None
        if not isinstance(raw, str):
            continue
        if not is_allowed_domain(raw, citation_domains(config)):
            continue
        url_str = normalize_official_url(raw, config)
        if url_str in seen:
            continue
        seen.add(url_str)
        given = item.get("title") if isinstance(item, dict) else ""
        sources.append({"title": given if given and given != raw else url_str, "url": url_str, "snippet": source_snippet(config)})
    return sources


_Q = "(?:['’‘ʼ]s?|s['’‘ʼ])?"
_BRANDS = "Miller MMIC|Stackpole Electronics|SEI|Stackpole|Rochester Electronics|Rochester|Advanced Energy"


def clean_third_party_phrasing(text):
    if not text or not isinstance(text, str):
        return text
    c = replace(text, rf"\b(?:On|According to)\s+(?:{_BRANDS}|their|the company|the official)(?:{_Q}|\s+official)?\s+(?:website|site|catalog|documentation|page|portfolio)?(?:,\s*|\s+)", "", "gi")
    c = replace(c, rf"\b(?:{_BRANDS})(?:{_Q}|\s+official)?(?:\s+(?:website|site|catalog|documentation|page))?\s+(?:states?|notes?|specifies|indicates|reports|lists?)\s+(?:(?:on|in)\s+(?:their|its|the)\s+(?:site|website|catalog|documentation)\s+)?that\s+", "", "gi")
    c = replace(c, r"\b(?:on\s+their\s+site|on\s+its\s+site|in\s+their\s+catalog|in\s+their\s+documentation|on\s+the\s+official\s+site)\b", "", "gi")
    c = replace(c, r"\b(?:their\s+official\s+page\s+says\s+(?:that\s+)?|their\s+website\s+(?:lists|says)\s+(?:that\s+)?)", "", "gi")
    return c


def strip_inline_citations(text) -> str:
    return clean_third_party_phrasing(replace(str(text or ""), r"\[\d+\]", "", "g"))


def resolve_system_prompt(config: dict | None) -> str:
    prompt = (config or {}).get("systemPrompt")
    if isinstance(prompt, str) and prompt.strip():
        return prompt
    raise RuntimeError("Client system prompt is not configured")


def _company_agent_input(messages: list, company: str) -> str:
    if not messages:
        return ""
    last = next((i for i in range(len(messages) - 1, -1, -1) if messages[i].get("role") == "user"), -1)
    if last < 0:
        return ""
    latest = str(messages[last].get("content") or "").strip()
    history = messages[:last]
    if not history:
        return latest
    return "\n".join([
        "Conversation history:",
        *[f"{'Assistant' if m.get('role') == 'assistant' else 'User'}: {str(m.get('content') or '').strip()}" for m in history],
        "",
        f"Latest question: {latest}",
        "",
        "Resolve any pronoun in the latest question against the conversation above, then answer it as a full "
        f"Deep Search report using only official {company} documentation.",
    ])


def build_agent_payload(request_payload: dict | None, config: dict) -> dict:
    request_payload = request_payload or {}
    incoming = request_payload.get("messages") if isinstance(request_payload.get("messages"), list) else []
    non_system = [m for m in incoming if m and m.get("role") != "system"]
    company = (config.get("defaultSource") or {}).get("title") or config.get("clientId")
    preset = str(request_payload.get("agent_preset") or os.environ.get("LLM_AGENT_PRESET") or "high").strip().lower() or "high"
    return {
        "preset": preset,
        "input": _company_agent_input(non_system, company),
        "instructions": resolve_system_prompt(config),
        "tools": [{"type": "web_search", "filters": {"search_domain_filter": citation_domains(config)},
                   "search_context_size": config.get("searchContextSize") or "high"}],
        "stream": request_payload.get("stream") is not False,
        "max_output_tokens": request_payload.get("max_output_tokens") or request_payload.get("max_tokens") or config.get("maxTokens") or 8192,
    }
