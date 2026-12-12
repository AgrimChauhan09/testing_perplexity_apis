"""Cross-reference intelligence for parts Rochester does not list
(port of server/rag/rochesterSourcePartSpecs.js)."""
from __future__ import annotations

import json
import logging
import os
import time

import httpx

from ..shared.llm_provider_config import (build_synthesis_request_headers, normalize_open_ai_chat_completions_payload,
                                          resolve_llm_api_key, resolve_rochester_synthesis_config)
from ..util.jsre import replace, search

log = logging.getLogger("rochester.source_specs")
CACHE_MS = 24 * 3600 * 1000
_cache: dict[str, dict] = {}


async def _search_part(part: str, api_key: str) -> list[dict]:
    async with httpx.AsyncClient(timeout=15) as c:
        r = await c.post(os.environ.get("ROCHESTER_SPEC_SEARCH_URL") or "https://api.perplexity.ai/search",
                         headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                         json={"query": f"{part} datasheet specifications manufacturer", "max_results": 8})
    if r.status_code >= 400:
        raise RuntimeError(f"Perplexity Search API {r.status_code}")
    data = r.json()
    return [{"title": str(x.get("title") or "")[:160], "url": str(x.get("url") or ""),
             "snippet": replace(str(x.get("snippet") or x.get("content") or ""), r"\s+", " ", "g")[:900]}
            for x in (data.get("results") if isinstance(data.get("results"), list) else [])]


SYSTEM = """You read web search results about ONE electronic part number and extract its specifications.
Use ONLY facts stated in the results for exactly this part number (or its base part when the results clearly describe the same device with another suffix). Never guess, never use general knowledge.
Return ONLY JSON:
{"found": true|false,
 "manufacturer": "<original manufacturer or empty>",
 "device_type": "<short catalogue-style device type, e.g. UV EPROM, 8-bit microcontroller, RS-485 transceiver, high-side gate driver, voltage supervisor>",
 "summary": "<one sentence: what the part is, with its key numbers>",
 "technology_groups": [<0-3 names copied exactly from CATALOGUE_GROUPS>],
 "requirement": "<one line a buyer would type to find an equivalent: device type plus the defining specs WITH units as stated — memory organisation (e.g. 32K x 8) or density (256 Kbit), access time in ns, supply voltage, package with pin count (e.g. 28-pin DIP, 8-pin SOIC), bit width for MCUs, channel count, output type; only specs present in the results>",
 "specs": [{"name": "<parameter>", "value": "<value with unit as stated>"}],
 "source_urls": [<urls of the results the specs came from>]}
found is false when the results do not describe this part."""


def _now() -> int:
    return int(time.time() * 1000)


async def lookup_source_part_specs(part: str = "", groups=None):
    groups = groups or []
    key = str(part or "").strip().upper()
    if not key or os.environ.get("ROCHESTER_SOURCE_SPEC_LOOKUP") == "0":
        return None
    hit = _cache.get(key)
    if hit and _now() - hit["at"] < CACHE_MS:
        return hit["value"]
    t0 = _now()
    pplx = resolve_llm_api_key(provider="perplexity")
    cfg = resolve_rochester_synthesis_config()
    if not pplx or not cfg.get("url") or not cfg.get("apiKey"):
        return None
    value = None
    try:
        results = await _search_part(part, pplx)
        if results:
            payload = normalize_open_ai_chat_completions_payload({
                "model": cfg["model"], "temperature": 0, "max_tokens": 700,
                "messages": [{"role": "system", "content": f"{SYSTEM}\n\nCATALOGUE_GROUPS: {' | '.join(groups)}"},
                             {"role": "user", "content": json.dumps({"part_number": part, "results": results}, ensure_ascii=False)}]},
                chat_url=cfg["url"], model=cfg["model"])
            async with httpx.AsyncClient(timeout=20) as c:
                r = await c.post(cfg["url"], headers=build_synthesis_request_headers(cfg["apiKey"], cfg["url"]), json=payload)
            data = r.json()
            text = str((((data or {}).get("choices") or [{}])[0].get("message") or {}).get("content") or "")
            m = search(r"\{[\s\S]*\}", text)
            obj = json.loads(m.group(0) if m else "{}")
            if obj.get("found") and str(obj.get("requirement") or "").strip():
                known = {g.lower(): g for g in groups}
                urls = {str(u) for u in (obj.get("source_urls") if isinstance(obj.get("source_urls"), list) else [])}
                tg = [known.get(str(g).lower()) for g in (obj.get("technology_groups") if isinstance(obj.get("technology_groups"), list) else [])]
                specs = [{"name": str((s or {}).get("name") or "")[:40], "value": str((s or {}).get("value") or "")[:60]}
                         for s in (obj.get("specs") if isinstance(obj.get("specs"), list) else [])]
                src = [r_ for r_ in results if r_["url"] in urls] if urls else results[:3]
                value = {"part": part, "manufacturer": str(obj.get("manufacturer") or "")[:60], "deviceType": str(obj.get("device_type") or "")[:60],
                         "summary": str(obj.get("summary") or "")[:300], "technologyGroups": [g for g in tg if g][:3],
                         "requirement": str(obj.get("requirement") or "")[:300], "specs": [s for s in specs if s["name"] and s["value"]][:10],
                         "sources": [{"title": r_["title"], "url": r_["url"]} for r_ in src[:4]]}
    except Exception as err:  # noqa: BLE001
        log.warning("[Rochester source-part specs] lookup failed: %s", err)
    log.info('[Rochester source-part specs] %s: %s (%s ms)', part,
             f'found ({value["deviceType"]}; "{value["requirement"]}")' if value else "not found", _now() - t0)
    _cache[key] = {"at": _now(), "value": value}
    return value
