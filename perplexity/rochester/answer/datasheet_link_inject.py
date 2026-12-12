"""Turn hollow "Datasheet – PART" lines into verified markdown PDF links.

Port of server/answer/rochesterDatasheetLinkInject.js.
"""
from __future__ import annotations

from ..intent.conversational_intent import classify_rochester_user_turn, is_explicit_topic_switch_request
from ..intent.engineering_signals import is_engineering_spec_numeric_turn
from ..shared.conversation_entities import (is_comparison_or_plural_reference_query, is_comparison_summary_request,
                                            resolve_comparison_pair_from_thread)
from ..shared.part_numbers import extract_part_candidates, extract_requested_catalog_part, is_part_like_token, normalize_part_key
from ..shared.testpack_registry import lookup_testpack_datasheet_url, resolve_testpack_datasheet_for_part
from ..util.jsre import match_all, replace, search, test
from .datasheet_url import sanitize_citation_url

_DS_LINK = r"\[[^\]]*(?:datasheet|PDF)[^\]]*\]\(https?:\/\/[^)]+\)"


def resolve_part_hint_for_datasheet(topic_hint: str = "", user_query: str = "", conversation_state=None, search_results=None):
    st = conversation_state or {}
    from_state = (st.get("partNumbers") or [None])[0] or (st.get("priorRecommendedMpns") or [None])[0] or ""
    from_retrieval = []
    if isinstance(search_results, list) and search_results:
        counts: dict[str, int] = {}
        for row in search_results:
            mpn = str(row.get("listProductMpn") or "").strip()
            if mpn:
                counts[mpn] = counts.get(mpn, 0) + 1
        if counts:
            from_retrieval.append(sorted(counts.items(), key=lambda kv: -kv[1])[0][0])
    hints = [h for h in [*from_retrieval, str(topic_hint or "").strip(), from_state,
                         (extract_part_candidates(str(user_query or ""), max=1) or [None])[0]] if h]
    resolved = resolve_testpack_datasheet_for_part(*hints)
    if resolved and resolved.get("part"):
        return resolved
    longest = sorted(hints, key=lambda h: -len(str(h)))[0] if hints else None
    return {"part": longest, "url": lookup_testpack_datasheet_url(longest)} if longest else None


def apply_verified_datasheet_markdown(out: str = "", part: str = "", pdf_url: str = "") -> str:
    text = str(out or "").strip()
    mpn = str(part or "").strip()
    url = sanitize_citation_url(str(pdf_url or "").strip())
    if not text or not mpn or not url or not test(r"^https?:\/\/", url, "i"):
        return text
    link_md = f"[{mpn} datasheet (PDF)]({url})"
    lit = lambda m: link_md  # noqa: E731  (literal replacement, no $ expansion)
    text = replace(text, r"^#{1,3}\s*Datasheet[^\n]*\n[\s\S]*?(?=\n#{1,3}\s+\S|\n*$)", lambda m: "## Datasheet\n\n" + link_md, "i")
    text = "\n".join(line for line in text.split("\n") if not test(_DS_LINK, line, "i") or url in line).strip()
    text = replace(text, r"\[([^\]]*(?:datasheet|PDF)[^\]]*)\]\(\s*\)", lit, "gi")
    text = replace(text, r"^\s*(?:\*\*)?Datasheet\s*\(PDF\)(?:\*\*)?\s*$", lit, "gim")
    text = replace(text, r"^#{0,3}\s*\*{0,2}Datasheet\s*[–—-]\s*[^\n*]+?\*{0,2}\s*$", lit, "gim")
    text = replace(text, r"^\s*\*{0,2}Datasheet\s*[–—-]\s*[^\n*]+?\*{0,2}\s*$", lit, "gim")
    if url in text:
        return text
    if test(r"##\s*Datasheet", text, "i"):
        def sect(m):
            head, body = m.group(1), m.group(2)
            return f"{head}{body}" if test(r"\]\(https?:\/\/", body, "i") else f"{head}{link_md}\n"
        text = replace(text, r"(##\s*Datasheet[^\n]*\n)([\s\S]*?)(?=\n##\s|\n*$)", sect, "i")
        if url not in text:
            text += f"\n\n{link_md}"
        return text.strip()
    return f"{text}\n\n## Datasheet\n\n{link_md}".strip()


def strip_datasheet_sections(text: str = "") -> str:
    out = replace(str(text or ""), r"\n#{1,3}\s*Datasheet\b[\s\S]*?(?=\n#{1,3}\s+\S|\s*$)", "", "gi")
    out = replace(out, r"\n\[[^\]]*(?:datasheet|PDF)[^\]]*\]\(https?:\/\/[^)]+\)\s*", "\n", "gi")
    return replace(out, r"\n{3,}", "\n\n", "g").strip()


