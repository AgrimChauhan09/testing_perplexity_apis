"""Server-built Rochester answers (port of server/answer/rochesterDeterministicAnswers.js).

Stage 1: turn predicates used by the prompt router and graph; stage 2 (below): the answer builders.
"""
from __future__ import annotations

from ..intent.engineering_signals import mask_engineering_how_much
from ..intent.information_need import has_specific_information_need, is_document_cited_as_evidence
from ..shared.part_numbers import extract_part_candidates, extract_requested_catalog_part, is_part_like_token
from ..util.jsre import escape, replace, split, test


def _query_requests_commerce(q):
    from ..prompts.rochester_prompt import rochester_query_requests_commerce
    return rochester_query_requests_commerce(q)


def _part_of(q: str) -> str:
    return extract_requested_catalog_part(q) or (extract_part_candidates(q, max=1) or [""])[0]


def is_rochester_spec_and_datasheet_query(user_query: str = "") -> bool:
    q = str(user_query or "").strip()
    if not _part_of(q):
        return False
    return test(r"\b(datasheet|data\s*sheet)\b", q, "i") and test(r"\b(spec|specs|specification|key spec)", q, "i")


def is_rochester_datasheet_turn(user_query: str = "", topic_hint: str = "") -> bool:
    """User wants the PDF only — not a full part brief or source dump."""
    q = str(user_query or "").strip()
    if is_rochester_spec_and_datasheet_query(q):
        return False
    if is_document_cited_as_evidence(q, part_hints=[topic_hint]):
        return False
    if not str(topic_hint or "").strip():
        return False
    ds = test(r"\b(datasheet|data\s*sheet|pdf)\b", q, "i")
    if ds and test(r"\b(show|get|send|give|link|download|open|view)\b", q, "i"):
        return True
    if ds and test(r"\b(for|of)\b", q, "i"):
        return True
    if ds and test(r"\b(need|want|looking for)\b", q, "i"):
        return True
    if test(r"\b(show me\s+)?(its|the|their|this)\s+(datasheet|data\s*sheet|pdf)\b", q, "i"):
        return True
    return test(r"^(datasheet|data\s*sheet|pdf)\s*[\?.!]*$", q, "i")


def rochester_user_requested_official_sources(user_query: str = "", topic_hint: str = "") -> bool:
    q = str(user_query or "").strip()
    if is_rochester_datasheet_turn(q, topic_hint) or extract_requested_catalog_part(q):
        return True
    if test(r"\b(datasheet|data\s*sheet|\bpdf\b)\b", q, "i"):
        return True
    if topic_hint and is_part_like_token(str(topic_hint)):
        return test(r"\b(spec|package|pinout|stock|price|compare|alternative)\b", q, "i")
    return False


def is_rochester_prior_answer_recall_turn(user_query: str = "") -> bool:
    q = str(user_query or "").strip()
    if not q:
        return False
    return any(test(p, q, "i") for p in (
        r"\b(complete|full|exact|correct)\s+part\s+number\b",
        r"\bwhat\s+(is\s+the\s+)?part\s+number\s+(you\s+found|did\s+you\s+find)\b",
        r"\bwhich\s+part\s+(number\s+)?(did\s+you\s+find|was\s+that|you\s+(found|meant))\b",
        r"\bwhat\s+was\s+the\s+(correct|right|full)\s+(mpn|opn|sku)\b", r"\bpart\s+number\s+you\s+found\b"))


def is_rochester_spec_lookup_query(user_query: str = "") -> bool:
    q = str(user_query or "").strip()
    if not _part_of(q) or len(q) > 200:
        return False
    return test(r"\b(spec|specs|specification|details?|technical data)\b", q, "i")


def is_rochester_technical_and_commerce_query(user_query: str = "") -> bool:
    q = str(user_query or "").strip()
    if not q or not _query_requests_commerce(q):
        return False
    return test(r"\b(?:tell\s+me\s+about|what\s+is|explain|describe|how\s+does|what\s+does|technical\s+(?:overview|details?|information)|(?:part\s+)?specs?|specifications?|function|applications?)\b", q, "i")


