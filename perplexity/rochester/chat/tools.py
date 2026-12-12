"""Rochester tool modes (port of server/chat/rochesterTools.js)."""
from __future__ import annotations

import httpx

from ..shared.part_numbers import extract_part_candidates
from ..util.jsre import escape, replace, search, test

TOOL_MODES = ["product_recommendation", "cross_reference", "market_pricing"]
_CROSS_REF_VIA_RAG: set[str] = set()


def brand_of(config: dict | None = None) -> str:
    config = config or {}
    return str((config.get("defaultSource") or {}).get("title") or config.get("clientId") or "the company").strip()


def company_tool_route(tool_mode, config: dict | None = None):
    config = config or {}
    if tool_mode not in TOOL_MODES:
        return None
    if config.get("clientId") == "rochester-electronics":
        return "rag"
    if tool_mode == "product_recommendation":
        return "rag"
    return "perplexity" if config.get("toolCrossReference") == "perplexity" and config.get("clientId") not in _CROSS_REF_VIA_RAG else "rag_facts"


async def source_part_facts(part: str = "", api_key: str = "", timeout_ms: int = 20_000) -> str:
    if not part or not api_key:
        return ""
    try:
        async with httpx.AsyncClient(timeout=timeout_ms / 1000) as client:
            res = await client.post("https://api.perplexity.ai/chat/completions", headers={"Authorization": f"Bearer {api_key}"}, json={
                "model": "sonar", "temperature": 0, "max_tokens": 300,
                "messages": [
                    {"role": "system", "content": "Give the verified key specifications of the electronic part the user names, from its manufacturer's datasheet: manufacturer, device type / function, frequency or voltage / current range, gain / noise / power figures that define it, supply, package. One compact paragraph, numbers with units, no citations markup. If the part cannot be identified, reply exactly UNKNOWN."},
                    {"role": "user", "content": part},
                ]})
        if res.status_code >= 400:
            return ""
        data = res.json()
        text = replace(str(((data.get("choices") or [{}])[0].get("message") or {}).get("content") or ""), r"\[\d+\]", "", "g").strip()
        return "" if test(r"^unknown\b", text, "i") else text[:900]
    except Exception:  # noqa: BLE001
        return ""


def cross_reference_rag_query(part: str = "", facts: str = "", config: dict | None = None) -> str:
    brand = brand_of(config)
    return (f"Cross reference: find {brand} products equivalent to the competitor part {part}.{f' Its specifications: {facts}' if facts else ''} "
            f"Recommend the {brand} parts that best match these specifications, label each as drop-in, functional equivalent or similar, list the key specs side by side with the competitor part and state mismatches; if no {brand} part matches, say so.")


def tool_part_number(text: str = "") -> str:
    t = str(text or "")
    part = (extract_part_candidates(t, max=3) or [""])[0]
    if not part:
        return ""
    m = search(rf"{escape(part)},\d{{3}}\b", t, "i")
    return m.group(0) if m else part


def company_tool_query(tool_mode, query: str = "", config: dict | None = None) -> str:
    config = config or {}
    q = str(query or "").strip()
    brand = brand_of(config)
    distributor = config.get("clientId") == "rochester-electronics"
    if tool_mode == "product_recommendation":
        if distributor:
            return q if test(r"^(?:find|list|show|recommend|suggest|i\s+need|looking\s+for)\b", q, "i") else f"Find {q}"
        return f"Recommend {brand} products that match these requirements, with key specs and why each fits: {q}"
    part = tool_part_number(q) or q
    if distributor:
        return f"I need a replacement / cross reference for {part}{' (live supplier prices are shown in a separate table)' if tool_mode == 'market_pricing' else ''}."
    return f"Find {brand} equivalents for the competitor part {part}.{f' Context: {q}' if q != part else ''}"


def _validation(brand: str) -> str:
    return "\n".join([
        "REQUIRED VALIDATION WORKFLOW:",
        "1. Identify the source part from its exact manufacturer part number and verify its key specifications (function / device type, frequency or voltage / current / power range, package, temperature range, relevant suffixes) from the original manufacturer's product page or datasheet. Do not infer them from a similar model number or a search snippet. If they cannot be verified, say so and do not propose an electrical match.",
        f"2. Search {brand}'s official catalogue and datasheets for candidates. Recommend only {brand} parts, and ground candidate specifications in {brand}'s official pages or datasheets.",
        "3. Label each result as Exact drop-in replacement, Functionally equivalent candidate, or Similar-functionality candidate. Use Exact drop-in only when electrical, mechanical / footprint, pinout, thermal and compliance requirements all match; otherwise say not verified as drop-in. If no suitable part is found, say that no verified equivalent was identified — never force a match.",
        f"Present a compact table: {brand} part, match type, verified specifications, key mismatch / unknown. Briefly state the source-part facts used. Cite the original manufacturer for source-part facts and {brand} pages for candidate facts. No raw LaTeX.",
    ])


def company_tool_system_prompt(tool_mode, config: dict | None = None) -> str:
    brand = brand_of(config)
    if tool_mode == "market_pricing":
        return (f"You are a {brand} component cross-reference expert. The user gives a part number. Verify the source part and list only {brand} cross references, grounded in official {brand} product pages and datasheets.\n{_validation(brand)}\n"
                f"Do not state distributor prices or stock figures: they are displayed separately in a live supplier widget and change constantly. If {brand} publishes no price, write \"Quote required from {brand}\". End with a short note that electrical, mechanical, pinout, thermal and compliance fit must be validated before ordering.")
    return (f"You are an electronic component cross-reference expert. The user gives a competitor part number. Return only exact drop-in replacements, functionally equivalent parts and similar-functionality parts from the {brand} catalogue, with part numbers, match type and brief specs. No conversational filler.\n{_validation(brand)}")


def build_company_tool_perplexity_payload(request_payload: dict | None = None, config: dict | None = None) -> dict:
    request_payload, config = request_payload or {}, config or {}
    non_system = [m for m in (request_payload.get("messages") or []) if m and m.get("role") != "system"]
    return {
        "model": request_payload.get("model") or config.get("model") or "sonar",
        "messages": [{"role": "system", "content": company_tool_system_prompt(request_payload.get("tool_mode"), config)}, *non_system],
        "return_citations": True,
        "return_related_questions": request_payload.get("return_related_questions") is not False,
        "temperature": request_payload.get("temperature") if request_payload.get("temperature") is not None else 0.2,
        "stream": request_payload.get("stream") is not False,
        "max_tokens": request_payload.get("max_tokens") or config.get("maxTokens") or 4096,
        "web_search_options": {"search_context_size": "high"},
    }
