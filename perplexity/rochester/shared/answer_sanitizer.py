"""Clean grounded answers (port of server/shared/answerSanitizer.js)."""
from __future__ import annotations

from ..util.jsre import replace, rx, search, split, test
from .assistant_voice import naturalize_assistant_voice
from .conversation_entities import extract_last_comparison_summary

_PLANNING_RE = rx(r"We need to answer based on the provided|The user asks:|Let's craft answer|We must not add|This is about support for|The instruction:|Provide bullet points summarizing|Use no raw URLs\. Provide answer", "i")


def _search_idx(s: str, pat: str, flags: str = "") -> int:
    m = search(pat, s, flags)
    return m.start() if m else -1


def strip_model_reasoning_leak(text: str = "") -> str:
    out = str(text or "").strip()
    if not out or not _PLANNING_RE.search(out):
        return out
    parts = split(out, r"Let's craft answer\.?\s*", "i")
    if len(parts) > 1:
        out = parts[-1].strip()
    out = replace(out, r"^Yes\.\s*Yes\.\s*", "Yes. ", "i")
    if test(r"^We need to answer", out, "i"):
        st = _search_idx(out, r"\n\n(?:Yes[.—] |Rochester Electronics|Here is |Here are |I couldn't find|For a |The [A-Z])")
        if st > 0:
            out = out[st:].strip()
    inl = _search_idx(out, r"(?:^|\n)(Yes[.—] |Rochester Electronics can|Rochester Electronics specializes|I couldn't find this information)")
    if inl > 40 and _PLANNING_RE.search(out[:inl]):
        out = out[inl:].strip()
    return out.strip()


def _latex_block(m) -> str:
    b = m.group(0)
    b = replace(b, r"\\?\[|\\?\]", "", "g")
    b = replace(b, r"\\text\{([^}]*)\}", "$1", "gi")
    b = replace(b, r"\\times", " x ", "gi")
    b = replace(b, r"[{}\\]", "", "g")
    return b.strip()


def sanitize_grounded_answer_text(text: str = "", parametric_research: bool = False, comparison_summary: bool = False, messages=None, **_ignored) -> str:
    out = strip_model_reasoning_leak(str(text))
    out = replace(out, r"【\d+†[^】]*】", "", "g")
    out = replace(out, r"【[^】]*】", "", "g")
    out = replace(out, r"\s*†L\d+(?:-L\d+)?", "", "gi")
    out = replace(out, r"[ \t]+\|", " |", "g")
    out = replace(out, r"\|\s*†[^\n|]*", "|", "g")
    out = normalize_assistant_html(out)
    if not parametric_research:
        out = promote_parameter_spec_tables_to_bullets(out)
    out = clean_formatting_artifacts(out)
    out = drop_hollow_markdown_table_columns(out)
    out = prune_hollow_spec_table_rows(out)
    out = sanitize_markdown_link_labels(out)
    if comparison_summary:
        out = finalize_comparison_summary_text(out, messages)
    if not parametric_research:
        out = flatten_rochester_research_headings(out)
    else:
        out = replace(out, r"\\?\[[\s\S]*?\\?\]", _latex_block, "g")
    out = replace(out, r"\n{3,}", "\n\n", "g")
    out = naturalize_assistant_voice(out)
    return out.strip()


def clean_formatting_artifacts(text: str = "") -> str:
    out = str(text or "")
    out = replace(out, r"^[\s,.]{4,}$", "", "gm")
    out = replace(out, r"(?<![0-9]),{3,}(?![0-9])", ",", "g")
    out = replace(out, r"(?<!\d)\.{5,}(?!\d)", "...", "g")
    out = replace(out, r"(\bNot found[^.\n]{0,120}\.)(\s*\1)+", "$1", "gi")
    out = replace(out, r"\n(\|\s*[-:]+\s*\|)+\n", "\n", "g")
    out = out.replace("\\n", "\n")
    out = out.replace('\\"', '"')
    return out


def flatten_rochester_research_headings(text: str = "") -> str:
    out = str(text or "")
    for p in (r"^\*\*Introduction\*\*\s*\n+", r"^#{1,3}\s*Introduction\s*\n+", r"^#{1,3}\s*Technical overview(?:\s*[—–-]\s*[^\n]+)?\s*\n+",
              r"^\*\*Technical overview\*\*\s*\n+", r"^#{1,3}\s*Operating\s*\/\s*electrical context\s*\n+"):
        out = replace(out, p, "", "gim")
    return replace(out, r"\n{3,}", "\n\n", "g").strip()


SUBSCRIPT_DIGITS = "₀₁₂₃₄₅₆₇₈₉"


