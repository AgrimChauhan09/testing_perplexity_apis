"""Parametric research presentation: structure + fallbacks (port of server/shared/parametricPresentation.js)."""
from __future__ import annotations

from ..answer.datasheet_url import is_direct_datasheet_pdf_url, sanitize_citation_url
from ..util.js import js_round, num_str
from ..util.jsre import replace, rx, search, split, test


def _n(v):
    if isinstance(v, bool):
        return "true" if v else "false"
    return num_str(v) if isinstance(v, (int, float)) else str(v)


def _strip_footer(snippet="") -> str:
    return str(snippet or "").split("[Parametric validation")[0].strip()


def _pv(r):
    return r.get("parametricValidation") or {}


def _real_verified(r) -> bool:
    return _pv(r).get("tier") == "verified" and bool(r.get("title")) and not test(r"note|match \(verified\)", r["title"], "i")


def _cat(req):
    return req.get("productCategory") if req.get("productCategory") is not None else req.get("product_category")


def presentable_parametric_hits(search_results=None, requirements=None) -> list:
    req = requirements or {}
    out = []
    for r in search_results or []:
        pv = r.get("parametricValidation")
        if not pv or not r.get("title") or test(r"note|match \(verified\)", r["title"], "i"):
            continue
        if pv.get("tier") == "verified":
            out.append(r)
            continue
        if pv.get("tier") == "rejected" or pv.get("failures"):
            continue
        passes = pv.get("passes") or []
        cat = _cat(req)

        def has(p):
            return any(test(p, x, "i") for x in passes)

        if cat == "discrete_mosfet":
            ok = has(r"Vds")
        elif cat == "microcontroller":
            ok = has(r"Flash|microcontroller MPN|low-power MCU")
        elif cat == "linear_ldo" or req.get("requireLdo"):
            ok = has(r"^Vout") and has(r"^Iout")
        else:
            ok = len(passes) >= 2
        if ok:
            out.append(r)
    return out


def verified_parametric_hits(search_results=None) -> list:
    return [r for r in search_results or [] if _real_verified(r)]


def parametric_rag_citation_urls(search_results=None) -> list[str]:
    urls = []
    for h in verified_parametric_hits(search_results):
        u = sanitize_citation_url(str(h.get("url") or h.get("link") or "").strip())
        if u and is_direct_datasheet_pdf_url(u) and u not in urls:
            urls.append(u)
    return urls


def build_parametric_datasheet_sources_markdown(search_results=None) -> str:
    lines = []
    for h in verified_parametric_hits(search_results)[:3]:
        u = sanitize_citation_url(str(h.get("url") or "").strip())
        if not u or not is_direct_datasheet_pdf_url(u):
            continue
        lines.append(f"- [{str(h.get('title') or 'Part').strip()} datasheet (PDF)]({u})")
    return "\n".join(lines)


def _category_label(req) -> str:
    cat = _cat(req)
    if cat == "discrete_mosfet":
        return "N-channel logic-level MOSFET"
    if cat == "op_amp":
        return "operational amplifier"
    if cat == "microcontroller":
        return "microcontroller"
    if req.get("requireLdo") or cat == "linear_ldo":
        return "fixed-output linear LDO"
    return str(req.get("productType") or "component").strip() or "component"


def _first_def(*vals):
    for v in vals:
        if v is not None:
            return v
    return None