def is_part_identification_query(user_query: str = "") -> bool:
    q = str(user_query or "").strip()
    if not q or _query_requests_commerce(q):
        return False
    part = _part_of(q)
    if not part or has_specific_information_need(q, part_hints=[part]):
        return False
    return test(r"\b(tell\s+me\s+about|what\s+is|what's|explain|describe)\b", q, "i")


def is_bare_part_number_turn(user_query: str = "") -> bool:
    q = str(user_query or "").strip()
    part = _part_of(q)
    if not part or len(q) > 120:
        return False
    if has_specific_information_need(q, part_hints=[part]):
        return False
    if test(r"\b(table|tabular|as a table|in a table|attribute\s*\|\s*value|spreadsheet)\b", q, "i"):
        return False
    if is_rochester_catalog_lookup_query(q) or is_rochester_spec_lookup_query(q):
        return False
    if test(r"\b(do you have|in stock|price|pricing|quantity|units?|available)\b", q, "i"):
        return False
    if (test(r"\b(lead[- ]?free|pb[- ]?free|rohs|reach|halogen|msl|eccn|compliant|package|manufacturer)\b", q, "i")
            and test(r"^(?:is|are|does|do|can|has|have|what)\b", q, "i")):
        return False
    remainder = replace(replace(q, escape(part), "", "gi"), r"[^\w\s?]", " ", "g").strip()
    return len([w for w in split(remainder, r"\s+") if w]) <= 4


def is_rochester_availability_or_price_ask(user_query: str = "") -> bool:
    q = mask_engineering_how_much(str(user_query or "").strip())
    if not q:
        return False
    return (test(r"\b(do you (have|stock|carry|list)|have you got|in stock|stock|available|availability|inventory|on hand|units?|pieces?|pcs|qty|quantity)\b", q, "i")
            or test(r"\b(price|pricing|cost|quote|how much)\b", q, "i") or test(r"^\s*(have|got)\s+", q, "i"))


def is_rochester_catalog_lookup_query(user_query: str = "") -> bool:
    q = str(user_query or "").strip()
    part = _part_of(q)
    if not part or len(q) > 160 or is_rochester_datasheet_turn(q, part):
        return False
    if test(r"\b(compare|versus|vs\.?|difference between)\b", q, "i"):
        return False
    return (test(r"\b(do you have|have you got|do you carry|do you list|do you stock|in stock|available)\b", q, "i")
            or (test(r"\bstock\b", q, "i") and len(part) >= 6)
            or (test(r"\b(package|packaging)\b", q, "i") and test(r"\b(what|which|listed)\b", q, "i"))
            or (test(r"^\s*(have|got)\s+", q, "i") and len(part) >= 6))


# ─── Stage 2: answer builders (imports local: catalogue / evidence modules import this one) ──────

def is_rochester_product_list_turn(user_query: str = "", messages=None) -> bool:
    """Turns that skip the writer and emit a server-built product table (a "5 more" list continuation)."""
    from ..catalog.catalog_continuation import resolve_catalog_list_continuation
    q = str(user_query or "").strip()
    return bool(q and messages and resolve_catalog_list_continuation(messages, q))


def is_rochester_fulfillment_guarantee_query(user_query: str = "") -> bool:
    q = str(user_query or "").strip()
    return (test(r"\b(guarantee|guaranteed|promise|same[- ]?day|next[- ]?day)\b", q, "i")
            and test(r"\b(deliver|ship|shipping|lead time|fulfill|allocation)\b", q, "i")
            # "how much gate current can it deliver - is 1 A guaranteed?" is an electrical ask, not fulfilment
            and not test(r"\b(current|voltage|power|torque|output|drive|gate|load)\b|\d\s*(?:m|µ|u)?[AVW]\b", q, "i"))


def build_rochester_fulfillment_answer() -> str:
    return ("Rochester’s published product pages show stock and packaging details, but they do not guarantee same-day shipping, delivery dates, "
            "or allocation for a specific quantity on this chat. For fulfillment timing on large orders, contact "
            "[Rochester Electronics](https://www.rocelec.com/contact-us).")