def should_attach_rochester_datasheet(user_query: str = "", messages=None, topic_hint: str = "", conversation_state=None, search_results=None) -> bool:
    q = str(user_query or "").strip()
    if not q or is_explicit_topic_switch_request(q):
        return False
    if classify_rochester_user_turn(q, messages or [])["skipRetrieval"]:
        return False
    if test(r"\b(datasheet|data\s*sheet|\bpdf\b)\b", q, "i"):
        return True
    if extract_requested_catalog_part(q) or extract_part_candidates(q, max=1):
        return True
    comparison = resolve_comparison_pair_from_thread(messages or [], q)
    if (is_comparison_or_plural_reference_query(q) or is_comparison_summary_request(q)) and len(comparison["pair"]) >= 2:
        return True
    if test(r"\b(find|recommend|suggest|looking for|need)\b", q, "i") and test(r"\b(ldo|regulator|mosfet|mcu|microcontroller|op-?amp|amplifier)\b", q, "i"):
        return True
    hint = str(topic_hint or "").strip()
    if hint and is_part_like_token(hint) and is_engineering_spec_numeric_turn(q):
        return True
    return bool(hint and is_part_like_token(hint)
                and test(r"\b(tell me more|more (?:information|details)|overview|spec(?:s|ification)?s?|pinout|package)\b", q, "i"))


def datasheet_parts_for_turn(user_query: str = "", topic_hint: str = "", conversation_state=None, search_results=None, messages=None) -> list[str]:
    q = str(user_query or "").strip()
    comparison = resolve_comparison_pair_from_thread(messages or [], q)
    if (is_comparison_or_plural_reference_query(q) or is_comparison_summary_request(q)) and len(comparison["pair"]) >= 2:
        return comparison["pair"][:4]
    named = extract_part_candidates(q, max=2)
    if named:
        return named
    resolved = resolve_part_hint_for_datasheet(topic_hint=topic_hint, user_query=q, conversation_state=conversation_state, search_results=search_results)
    return [resolved["part"]] if resolved and resolved.get("part") else []


def _strip_stray_datasheet_pdf_links(text: str = "") -> str:
    out = replace(str(text or ""), r"^\s*\[[^\]]*(?:datasheet|PDF)[^\]]*\]\(https?:\/\/[^)]+\)\s*$", "", "gim")
    return replace(out, r"\n{3,}", "\n\n", "g").strip()


def consolidate_datasheet_markdown(text: str = "") -> str:
    raw = str(text or "")
    links, seen = [], set()
    for m in match_all(r"\[[^\]]*(?:datasheet|PDF)[^\]]*\]\((https?:\/\/[^)\s]+)\)", raw, "gi"):
        full, href = m.group(0), m.group(1)
        at = href.find("#")
        base, frag = (href[:at], href[at:]) if at >= 0 else (href, "")
        url = f"{sanitize_citation_url(base) or base}{frag}"
        if url.lower() in seen:
            continue
        seen.add(url.lower())
        lm = search(r"\[([^\]]+)\]", full)
        links.append(f"[{lm.group(1) if lm else 'datasheet (PDF)'}]({url})")
    body = replace(raw, r"^#{1,3}\s*Datasheet[^\n]*\n[\s\S]*?(?=\n#{1,3}\s+\S|\n*$)", "", "gim")
    body = replace(body, r"^#{1,3}\s*Datasheet[^\n]*\n?", "", "gim")
    body = replace(_strip_stray_datasheet_pdf_links(body), r"\n{3,}", "\n\n", "g").strip()
    if not links:
        return body.strip()
    block = "## Datasheet\n\n" + "\n\n".join(links)
    return f"{body}\n\n{block}".strip() if body else block


def apply_verified_datasheets_markdown(out: str = "", entries=None) -> str:
    links, seen_url, seen_part = [], set(), set()
    for e in entries or []:
        mpn = str((e or {}).get("part") or "").strip()
        url = sanitize_citation_url(str((e or {}).get("url") or "").strip())
        if not mpn or not url or not test(r"^https?:\/\/", url, "i"):
            continue
        pk = normalize_part_key(mpn)
        if url.lower() in seen_url or (pk and pk in seen_part):
            continue
        seen_url.add(url.lower())
        if pk:
            seen_part.add(pk)
        links.append(f"[{mpn} datasheet (PDF)]({url})")
    if not links:
        return str(out or "").strip()
    return consolidate_datasheet_markdown(f"{out}\n\n" + "\n".join(links))