def build_parametric_research_opening(lead=None, required_v=None, requirements=None) -> str:
    lead, req = lead or {}, requirements or {}
    mpn = str(lead.get("title") or "").strip()
    if not mpn:
        return ""
    cat = _cat(req)
    label = _category_label(req)
    if cat == "discrete_mosfet":
        lv = _first_def(req.get("loadVoltageV"), req.get("load_voltage_v"))
        gv = _first_def(req.get("gateDriveV"), req.get("gate_drive_v"))
        ima = _first_def(req.get("minLoadCurrentMa"), req.get("min_load_current_ma"))
        need = [x for x in (f"a **{_n(lv)} V** load rail" if lv is not None else None,
                            f"**{_n(gv)} V** logic-level gate drive" if gv is not None else "logic-level gate drive",
                            f"at least **{_n(ima)} mA** switch current" if ima is not None else None) if x]
        line = f"You need an **N-channel MOSFET** for {', '.join(need)}." if need else \
            "You need a discrete MOSFET for the switching conditions described in your message."
        return (f"{line}\n\n**{mpn}** is a verified **{label}** that meets those constraints on paper — the overview below summarises the electrical "
                "highlights from Rochester's technical records for this SKU.")
    if cat == "microcontroller":
        fk = _first_def(req.get("minFlashKb"), req.get("flash_kb"))
        line = (f"You need a **microcontroller** with at least **{_n(fk)} KB** of program flash." if fk
                else "You need a **microcontroller** that meets the requirements in your message.")
        return f"{line}\n\n**{mpn}** is a verified **{label}** that meets those requirements; the key parameters from its datasheet are listed below."
    vout = _first_def(required_v, req.get("outputVoltageV"), req.get("output_voltage_v"))
    vtxt = f"**{_n(vout)} V**" if vout is not None else "your target"
    ima = f" at least **{_n(req['minOutputCurrentMa'])} mA**" if req.get("minOutputCurrentMa") is not None else ""
    vin = f" from a **{_n(req['inputVoltageV'])} V** input" if req.get("inputVoltageV") is not None else ""
    line = (f"You asked for a {vtxt} fixed linear regulator that can deliver{ima}{vin}." if vout is not None and req.get("minOutputCurrentMa") is not None
            else f"You asked for a fixed-output linear regulator{ima}{vin}.")
    return f"{line}\n\n**{mpn}** is a verified **{label}** that meets those requirements; the key parameters from its datasheet are listed below."


build_parametric_verified_opening = build_parametric_research_opening


def _requirement_summary(r) -> str:
    cat = _cat(r)
    p = []
    if r.get("productType"):
        p.append(f"device: {r['productType']}")
    if cat == "discrete_mosfet":
        if r.get("loadVoltageV") is not None:
            p.append(f"load {_n(r['loadVoltageV'])} V")
        if r.get("gateDriveV") is not None:
            p.append(f"gate drive {_n(r['gateDriveV'])} V")
        if r.get("minLoadCurrentMa") is not None:
            p.append(f"load current ≥ {_n(r['minLoadCurrentMa'])} mA")
    else:
        if r.get("outputVoltageV") is not None:
            p.append(f"output {_n(r['outputVoltageV'])} V")
        if r.get("minOutputCurrentMa") is not None:
            p.append(f"output current ≥ {_n(r['minOutputCurrentMa'])} mA")
        if r.get("inputVoltageV") is not None:
            p.append(f"input {_n(r['inputVoltageV'])} V")
        if r.get("requireLdo"):
            p.append("linear LDO")
    if r.get("minFlashKb") is not None:
        p.append(f"flash ≥ {_n(r['minFlashKb'])} KB")
    if r.get("tempMinC") is not None:
        p.append(f"operating temperature down to {_n(r['tempMinC'])} °C")
    if r.get("tempMaxC") is not None:
        p.append(f"operating temperature up to {_n(r['tempMaxC'])} °C")
    if r.get("manufacturerHint"):
        p.append(f"manufacturer: {r['manufacturerHint']}")
    if r.get("requireInStock"):
        p.append("must be in stock at Rochester (live sellable units > 0)")
    return "; ".join(p) or "see the user's messages"