def _sub(m) -> str:
    inner = m.group(1).strip()
    if test(r"^\d+$", inner):
        return "".join(SUBSCRIPT_DIGITS[int(d)] for d in inner)
    return inner


def normalize_assistant_html(text: str = "") -> str:
    out = str(text or "")
    out = replace(out, r"t\s*<sub>([^<]+)<\/sub>", lambda m: f"t_{m.group(1).strip()}", "gi")
    out = replace(out, r"<sub>([^<]+)<\/sub>", _sub, "gi")
    out = replace(out, r"<sup>([^<]+)<\/sup>", lambda m: m.group(1).strip(), "gi")
    out = replace(out, r"<\/?(?:em|strong|span|br)\b[^>]*>", "", "gi")
    return out


HOLLOW_SPEC_CELL = rx(r"not found|retrieved datasheet|not specified in the excerpt|available datasheet evidence|could not find|insufficient evidence|not listed in available|not in the documentation on hand", "i")


def _is_sep(line="") -> bool:
    return test(r"^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$", str(line or "").strip())


def _is_table_line(line="") -> bool:
    t = str(line or "").strip()
    return "|" in t and (t.startswith("|") or _is_sep(t))


def prune_hollow_spec_table_rows(text: str = "") -> str:
    lines = str(text or "").split("\n")
    out: list[str] = []
    st = {"in": False, "buf": [], "hdr": False}

    def flush():
        if not st["buf"]:
            return
        kept = []
        for line in st["buf"]:
            tr = line.strip()
            if not tr.startswith("|") or test(r"^\|\s*[-:]+\s*\|", tr):
                kept.append(line)
                continue
            if not st["hdr"]:
                st["hdr"] = True
                kept.append(line)
                continue
            cells = [c.strip() for c in replace(replace(tr, r"^\|", ""), r"\|$", "").split("|")]
            v = cells[1] if len(cells) > 1 else ""
            if HOLLOW_SPEC_CELL.search(v) or test(r"^[-—–\s]*$", v):
                continue
            kept.append(line)
        data = [l for l in kept if l.strip().startswith("|") and not test(r"^\|\s*[-:]+\s*\|", l.strip()) and not test(r"parameter", l, "i")]
        if st["in"] and not data:
            st["buf"], st["hdr"] = [], False
            return
        out.extend(kept)
        st["buf"], st["hdr"] = [], False

    for line in lines:
        t = line.strip()
        if test(r"^#{1,3}\s*Key specifications\b", t, "i"):
            flush()
            st["in"] = True
            out.append(line)
            continue
        if st["in"] and test(r"^#{1,3}\s+\S", t) and not test(r"^#{1,3}\s*Key specifications\b", t, "i"):
            flush()
            st["in"] = False
            out.append(line)
            continue
        if st["in"] and _is_table_line(line):
            st["buf"].append(line)
            continue
        if st["buf"]:
            flush()
        st["in"] = st["in"] and not test(r"^#{1,3}\s+\S", t)
        out.append(line)
    if st["buf"]:
        flush()
    return "\n".join(out)


def _cells(line="") -> list[str]:
    t = replace(replace(str(line or "").strip(), r"^\|", ""), r"\|$", "")
    return [c.strip().replace("\\|", "|") for c in t.split("|")]


def _row(cells) -> str:
    return "| " + " | ".join(str("" if c is None else c).strip() for c in cells) + " |"


HOLLOW_TABLE_CELL = rx(r"^(?:\/|-|—|–|\.|n\/?a|n\.a\.|not available|\[\d+\]|)$", "i")
CITATION_COL_HEADER = rx(r"^(source|sources|citation|citations|ref\.?|refs\.?|reference|references)$", "i")


def drop_hollow_markdown_table_columns(text: str = "") -> str:
    lines = str(text or "").split("\n")
    out, i = [], 0
    while i < len(lines):
        line = lines[i]
        if _is_table_line(line) and i + 1 < len(lines) and _is_sep(lines[i + 1]):
            block = [line, lines[i + 1]]
            i += 2
            while i < len(lines) and _is_table_line(lines[i]) and not _is_sep(lines[i]):
                block.append(lines[i])
                i += 1
            out.extend(_rewrite_drop_hollow(block))
            continue
        out.append(line)
        i += 1
    return "\n".join(out)


def _rewrite_drop_hollow(block):
    if len(block) < 2:
        return block
    header = _cells(block[0])
    rows = [_cells(b) for b in block[2:]]
    keep = []
    for c in range(len(header)):
        name = header[c].replace("**", "").strip()
        if CITATION_COL_HEADER.search(name):
            continue
        vals = [(r[c] if c < len(r) else "").strip() for r in rows]
        if vals and all(HOLLOW_TABLE_CELL.search(v) for v in vals):
            continue
        keep.append(c)
    if len(keep) == len(header):
        return block
    if not keep:
        return []
    res = []
    for idx, line in enumerate(block):
        if idx == 1 or _is_sep(line):
            res.append(_row(["---"] * len(keep)))
        else:
            cs = _cells(line)
            res.append(_row([cs[c] if c < len(cs) else "" for c in keep]))
    return res


