"""Final presentation pass for Rochester answers (port of server/answer/rochesterAnswerPresentation.js):

 1. Drop fields the evidence could not verify ("Package: not verified in retrieved sources." rows).
 2. Technical answers carry the retrieved datasheet(s) they are grounded on, with page-anchored evidence links.
 3. Light emphasis: bold bullet labels, the answer's part numbers, a few key spec values in prose.
"""
from __future__ import annotations

from urllib.parse import quote

from ..node_platform.datasheet_view import rewrite_markdown_datasheet_links_for_browser
from ..shared.grounded_answer_finalize import datasheet_url_from_result, is_part_clarification_reply
from ..shared.part_numbers import extract_part_candidates, normalize_part_key
from ..util.jsre import escape, replace, search, split, test
from .datasheet_links import append_datasheet_section_links, build_datasheet_section_links

_UNVERIFIED = (r"\b(?:not verified in (?:the )?retrieved (?:sources|evidence)|not (?:specified|stated|listed|available|provided|found|published) in "
               r"(?:the )?(?:retrieved |available )?(?:sources?|evidence|data|datasheet|documentation|snippets?|excerpts?|search results?))\b")


def _is_unverified_value(value="") -> bool:
    v = replace(replace(str(value or ""), r"\*\*", "", "g"), r"[.;\s]+$", "", "g").strip()
    if not v:
        return False
    if test(r"^(?:unknown|n\/?a|not applicable|tbd|—|-|–)$", v, "i"):
        return True
    return test(_UNVERIFIED, v, "i") and len(replace(replace(v, _UNVERIFIED, "", "i"), r"[^a-z0-9]", "", "gi")) < 25


def _split_sentence_clauses(line="") -> list[str]:
    return split(str(line or ""), r"(?<=[.!?](?:\*\*)?|;)(?=\s+\S)")


def _drop_unverified_sentences(line="") -> str:
    if not test(_UNVERIFIED, line, "i"):
        return line
    kept = [s for s in _split_sentence_clauses(line) if not test(_UNVERIFIED, s, "i")]
    if not kept:
        return ""
    return replace("".join(kept).strip(), r"[;,]\s*$", ".")


def _remove_empty_sections(text="") -> str:
    lines = str(text or "").split("\n")
    out = []
    for i, line in enumerate(lines):
        if test(r"^#{1,4}\s+\S", line):
            j = i + 1
            while j < len(lines) and not lines[j].strip():
                j += 1
            if j >= len(lines) or test(r"^#{1,4}\s+\S", lines[j]):
                continue
        out.append(line)
    return "\n".join(out)


def drop_unverified_fields(text="") -> str:
    """Remove bullet rows / table rows / sentences whose content is an unverified placeholder."""
    src = str(text or "")
    if not src.strip():
        return src
    out = []
    for line in src.split("\n"):
        bullet = search(r"^(\s*(?:[-*•]|\d+[.)])\s+)(.*)$", line)
        if bullet:
            body = bullet.group(2)
            labelled = search(r"^\**([^:*\n]{1,60}?)\**\s*:\s*\**\s*(.*)$", body)
            if labelled and _is_unverified_value(labelled.group(2)):
                continue
            if not labelled and _is_unverified_value(body):
                continue
            if test(_UNVERIFIED, body, "i"):
                kept = _drop_unverified_sentences(body)
                if not kept or (labelled and _is_unverified_value(replace(kept, r"^[^:]*:", ""))):
                    continue
                out.append(f"{bullet.group(1)}{kept}")
                continue
            out.append(line)
            continue
        if test(r"^\s*\|", line):
            cells = [c.strip() for c in line.split("|")[1:-1]]
            if len(cells) >= 2 and all(_is_unverified_value(c) for c in cells[1:]):
                continue
            out.append(line)
            continue
        if test(r"^\s*#", line):
            out.append(line)
            continue
        kept = _drop_unverified_sentences(line) if test(_UNVERIFIED, line, "i") else line
        if line.strip() and not kept:
            continue
        out.append(kept)
    cleaned = replace(_remove_empty_sections("\n".join(out)), r"\n{3,}", "\n\n", "g").strip()
    return cleaned or src.strip()


_PDF_LINK_RE = r"\]\((?:[^)]*\.pdf[^)]*|[^)]*\/api\/datasheet\/view[^)]*)\)"


def _title_part(row) -> str:
    return split(str(row.get("title") or ""), r"\s+[—–-]\s+|\s+\(")[0].strip()


def _row_identity_keys(row) -> list[str]:
    raw = [row.get("listProductMpn"), row.get("listProductGeneric"), _title_part(row), *str(row.get("documentParts") or "").split(","),
           *(row.get("partTokens") if isinstance(row.get("partTokens"), list) else [])]
    keys = [normalize_part_key(str(p or "").strip()) for p in raw]
    return list(dict.fromkeys(k for k in keys if k and len(k) >= 4))


def grounded_datasheet_documents(answer="", search_results=None, topic_hint: str = "", max_: int = 2) -> list[dict]:
    body_key = normalize_part_key(str(answer or ""))
    topic_key = normalize_part_key(topic_hint or "")
    docs: dict[str, dict] = {}
    for row in search_results if isinstance(search_results, list) else []:
        if not row or row.get("sourceType") != "datasheet" or row.get("datasheetUnreachable"):
            continue
        url = datasheet_url_from_result(row)
        if not url:
            continue
        keys = _row_identity_keys(row)
        grounded = any(k in body_key for k in keys) or (topic_key and any(topic_key in k or k in topic_key for k in keys))
        if not grounded:
            continue
        dk = url.split("#")[0].lower()
        entry = docs.get(dk) or {"url": url, "part": str(row.get("listProductMpn") or "").strip() or _title_part(row), "hits": 0}
        entry["hits"] += 1
        docs[dk] = entry
    return sorted(docs.values(), key=lambda d: -d["hits"])[:max_]