def alternative_voltage_compatibility_warning(original_part: str = "", alternate_part: str = "") -> str:
    """Warn when an alternate changes output voltage (e.g. 3.0 V vs 3.3 V)."""
    from ..catalog.catalog_filters import product_output_voltage_volts
    from ..util.js import num_str
    req_v = product_output_voltage_volts({"fields": {"ProductCode": original_part, "Description": original_part}})
    alt_v = product_output_voltage_volts({"fields": {"ProductCode": alternate_part, "Description": alternate_part}})
    if req_v is None or alt_v is None or abs(req_v - alt_v) < 0.26:
        return ""
    return (f"**Note:** {alternate_part} is a **{num_str(alt_v)} V** regulator; your request was **{num_str(req_v)} V** ({original_part}). "
            "Confirm electrical compatibility before substituting.")


def build_rochester_no_verified_products_message(user_query: str = "") -> str:
    from ..catalog.catalog_filters import parse_max_unit_price_usd
    from ..util.js import num_str
    max_price = parse_max_unit_price_usd(user_query)
    if max_price is not None:
        return ("I could not verify any Rochester products that are **in stock** with a **published unit price under $"
                f"{num_str(max_price)}** from the guest catalogue API. Products without a shown price cannot satisfy a strict price filter. "
                "Check individual [product pages](https://www.rocelec.com/) or [contact Rochester](https://www.rocelec.com/contact-us) for quote pricing.")
    return "I could not verify any Rochester products matching these filters from the available Rochester catalogue pages."


def build_rochester_product_list_answer(results=None, user_query: str = "", catalog_continuation=None, listing_only: bool = False) -> str:
    from ..catalog.catalog_extract import dedupe_catalog_search_results
    from ..catalog.catalog_filters import (build_product_list_markdown_table, extract_min_output_current_ma, product_output_current_ma,
                                           snippet_field)
    from ..commerce.commerce_intent import product_list_count_from_query
    from ..util.js import num_str
    cont = catalog_continuation or None
    requested = cont.get("count") if cont and cont.get("count") is not None else (product_list_count_from_query(user_query) or {}).get("count")
    rows = dedupe_catalog_search_results([r for r in (results if isinstance(results, list) else [])
                                          if (r or {}).get("sourceType") == "catalog" and r.get("officialCatalogRecord")], requested or 20)
    if not rows:
        return ""
    shown_rows = rows[:requested] if requested else rows
    table = build_product_list_markdown_table(shown_rows, requested_count=requested, listing_only=bool(listing_only))
    if not table:
        return ""
    shown = len(shown_rows)
    s = "" if shown == 1 else "s"
    shortage = bool(requested) and len(rows) < requested
    if cont:
        intro = (f"Here are **{shown}** more Rochester product{s} (only {shown} additional matches met your prior filters):" if shortage
                 else f"Here are **{shown}** more verified Rochester product{s} with the same criteria as before:")
    elif shortage:
        intro = f"Only **{shown}** verified Rochester product{s} matched your filters:"
    else:
        intro = "Here is one verified Rochester product from the live catalogue:" if shown == 1 else \
            f"Here are **{shown}** verified Rochester product{s} from the live catalogue:"
    min_ma = extract_min_output_current_ma(user_query)
    note = ""
    if min_ma is not None and shown_rows:
        def meets(row):
            code = snippet_field(row.get("snippet"), "Manufacturer OPN") or row.get("title") or ""
            desc = snippet_field(row.get("snippet"), "Description") or row.get("snippet") or ""
            ma = product_output_current_ma({"fields": {"ProductCode": code, "Description": desc}})
            return ma is not None and ma >= min_ma
        if not any(meets(r) for r in shown_rows):
            note = (f"Rochester catalogue text for these rows does not list **≥ {num_str(min_ma)} mA** output; confirm load current and dropout "
                    "from each datasheet before use.")
    return "\n\n".join(x for x in (intro, note, table) if x)