def build_parametric_turn_addendum(search_results=None, requirements=None, user_query: str = "", is_follow_up: bool = False) -> str:
    req = requirements or {}
    verified = presentable_parametric_hits(search_results, req)
    latest = str(user_query or "").strip()
    lines = ["PARAMETRIC SEARCH CONTEXT — use as evidence; do not paste this block verbatim.",
             f"Accumulated requirements: {_requirement_summary(req)}.",
             "Voice: first-party Rochester Electronics technical researcher — never say \"indexed evidence\", \"third party\", \"verdict\", or \"(OFFICIAL DATASHEET PDF)\" in the user-facing answer.",
             "State the product category correctly (MOSFET vs LDO vs MCU vs op amp). Use only values printed in the excerpts below; when a value is not there, say the datasheet excerpts do not show it.",
             "Do NOT invent alternatives or list parts that are not among the verified candidates below."]
    if is_follow_up and latest:
        lines += ["", f'FOLLOW-UP TURN. The user\'s latest message is: "{latest}".',
                  "Answer THAT message first and directly. A comparison question (e.g. lowest dropout, lowest quiescent current) → compare every verified candidate on that parameter using the values in its excerpt and name the best one. A new constraint (e.g. operating at −40 °C) → say which candidates meet it, quoting the datasheet value. Do not repeat the previous answer's wording or structure.",
                  "Context: this search was re-run with all accumulated requirements, so the verified candidates below are the current best matches and may differ from parts named in earlier answers."]
    else:
        lines += ["", "Structure: one paragraph restating the user's engineering goal with bold key numbers; one paragraph recommending the best verified MPN and why it fits; then ## Technical overview — {MPN} with `- **Label:** value` bullets (no Attribute | Value tables). Add ## Design note (plain-English single-line power estimate, no LaTeX) only when Vin, Vout and load current are known."]
    for i, h in enumerate(verified[:3]):
        lines += ["", f"{'VERIFIED CANDIDATE 1 (best ranked)' if i == 0 else f'VERIFIED CANDIDATE {i + 1}'}: {h.get('title')}",
                  f"Validation: {'; '.join(_pv(h).get('passes') or []) or 'meets the parsed requirements'}", "Excerpt:",
                  _strip_footer(h.get("snippet"))[:2600 if i == 0 else 1600]]
        ds = sanitize_citation_url(h.get("url") or "")
        if ds and is_direct_datasheet_pdf_url(ds):
            lines.append(f"Datasheet URL (for sources — do not paste the raw URL in the body): {ds}")
    if not verified:
        lines += ["", "No candidate was verified against all requirements — say so plainly and state which requirement could not be confirmed."]
    return "\n".join(lines)


def _first_match(blob, pat):
    m = search(pat, str(blob or ""), "i")
    return replace(m.group(0), r"\s+", " ", "g").strip() if m else None