def strip_markdown_tables(text: str = "") -> str:
    lines = str(text or "").split("\n")
    out, i = [], 0
    while i < len(lines):
        if _is_table_line(lines[i]) and i + 1 < len(lines) and _is_sep(lines[i + 1]):
            i += 2
            while i < len(lines) and _is_table_line(lines[i]) and not _is_sep(lines[i]):
                i += 1
            while out and not str(out[-1]).strip():
                out.pop()
            continue
        out.append(lines[i])
        i += 1
    return replace("\n".join(out), r"\n{3,}", "\n\n", "g").strip()


def _link_label(m) -> str:
    clean = replace(replace(replace(m.group(1), r"\\([*_`\[\]])", "$1", "g"), r"\*{1,2}", "", "g"), r"\s+", " ", "g").strip()
    return f"[{clean or 'link'}]({m.group(2)})"


def sanitize_markdown_link_labels(text: str = "") -> str:
    return replace(str(text or ""), r"\[([^\]]+)\]\((https?:\/\/[^)\s]+|\/[^)\s]+)\)", _link_label, "g")


def _summary_core(text="") -> str:
    t = str(text or "")
    t = replace(t, r"#{1,3}\s*Datasheet[\s\S]*", "", "i")
    t = replace(t, r"For order-specific confirmation[\s\S]*", "", "i")
    t = replace(t, r"\[[^\]]+\]\([^)]+\)", "", "g")
    t = replace(t, r"#{1,3}\s*Summary\s*", "", "gi")
    t = replace(t, r"#{1,3}\s*Comparison\s*", "", "gi")
    return t.strip()


def finalize_comparison_summary_text(text: str = "", messages=None) -> str:
    out = strip_markdown_tables(text)
    out = replace(replace(out, r"^#{1,3}\s*Comparison\s*$", "", "gim"), r"\n{3,}", "\n\n", "g").strip()
    if len(_summary_core(out)) >= 80:
        return out
    return extract_last_comparison_summary(messages) or out


def _is_param_header(line="") -> bool:
    cells = [c.lower() for c in _cells(line)]
    if not cells or is_multi_part_comparison_table_header(line):
        return False
    head = cells[0]
    if test(r"^attribute\b", head) or test(r"^part\b", head):
        return False
    if test(r"^parameter\b", head):
        return len(cells) <= 3
    if test(r"^specification\b", head):
        return len(cells) == 2 and test(r"^value\b", cells[1] if len(cells) > 1 else "")
    return False


def is_multi_part_comparison_table_header(line: str = "") -> bool:
    cells = _cells(line)
    if len(cells) < 3:
        return False
    if any(c.lower().strip() in ("source", "reference", "citation") for c in cells):
        return True
    n = 0
    for c in cells[1:]:
        plain = c.replace("**", "").strip()
        if (test(r"\*\*[A-Z0-9][A-Z0-9\-_/]{5,}\*\*", c) or test(r"^[A-Z][A-Z0-9\-_/]{7,}$", plain)
                or test(r"^[A-Z][A-Za-z]{1,7}[\s-]?\d{2,}[A-Za-z0-9\-/]{0,12}(?=$|[\s(])", plain)):
            n += 1
    return n >= 2


def promote_parameter_spec_tables_to_bullets(text: str = "") -> str:
    lines = str(text or "").split("\n")
    out, i = [], 0
    while i < len(lines):
        line = lines[i]
        if line.strip().startswith("|") and i + 1 < len(lines) and _is_sep(lines[i + 1]) and _is_param_header(line):
            i += 2
            bullets = []
            while i < len(lines):
                row = lines[i]
                if not row.strip().startswith("|") or _is_sep(row):
                    break
                cs = _cells(row)
                label = (cs[0] if cs else "").replace("**", "").strip()
                value = (cs[1] if len(cs) > 1 else "").strip()
                notes = (cs[2] if len(cs) > 2 else "").strip()
                if not label or not value or HOLLOW_SPEC_CELL.search(value):
                    i += 1
                    continue
                bullets.append(f"- **{label}:** {value}{f' ({notes})' if notes else ''}")
                i += 1
            if bullets:
                out.extend([*bullets, ""])
            continue
        out.append(line)
        i += 1
    return replace("\n".join(out), r"\n{3,}", "\n\n", "g")