def is_rochester_part_family_options_query(user_query: str = "") -> bool:
    from ..shared.part_numbers import normalize_part_key
    q = str(user_query or "").strip()
    if not test(r"\b(options?|variants?|what do you have|choices)\b", q, "i"):
        return False
    key = normalize_part_key((extract_part_candidates(q, max=1) or [""])[0])
    return 4 <= len(key) <= 12 and not test(r"\b(spec|datasheet)\b", q, "i")


def build_rochester_part_family_options_answer(results=None, family_token: str = "") -> str:
    from ..catalog.catalog_extract import dedupe_catalog_search_results
    from ..catalog.catalog_filters import build_product_list_markdown_table
    from ..shared.part_numbers import normalize_part_key, part_prefix_key
    prefix = part_prefix_key(family_token)
    rows = dedupe_catalog_search_results([r for r in (results if isinstance(results, list) else []) if (r or {}).get("sourceType") == "catalog"], 12)
    rows = [r for r in rows if prefix in normalize_part_key(f"{r.get('title') or ''} {r.get('snippet') or ''} {r.get('url') or ''}")]
    if not rows:
        return ""
    table = build_product_list_markdown_table(rows, max_rows=min(10, len(rows)))
    return (f"Rochester lists multiple **{family_token}** variants (packaging and manufacturer OPN suffixes may differ):\n\n{table}\n\n"
            "Confirm the exact suffix on the [product page](https://www.rocelec.com/) before ordering.")


def _build_listed_part_summary_blurb(results=None, listed_part: str = "") -> str:
    """2–3 verified sentences about the listed MPN for typo / closest-match turns."""
    from .evidence_match import build_catalog_part_details_table
    mpn = str(listed_part or "").strip()
    if not mpn:
        return ""
    read = build_catalog_part_details_table(results, mpn)["read"]
    sentences = []
    desc, mfg, cat, pkg = read("Description"), read("Manufacturer"), read("Category") or read("Technology Subcategory"), read("Package")
    if desc:
        sentences.append(replace(desc, r"\s+", " ", "g").strip())
    elif mfg and cat:
        sentences.append(f"{mfg} — {cat}.")
    elif cat:
        sentences.append(cat)
    if pkg:
        sentences.append(f"Listed package: {pkg}.")
    stock, inv = read("Availability"), read("Total inventory on hand")
    if test(r"in stock", stock or "", "i"):
        sentences.append(f"Rochester lists it in stock ({inv} units on hand in the catalogue)." if inv else "Rochester lists it as in stock on the catalogue.")
    elif stock:
        sentences.append(f"Catalogue availability: {stock}.")
    return " ".join([x for x in sentences if x][:3])


def is_rochester_part_brief_query(user_query: str = "") -> bool:
    """User asked for a narrative on one MPN (not stock-only or PDF-only)."""
    q = str(user_query or "").strip()
    part = extract_requested_catalog_part(q) or (extract_part_candidates(q, max=1) or [""])[0]
    if not part or len(q) > 220:
        return False
    if is_rochester_catalog_lookup_query(q) or is_rochester_spec_lookup_query(q):
        return False
    return test(r"\b(tell me about|what is|what are|describe|overview|information on|info on)\b", q, "i")