def _overview_bullets(lead, req) -> str:
    mpn = str((lead or {}).get("title") or "").strip()
    if not mpn:
        return ""
    blob = _strip_footer(lead.get("snippet"))
    passes = _pv(lead).get("passes") or []
    cat = _cat(req)
    b = [f"- **Part number:** **{mpn}**"]
    if cat == "discrete_mosfet":
        b.append(f"- **Product category:** {_category_label(req)}")
        for p in passes:
            if test(r"^Vds", p, "i"):
                b.append(f"- **Drain-source voltage (VDS):** {replace(p, r'^Vds supports\s*', '', 'i')}")
            elif test(r"^Id", p, "i"):
                b.append(f"- **Continuous drain current:** {replace(p, r'^Id\s*≥?\s*', '≥ ', 'i')}")
            elif test(r"gate|logic", p, "i"):
                b.append(f"- **Gate drive:** {p}")
        rds = _first_match(blob, r"\b(\d+(?:\.\d+)?)\s*mΩ\b")
        if rds:
            b.append(f"- **On-resistance (RDS(on)):** {rds}")
        pkg = _first_match(blob, r"\b(LFPAK[^,\s]{0,12}|DPAK|SOT-23|TO-252)\b")
        if pkg:
            b.append(f"- **Package:** {pkg}")
    elif cat == "microcontroller":
        b.append(f"- **Product category:** {_category_label(req)}")
        for p in passes:
            if test(r"^Flash", p, "i"):
                b.append(f"- **Program flash:** {replace(p, r'^Flash\s*≥?\s*', '≥ ', 'i')}")
            elif test(r"^Tmin", p, "i"):
                b.append(f"- **Operating temperature:** {replace(p, r'^Tmin\s*', 'min ', 'i')}")
            elif test(r"low-power", p, "i"):
                b.append(f"- **Power profile:** {p}")
        fl = _first_match(blob, r"\b(\d+)\s*k(?:b|bytes?)\s*(?:of\s+)?flash\b")
        if fl and not any(test(r"flash", x, "i") for x in b):
            b.append(f"- **Program flash (from records):** {fl}")
        core = _first_match(blob, r"\b(Cortex-M[0-9][^,\s]{0,8})\b")
        if core:
            b.append(f"- **Core:** {core}")
        pkg = _first_match(blob, r"\b(LQFP-\d+|UFQFPN|WLCSP|LQFP\d+)\b")
        if pkg:
            b.append(f"- **Package:** {pkg}")
    else:
        b.append("- **Product category:** Low-dropout linear regulator (LDO)")
        ov = _first_def(req.get("outputVoltageV"), req.get("output_voltage"))
        if ov is not None:
            b.append(f"- **Fixed output voltage:** **{_n(ov)} V**")
        for p in passes:
            if test(r"^Iout", p, "i"):
                b.append(f"- **Maximum output current:** {replace(p, r'^Iout\s*≥?\s*', '≥ ', 'i')}")
            elif test(r"^Vin", p, "i"):
                b.append(f"- **Input / supply:** {replace(p, r'^Vin supports\s*', '', 'i')}")
            elif test(r"^linear", p, "i"):
                b.append("- **Topology:** Linear LDO")
        vr = _first_match(blob, r"(?:input|vin)[\s\S]{0,30}?(\d+(?:\.\d+)?)\s*(?:v\s*)?[-–to]+\s*(\d+(?:\.\d+)?)\s*v")
        if vr and not any(test(r"input", x, "i") for x in b):
            b.append(f"- **Input voltage range:** {vr}")
        do = _first_match(blob, r"\b(\d+(?:\.\d+)?)\s*mv\b[\s\S]{0,40}dropout")
        if do:
            b.append(f"- **Dropout (from records):** {do}")
        pkg = _first_match(blob, r"\b(SOT-23|SOT-223|TO-252|WSON|QFN[^,\s]{0,20}|SOIC[^,\s]{0,12})\b")
        if pkg:
            b.append(f"- **Package:** {pkg}")
    return "\n".join([f"## Technical overview — {mpn}", "", *b, ""])


def _design_note(req) -> str:
    if _cat(req) == "discrete_mosfet":
        return ""
    vin = _first_def(req.get("inputVoltageV"), req.get("input_voltage_v"))
    vout = _first_def(req.get("outputVoltageV"), req.get("output_voltage"))
    ima = _first_def(req.get("minOutputCurrentMa"), req.get("minimum_output_current_ma"))
    if vin is None or vout is None or ima is None:
        return ""
    ia = ima / 1000
    pd = js_round((vin - vout) * ia * 1000) / 1000
    return "\n".join(["## Design note", "",
                      f"With **{_n(vin)} V** in, **{_n(vout)} V** out, and **{_n(ima)} mA** load, expect about **P_D = ({_n(vin)} V - {_n(vout)} V) x {_n(ia)} A = {_n(pd)} W** in the regulator. "
                      "That is meaningful dissipation for a small package — confirm copper area, airflow, and ambient temperature against the full datasheet thermal data "
                      "(*Not specified in available data* in the excerpt alone)."])


def build_parametric_research_skeleton(search_results=None, requirements=None) -> str:
    req = requirements or {}
    v = presentable_parametric_hits(search_results, req)
    if not v:
        return ""
    return "\n\n".join(x for x in (_overview_bullets(v[0], req), _design_note(req)) if x)


THIRD_PARTY_PROSE_RE = r"\b(?:A direct fit from indexed\s*\*\*\(OFFICIAL DATASHEET PDF\)\*\* evidence is|indexed\s*\*\*\(OFFICIAL DATASHEET PDF\)\*\*)\b"
VERDICT_OPENER_RE = r"^\*\*Verdict:\*\*[^\n]*\n+"