def ensure_datasheet_evidence(answer="", search_results=None, topic_hint: str = "") -> str:
    """Technical answers carry the datasheet they rest on + page-level evidence links (never an undiscussed one)."""
    text = str(answer or "").strip()
    if not text or is_part_clarification_reply(text):
        return text
    docs = grounded_datasheet_documents(text, search_results, topic_hint)
    if not docs:
        return text
    for doc in docs:
        label = f"{doc['part'] or 'Part'} datasheet (PDF)"
        linked = (doc["url"] in text or quote(doc["url"], safe="-_.!~*'()") in text
                  or (doc["part"] and test(rf"\[[^\]]*{escape(doc['part'])}[^\]]*\]\([^)]*(?:\.pdf|datasheet/view)", text, "i")))
        if not linked:
            if test(r"^#{1,3}\s*Datasheet\b", text, "im"):
                text = replace(text, r"(^#{1,3}\s*Datasheet[^\n]*\n[\s\S]*?)(?=\n#{1,3}\s+\S|\s*$)",
                               lambda m: f"{m.group(0).rstrip()}\n\n[{label}]({doc['url']})", "im")
            else:
                text = f"{text}\n\n## Datasheet\n\n[{label}]({doc['url']})"
        evidence = build_datasheet_section_links(search_results, doc["part"], doc["url"], max_=2)
        if evidence:
            text = append_datasheet_section_links(text, evidence)
    # Rewrite first: Widen share links have no ".pdf", checking before dropped every REI evidence block.
    rewritten = rewrite_markdown_datasheet_links_for_browser(text, "rochester-electronics")
    if not test(_PDF_LINK_RE, rewritten, "i"):
        return answer
    return rewritten


_PROTECTED = r"(\*\*[^*\n]+\*\*|\[[^\]\n]*\]\([^)\n]*\)|`[^`\n]*`|https?:\/\/\S+)"
_SPEC_VALUE = (r"(?<![\w.*])((?:[-+±]?\d+(?:[.,]\d+)?\s?(?:to|–|-|…)\s?)?[-+±]?\d+(?:[.,]\d+)?\s?(?:MHz|GHz|kHz|MIPS|mV|V|µA|uA|mA|mW|°C|ns|µs|us|ms|"
               r"Kbytes|KB|MB|Mbit|Kbit|bytes|kΩ|Ω|pF|nF|µF|-bit))(?![\w*])")


def emphasize_key_text(text="", parts=None, max_specs: int = 4) -> str:
    src = str(text or "")
    if not src.strip():
        return src
    cands = [str(p or "").strip() for p in [*(parts or []), *extract_part_candidates(replace(src, _PROTECTED, " ", "g"), max=6)]]
    mpns = sorted(dict.fromkeys(p for p in cands if len(p) >= 4 and test(r"\d", p) and test(r"[A-Za-z]", p)), key=lambda p: -len(p))
    bolded = {p for p in mpns if test(rf"\*\*[^*\n]*{escape(p)}[^*\n]*\*\*", src)}
    specs_left = [max_specs]
    in_fence = False
    out = []
    for line in src.split("\n"):
        if test(r"^\s*```", line):
            in_fence = not in_fence
            out.append(line)
            continue
        if in_fence or test(r"^\s*#", line) or test(r"^\s*\|", line) or not line.strip():
            out.append(line)
            continue
        b = search(r"^(\s*(?:[-*•]|\d+[.)])\s+)(?!\*\*)([A-Z][A-Za-z0-9 /&()+,.'-]{1,40}?):\s+(\S.*)$", line)
        if b:
            line = f"{b.group(1)}**{b.group(2)}:** {b.group(3)}"
        is_bullet = test(r"^\s*(?:[-*•]|\d+[.)])\s+", line)

        def fix(seg):
            for p in mpns:
                if p in bolded:
                    continue
                pat = rf"(?<![\w*-]){escape(p)}(?![\w*-])"
                if test(pat, seg):
                    seg = replace(seg, pat, lambda _m, p=p: f"**{p}**")
                    bolded.add(p)
            if not is_bullet and specs_left[0] > 0:
                def bold(m):
                    if specs_left[0] <= 0:
                        return m.group(0)
                    specs_left[0] -= 1
                    return f"**{m.group(0)}**"
                seg = replace(seg, _SPEC_VALUE, bold, "g")
            return seg

        segs = split(line, _PROTECTED, "g")
        line = "".join(s if i % 2 == 1 else fix(s) for i, s in enumerate(segs))
        out.append(replace(line, r"\*\*\*\*", "", "g"))
    return "\n".join(out)


def present_rochester_answer(text="", search_results=None, topic_hint: str = "", attach_datasheet_evidence: bool = False, emphasize: bool = True) -> str:
    """Apply the whole presentation pass."""
    out = str(text or "")
    if not out.strip():
        return out
    out = drop_unverified_fields(out)
    if attach_datasheet_evidence:
        out = ensure_datasheet_evidence(out, search_results, topic_hint)
    if emphasize:
        out = emphasize_key_text(out, [topic_hint] if topic_hint else [])
    return out