def build_rochester_part_research_overview(results=None, part: str = "") -> str:
    from ..shared.grounded_answer_finalize import format_datasheet_markdown_section
    from ..shared.part_numbers import normalize_part_key
    from .evidence_match import build_catalog_part_details_table, pick_best_datasheet_url, pick_catalog_page_url
    mpn = str(part or "").strip()
    det = build_catalog_part_details_table(results, mpn)
    read = det["read"]
    listed = read("Manufacturer OPN") or mpn
    mfr, desc, cat = read("Manufacturer"), read("Description"), read("Category") or read("Technology Subcategory")
    pkg, life, rohs = read("Package"), read("Manufacturer life cycle"), read("RoHS")
    page = str(((det.get("match") or {}).get("url")) or pick_catalog_page_url(results, listed) or "").strip()
    pdf = pick_best_datasheet_url(results, listed)
    lk = normalize_part_key(listed)
    rag_row = next((r for r in (results if isinstance(results, list) else []) if r.get("sourceType") == "datasheet"
                    and lk in normalize_part_key(f"{r.get('title') or ''} {r.get('listProductMpn') or ''}")), None)
    excerpt = replace(replace(str((rag_row or {}).get("snippet") or ""), r"^Catalogue record:\s*", "", "i"),
                      r"Rochester product page \(not the datasheet PDF\):[^\n]+\n?", "", "gi").strip()
    head = f" is listed by Rochester as a **{mfr}** component" if mfr else " is listed in the Rochester catalogue"
    lead = [f"**{listed}**{head}{f' ({cat})' if cat else ''}{': ' + replace(desc, r'\.\s*$', '') + '.' if desc else '.'}"]
    if life:
        lead.append(f"Catalogue life-cycle field: **{life}**.")
    if page:
        lead.append(f"See the [Rochester product page]({page}) for ordering context.")
    bullets = []
    if pkg:
        bullets.append(f"- **Package:** {pkg}")
    if rohs:
        bullets.append(f"- **RoHS:** {rohs}")
    if read("Technology Group"):
        bullets.append(f"- **Technology group:** {read('Technology Group')}")
    out = " ".join(lead)
    if bullets:
        out += "\n\n" + "\n".join(bullets)
    if excerpt and len(excerpt) > 80:
        out += f"\n\n{excerpt[:2400].strip()}"
    ds = format_datasheet_markdown_section(listed, (pdf or {}).get("url"))
    if ds:
        out += f"\n\n{ds}"
    return out.strip()


def build_rochester_spec_and_datasheet_answer(results=None, part: str = "") -> str:
    from ..shared.grounded_answer_finalize import format_datasheet_markdown_section
    from .evidence_match import build_catalog_part_details_table, pick_best_datasheet_url, pick_catalog_page_url
    mpn = str(part or "").strip()
    det = build_catalog_part_details_table(results, mpn)
    page = str(((det.get("match") or {}).get("url")) or pick_catalog_page_url(results, mpn) or "").strip()
    pdf = pick_best_datasheet_url(results, mpn)
    lines = [f"Verified Rochester catalogue data for **{det['read']('Manufacturer OPN') or mpn}**:", ""]
    if page:
        lines += [f"[Product page]({page})", ""]
    ds = format_datasheet_markdown_section(mpn, (pdf or {}).get("url"))
    if ds:
        lines += [ds, ""]
    lines.append(det["table"])
    return "\n".join(lines).strip()


def _resolve_catalog_mpn_for_recall(messages=None, user_query: str = "", topic_hint: str = "") -> str:
    from ..shared.conversation_context import resolve_likely_corrected_part_from_thread, resolve_part_from_last_assistant
    from_thread = resolve_likely_corrected_part_from_thread(messages, user_query) or resolve_part_from_last_assistant(messages, user_query)
    hint = str(topic_hint or "").strip()
    if from_thread:
        return from_thread
    return hint if hint and is_part_like_token(hint) else ""


def _user_entered_part_before_recall(messages=None, user_query: str = "") -> str:
    from ..shared.conversation_context import pick_message_scope_for_search
    history = [m for m in pick_message_scope_for_search(messages, user_query) if (m or {}).get("role") == "user"][:-1]
    for m in reversed(history):
        p = (extract_part_candidates(str(m.get("content") or ""), max=1) or [""])[0]
        if p and is_part_like_token(p):
            return p
    return ""