def _next_non_empty(lines, start):
    for j in range(start, len(lines)):
        if str(lines[j] or "").strip():
            return j
    return -1


def _attribute_table_to_bullets(text=""):
    lines = str(text or "").split("\n")
    out, i = [], 0
    while i < len(lines):
        t = lines[i].strip()
        if test(r"^#{1,3}\s*(?:Recommended part|Technical overview)\b", t, "i"):
            a = _next_non_empty(lines, i + 1)
            sep = _next_non_empty(lines, a + 1) if a >= 0 else -1
            if a >= 0 and sep >= 0 and test(r"^\|\s*attribute\b", lines[a].strip(), "i") and test(r"^\|\s*[-:]+\s*\|", lines[sep].strip()):
                out += [replace(t, r"Recommended part", "Technical overview", "i") if test(r"^#{1,3}\s*Recommended part\b", t, "i") else t, ""]
                i = sep + 1
                while i < len(lines) and lines[i].strip().startswith("|"):
                    rt = lines[i].strip()
                    if test(r"^\|\s*[-:]+\s*\|", rt):
                        i += 1
                        continue
                    cells = [c.strip() for c in replace(replace(rt, r"^\|", "", ""), r"\|$", "", "").split("|")]
                    if len(cells) >= 2:
                        label, value = cells[0].replace("**", "").strip(), cells[1].strip()
                        if label and value and not test(r"not specified in available data", value, "i"):
                            out.append(f"- **{label}:** {value}")
                    i += 1
                out.append("")
                continue
        out.append(lines[i])
        i += 1
    return "\n".join(out)


def _latex_block(m):
    b = replace(m.group(0), r"\\?\[|\\?\]", "", "g")
    b = replace(b, r"\\text\{([^}]*)\}", "$1", "gi")
    b = replace(b, r"\\times", " x ", "gi")
    b = replace(b, r"\\cdot", " x ", "gi")
    b = replace(b, r"[{}\\]", "", "g")
    return replace(b, r"\s+", " ", "g").strip()


def _inline_math(m):
    x = m.group(0).replace("$", "")
    x = replace(x, r"\\text\{([^}]*)\}", "$1", "gi")
    return replace(x, r"\\times", " x ", "gi")


def clean_parametric_presentation(text: str = "", requirements=None, **_) -> str:
    req = requirements or {}
    out = str(text or "").strip()
    out = replace(out, VERDICT_OPENER_RE, "", "im")
    out = replace(out, r"\n\*\*Verdict:\*\*[^\n]*", "", "gi")
    out = _attribute_table_to_bullets(out)
    out = replace(out, r"^#{1,3}\s*Recommended part\s*$", "## Technical overview", "gim")
    out = replace(out, THIRD_PARTY_PROSE_RE, "", "gi")
    out = replace(out, r"\*\*\?\s*V\*\*\s*fixed-output LDO", "fixed-output linear LDO", "gi")
    mosfet = test(r"MOSFET|logic-level|N-channel|P-channel", out, "i")
    out = replace(out, r"\b\d+\s*V\s*fixed-output LDO\b", lambda m: replace(m.group(0), r"LDO", "regulator", "i") if mosfet else m.group(0), "gi")
    out = replace(out, r"## Good alternatives[\s\S]*?(?=\n## |\n\n(?:Would you like|For order)|$)", "", "gi").strip()
    out = replace(out, r"##\s*\*?\*?Good alternatives\*?\*?[\s\S]*?(?=\n## |\n\n(?:Would you like|For order)|$)", "", "gi").strip()
    out = replace(out, r"\\?\[[\s\S]*?\\?\]", _latex_block, "g")
    out = replace(out, r"\$[^$\n]+\$", _inline_math, "g")
    dn = _design_note(req)
    if test(r"## Design note", out, "i") and dn:
        out = replace(out, r"## Design note[\s\S]*?(?=\n## |\n\n(?:Would you like|For order)|$)", lambda _m: f"{dn}\n\n", "i")
    return replace(out, r"\n{3,}", "\n\n", "g").strip()


def repair_parametric_answer_prose(text: str = "", search_results=None, requirements=None, required_output_v=None,
                                   include_inline_datasheet_link: bool = False, **_) -> str:
    req = requirements or {}
    out = clean_parametric_presentation(text, requirements=req)
    results = search_results or []
    verified = presentable_parametric_hits(results, req)
    if not verified:
        return out
    lead = verified[0]
    out = replace(out, r"\b(?:Based on the Rochester catalogue[^.]*\.\s*)?there is Indexed datasheet evidence supports\b", "Indexed datasheet evidence supports", "gi")
    out = replace(out, r"\bthere is Indexed datasheet evidence supports\b", "Indexed datasheet evidence supports", "gi")
    out = replace(out, THIRD_PARTY_PROSE_RE, "", "gi")
    out = replace(out, r"A direct fit from indexed[\s\S]*?The table below lists only fields confirmed in the indexed datasheet excerpt\.\s*", "", "gi")
    if test(r"no Texas[\s\S]{0,200}does not appear|no .+ LDO with a fixed|No matching part found", out, "i"):
        out = replace(out, r"\bNo matching part found[\s\S]*?(?=\n\n(?:Would you like|## |For order|$))", "", "i").strip()
        out = replace(out, r"\bNo Texas[\s\S]*?(?=\n\n(?:Would you like|## |For order|$))", "", "i").strip()
        out = replace(out, r"\bthere is no linear regulator[\s\S]*?(?=\n\n(?:Would you like|## |For order|$))", "", "i").strip()
    out = replace(out, r"The table below (?:lists|uses)[^\n]*\n+", "", "gi")
    out = replace(out, r"^A direct fit from indexed[\s\S]*?\n\n", "", "i")
    if test(r"^Based on the Rochester catalogue", out, "i"):
        out = replace(out, r"^Based on the Rochester catalogue[^\n]+\n?", "", "i").strip()
    if not out.strip():
        sk = build_parametric_research_skeleton(results, req)
        if sk:
            m = search(r"\n\n(?=## Design note\b)", out, "i")
            if m:
                out = f"{out[:m.start()]}\n\n{sk}{out[m.start():]}"
            else:
                paras = split(out, r"\n\n+", "")
                head = "\n\n".join(paras[:2]) or paras[0] or out
                tail = "\n\n".join(paras[2:]) if len(paras) > 2 else ("\n\n".join(paras[1:]) if len(paras) > 1 else "")
                out = f"{head}\n\n{sk}\n\n{tail}" if tail else f"{head}\n\n{sk}"
    ds = sanitize_citation_url(lead.get("url") or "")
    if ds and is_direct_datasheet_pdf_url(ds) and ds not in out and include_inline_datasheet_link:
        out += f"\n\n**Datasheet:** [{lead.get('title')} (PDF)]({ds})"
    return out.strip()


def _closing(req) -> str:
    cat = _cat(req)
    if cat == "microcontroller":
        return "Would you like to narrow this by package, flash size, or operating temperature grade?"
    if cat == "discrete_mosfet":
        return "Would you like to compare on-resistance, gate charge, or package options?"
    if cat == "op_amp":
        return "Would you like to compare offset voltage, noise, or supply current?"
    return "Would you like to compare dropout voltage, quiescent current, or package options?"


def try_build_deterministic_parametric_answer(search_results=None, requirements=None) -> str:
    """FALLBACK ONLY — the writer returned no text."""
    req = requirements or {}
    v = presentable_parametric_hits(search_results, req)
    if not v:
        return ""
    opening = build_parametric_research_opening(v[0], None, req)
    if not opening:
        return ""
    sk = build_parametric_research_skeleton(search_results, req)
    return "\n\n".join(x for x in (opening.strip(), sk.strip() if sk else "", _closing(req)) if x)