def build_rochester_prior_answer_recall_answer(messages=None, user_query: str = "", topic_hint: str = "") -> str:
    """"What part number did you find?" — one MPN from the active topic, conversational tone."""
    from ..shared.conversation_context import is_typo_clarification_follow_up
    from ..shared.part_numbers import normalize_part_key
    q = str(user_query or "").strip()
    listed = _resolve_catalog_mpn_for_recall(messages, user_query, topic_hint)
    if not listed:
        return ""
    entered = _user_entered_part_before_recall(messages, user_query)
    ek, lk = normalize_part_key(entered), normalize_part_key(listed)
    suffix_fix = bool(entered) and ek != lk and (lk.startswith(ek) or ek.startswith(lk))
    if suffix_fix or is_typo_clarification_follow_up(q):
        typed = f" (you entered **{entered}**)" if entered and ek != lk else ""
        return ("Yes — the character you were missing at the end is what Rochester uses on the full orderable part. "
                f"The exact listing is **{listed}**{typed}.")
    if entered and ek != lk:
        return (f"The closest exact Rochester catalogue line for what you asked about is **{listed}** — not **{entered}** as typed. "
                "Confirm the suffix on the product page before ordering.")
    return f"The full manufacturer part number from our last answer is **{listed}**."


def build_rochester_typo_suffix_follow_up_answer(messages=None, user_query: str = "", topic_hint: str = "", results=None) -> str:
    """"I may have missed a character" — confirm the suffix fix + 2–3 lines on the listed MPN + optional datasheet."""
    from ..shared.grounded_answer_finalize import format_datasheet_markdown_section
    from ..shared.part_numbers import normalize_part_key
    from .evidence_match import pick_best_datasheet_url, pick_catalog_page_url, resolve_catalog_match_for_request
    listed = str(topic_hint or "").strip() or _resolve_catalog_mpn_for_recall(messages, user_query, topic_hint)
    if not listed:
        return ""
    entered = _user_entered_part_before_recall(messages, user_query)
    blurb = _build_listed_part_summary_blurb(results, listed)
    if entered and normalize_part_key(entered) != normalize_part_key(listed):
        opener = (f"Yes — you likely missed a character or suffix at the end of the part number. Rochester lists **{listed}** (you entered "
                  f"**{entered}**). The extra characters usually denote packaging or the full manufacturer OPN.")
    else:
        opener = (f"Yes — the full orderable part on Rochester's catalogue is **{listed}**. It may differ from what you typed by a trailing suffix "
                  "or packaging code.")
    lines = [opener]
    if blurb:
        lines += ["", blurb]
    match = resolve_catalog_match_for_request(results, listed)
    page = match.get("pageUrl") or pick_catalog_page_url(results, listed)
    if page:
        lines += ["", f"[{listed} – Rochester Electronics]({page})"]
    ds = format_datasheet_markdown_section(listed, match.get("pdfUrl") or (pick_best_datasheet_url(results, listed) or {}).get("url"))
    if ds:
        lines += ["", ds]
    lines += ["", f"Does **{listed}** match the component you need? If not, share the full marking from the part or a datasheet scan."]
    return "\n".join(lines).strip()


async def ensure_datasheet_evidence(results=None, part: str = "", client_config=None) -> list:
    from ..catalog.catalog import fetch_rochester_catalog_evidence
    from .evidence_match import pick_best_datasheet_url
    hint = str(part or "").strip()
    merged = list(results) if isinstance(results, list) else []
    if hint and not pick_best_datasheet_url(merged, hint) and ((client_config or {}).get("catalog") or {}).get("type") == "salesforce-commerce":
        try:
            catalog = await fetch_rochester_catalog_evidence(hint, client_config)
        except Exception:  # noqa: BLE001
            catalog = []
        if catalog:
            merged = [*catalog, *merged]
    return merged


def _build_family_datasheet_answer(results=None, designation: str = "") -> str:
    """"Datasheet for 8XC196KB / STM32L152xC": link the datasheet(s) that document the family + matching lines' PDFs."""
    from ..shared.grounded_answer_finalize import datasheet_url_from_result
    from ..shared.part_numbers import normalize_part_key
    from .evidence_match import _document_parts_of_row, family_designation_pattern, pick_best_datasheet_url, resolve_documented_family_match
    family = resolve_documented_family_match(results, designation)
    if not family:
        return ""
    pattern = family_designation_pattern(designation)
    literal = normalize_part_key(designation)
    links, seen = [], set()

    def add(label, url):
        u = str(url or "").strip()
        if not u or not test(r"^https?:\/\/", u, "i"):
            return
        k = u.split("#")[0].lower()
        if k in seen or len(links) >= 4:
            return
        seen.add(k)
        links.append(f"[{label} datasheet (PDF)]({u})")

    for row in results if isinstance(results, list) else []:
        if row.get("sourceType") != "datasheet":
            continue
        blob = normalize_part_key(f"{row.get('snippet') or ''} {row.get('text') or ''}")
        if literal in blob or any(pattern.search(normalize_part_key(p)) for p in _document_parts_of_row(row)):
            add(str(row.get("listProductMpn") or designation).strip(), datasheet_url_from_result(row))
    for listed in family.get("catalogMatches") or []:
        add(listed, (pick_best_datasheet_url(results, listed) or {}).get("url"))
    if not links:
        return ""
    listed = (family.get("catalogMatches") or [])[:8]
    many = len(links) > 1
    intro = (f"**{designation}** is a manufacturer family designation (the \"x\"/\"X\" stands for a variant digit or letter), not a single orderable "
             f"part, so the datasheet{'s' if many else ''} below cover{'' if many else 's'} the family."
             + (f" Rochester catalogue lines in this family: {', '.join(f'**{p}**' for p in listed)} — check the variant's speed grade, package, and "
                "temperature range against the datasheet before ordering." if listed else ""))
    return "\n".join([intro, "", "## Datasheet", "", "\n\n".join(links)])


def build_rochester_datasheet_answer(results=None, part: str = "") -> str:
    """Datasheet turn: PDF section only when verified; otherwise short prose — no empty ## Datasheet."""
    from ..shared.grounded_answer_finalize import format_datasheet_markdown_section
    from .datasheet_link_inject import consolidate_datasheet_markdown
    from .evidence_match import is_family_designation, pick_best_datasheet_url, pick_catalog_page_url
    mpn = str(part or "").strip()
    if is_family_designation(mpn):
        fam = _build_family_datasheet_answer(results, mpn)
        if fam:
            return fam
    ds = format_datasheet_markdown_section(mpn, (pick_best_datasheet_url(results, mpn) or {}).get("url"))
    if ds:
        return consolidate_datasheet_markdown(ds)
    page = pick_catalog_page_url(results, mpn)
    if page:
        return (f"We don't have a datasheet PDF linked for **{mpn}** in our catalogue. Check the [{mpn} product page]({page}) for published specs, "
                "or [contact Rochester](https://www.rocelec.com/contact-us) if you need documentation for an order.")
    return f"We couldn't match **{mpn}** to a catalogue line with a datasheet PDF. Verify the OPN or [contact Rochester](https://www.rocelec.com/contact-us)."


def build_part_identity_confirmation_answer(user_query: str = "", part: str = "", results=None, messages=None) -> str:
    """Confirm the MPN the thread is already using — no catalogue table."""
    from ..shared.conversation_context import resolve_authoritative_listed_mpn_from_thread, resolve_part_from_last_assistant
    from ..shared.part_numbers import normalize_part_key
    from .evidence_match import build_catalog_part_details_table, resolve_evidence_part_match
    mpn = str(part or "").strip() or (extract_part_candidates(user_query, max=1) or [""])[0]
    if not mpn:
        return ""
    ev = resolve_evidence_part_match(results, mpn)
    listed = ev.get("listedPart") or mpn
    read = build_catalog_part_details_table(results, listed)["read"]
    opn, mfr = read("Manufacturer OPN") or listed, read("Manufacturer")
    thread = resolve_authoritative_listed_mpn_from_thread(messages, user_query) or resolve_part_from_last_assistant(messages, user_query) or ""
    if ev.get("exact") or normalize_part_key(opn) == normalize_part_key(mpn):
        parts = [f"Yes — **{opn}** is the correct Rochester catalogue line for this conversation.",
                 f"Rochester lists it under **{mfr}** with manufacturer OPN **{opn}**." if mfr else "",
                 "That matches the part number we have been using in this thread." if thread and normalize_part_key(thread) == normalize_part_key(opn)
                 else "This matches the part number in your question — I am not substituting a different suffix."]
        return " ".join(x for x in parts if x).strip()
    if listed and not ev.get("exact"):
        return (f"Rochester does not show **{mpn}** as an exact OPN; the verified line in catalogue evidence is **{listed}**. If **{listed}** is what you "
                "meant, yes — that is the line I would order.")
    return (f"Yes — we've been discussing **{mpn}** in this thread. I do not have a fresh catalogue match to double-check on this turn, so confirm "
            "the full suffix on the [Rochester product page](https://www.rocelec.com/part/) before ordering.")


def build_rochester_part_availability_answer(results=None, requested_part: str = "", user_query: str = "", messages=None) -> str:
    """"Do you have X?" — exact match vs closest suffix match, no contradictory Yes/No."""
    from ..commerce.pricing_presentation import format_price_tiers_inline, format_usd_amount, parse_published_price_tiers
    from ..intent.product_memory import try_answer_procurement_from_catalog_results
    from ..shared.grounded_answer_finalize import format_datasheet_markdown_section
    from ..util.js import to_locale_en
    from .answer_validate import rochester_no_match_guidance
    from .evidence_match import _pick_closest_match_opener, build_catalog_part_details_table, resolve_catalog_match_for_request
    req = str(requested_part or "").strip()
    match = resolve_catalog_match_for_request(results, req)
    if not match.get("listedPart"):
        return rochester_no_match_guidance(req)
    listed = match["listedPart"]
    if match.get("exact"):
        q = str(user_query or "").strip()
        strict = try_answer_procurement_from_catalog_results(q or f"stock and price for {listed}", listed, results, messages or [])
        if strict:
            return strict
        read = build_catalog_part_details_table(results, req)["read"]
        stock, inv, price = read("Availability"), read("Total inventory on hand"), read("Unit price")
        try:
            inv_num = float(str(inv or "").replace(",", "")) if str(inv or "").strip() else 0.0
        except ValueError:
            inv_num = float("nan")
        lead = [f"Yes — Rochester lists **{listed}**."]
        if inv_num == inv_num and inv_num > 0:
            lead.append(f"**Units on hand (commerce API):** {to_locale_en(inv_num)}.")
            if test(r"out of stock", stock or "", "i") and not test(r"in stock", stock or "", "i"):
                lead.append("StockingOptions shows Out of Stock while inventory is non-zero — confirm orderability with Rochester before placing an order.")
            else:
                lead.append(f"**Availability:** {stock or 'In Stock'}.")
        elif test(r"in stock", stock or "", "i"):
            lead.append(f"**In stock:** Yes{f' (catalogue shows **{inv}** units on hand)' if inv else ''}.")
        elif stock:
            lead.append(f"**Availability:** {stock}.")
        tiers = parse_published_price_tiers(read("Price tiers") or read("Published price tiers"))
        if tiers:
            lead.append(f"**Published tiers:** {format_price_tiers_inline(tiers)}.")
        elif price and not test(r"not shown", price, "i"):
            digits = replace(str(price), r"[^0-9.]", "", "g")
            try:
                amount = format_usd_amount(float(digits) if digits else 0.0)
            except ValueError:
                amount = ""
            lead.append(f"**Unit price (catalogue):** {amount or price}.")
        return " ".join(lead).strip()
    lines = [x for x in (_pick_closest_match_opener(req, listed), "", _build_listed_part_summary_blurb(results, listed)) if x]
    if match.get("pageUrl"):
        lines += ["", f"[{listed} – Rochester Electronics]({match['pageUrl']})"]
    ds = format_datasheet_markdown_section(listed, match.get("pdfUrl"))
    if ds:
        lines += ["", ds]
    lines += ["", f"Does **{listed}** look like the part you meant? If not, share the full manufacturer OPN or a datasheet scan and I can check again."]
    return "\n".join(lines).strip()
