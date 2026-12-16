"""Catalogue stock / volume pricing formatting (port of server/commerce/rochesterPricingPresentation.js)."""
from __future__ import annotations

from ..util.js import is_finite, num, s, to_locale_en
from ..util.jsre import find_all, match_all, replace, rx, search, test

ROCHESTER_UNIT_PRICE_MAX_DECIMALS = 4


def format_count_en(n) -> str:
    v = num(n)
    if not is_finite(v):
        return s(n)
    return to_locale_en(v)


def _infer_fraction_digits(value) -> int:
    v = num(value)
    if not is_finite(v):
        return 2
    st = s(value).strip()
    if "." not in st:
        return 2
    frac = replace(st.split(".")[1], r"0+$", "")
    if not frac:
        return 2
    return min(max(len(frac), 2), ROCHESTER_UNIT_PRICE_MAX_DECIMALS)


def format_usd_amount(amount, max_fraction_digits: int = ROCHESTER_UNIT_PRICE_MAX_DECIMALS) -> str:
    v = num(amount)
    if not is_finite(v):
        return s(amount)
    inferred = _infer_fraction_digits(amount)
    max_frac = min(max(2, num(max_fraction_digits) or inferred or ROCHESTER_UNIT_PRICE_MAX_DECIMALS), ROCHESTER_UNIT_PRICE_MAX_DECIMALS)
    min_frac = min(2, int(max_frac))
    return f"${to_locale_en(v, min_frac, int(max_frac))}"


_TIER_RE = r"(\d[\d,]*)(?:\s*[-–]\s*(\d[\d,]*))?(\+)?\s*@\s*\$?\s*([0-9]+(?:\.[0-9]+)?)"


def parse_published_price_tiers(raw="") -> list[dict]:
    tiers = []
    for m in match_all(_TIER_RE, str(raw or ""), "g"):
        mn = num(m.group(1).replace(",", ""))
        mx = num(m.group(2).replace(",", "")) if m.group(2) else None
        price = num(m.group(4))
        if not is_finite(mn) or mn < 1 or not is_finite(price) or price <= 0:
            continue
        tiers.append({"minQuantity": mn, "maxQuantity": mx if is_finite(mx) else None, "unitPrice": price})
    tiers.sort(key=lambda t: t["minQuantity"])
    return tiers


def tier_range_label(tier) -> str:
    if not tier:
        return ""
    if tier.get("maxQuantity") is None:
        return f"{format_count_en(tier['minQuantity'])}+"
    return f"{format_count_en(tier['minQuantity'])}–{format_count_en(tier['maxQuantity'])}"


def format_price_tiers_markdown_table(tiers=None, heading: str = "## Volume pricing") -> str:
    lst = tiers if isinstance(tiers, list) else []
    if not lst:
        return ""
    lines = ["", heading, "", "| Quantity | Unit price |", "| --- | --- |"]
    lines += [f"| {tier_range_label(t)} | {format_usd_amount(t['unitPrice'])} |" for t in lst]
    return "\n".join(lines)


def format_normalized_tiers_markdown_table(tiers=None) -> str:
    lst = [{"minQuantity": t["minQuantity"], "maxQuantity": t.get("maxQuantity"), "unitPrice": t["unitPrice"]}
           for t in (tiers if isinstance(tiers, list) else [])
           if t and is_finite(t.get("minQuantity")) and is_finite(t.get("unitPrice"))]
    return format_price_tiers_markdown_table(lst)


def format_price_tiers_inline(tiers=None) -> str:
    lst = tiers if isinstance(tiers, list) else parse_published_price_tiers(tiers)
    return " · ".join(f"{tier_range_label(t)} @ {format_usd_amount(t['unitPrice'])}" for t in lst)


def format_commerce_number_runs(text="") -> str:
    out = str(text or "")
    out = replace(out, r"In Stock\s*\(\s*(\d{1,12})\s*\)", lambda m: f"In Stock ({format_count_en(num(m.group(1)))})", "gi")
    out = replace(out, r"\bTotal inventory on hand:\s*(\d{1,12})\b", lambda m: f"Total inventory on hand: {format_count_en(num(m.group(1)))}", "gi")
    out = replace(out, r"\b(\d{4,12})\s+units?\b", lambda m: f"{format_count_en(num(m.group(1)))} units", "gi")
    return out


VOLUME_PRICING_TABLE_RE = r"(?:\n|^)(?:#{1,3}\s*Volume pricing[^\n]*\n+)?\|[^\n]*\bQuantity\b[^\n]*\|[^\n]*\bUnit\s+[Pp]rice[^\n]*\|\s*\n\|[^\n]+\|\s*\n(?:\|[^\n]+\|\s*\n)+"


def dedupe_volume_pricing_markdown(text="") -> str:
    out = str(text or "")
    matches = list(match_all(VOLUME_PRICING_TABLE_RE, out, "g"))
    if len(matches) <= 1:
        return out
    keep_last = matches[-1].group(0).strip()
    out = replace(out, VOLUME_PRICING_TABLE_RE, "\n", "g")
    m = search(r"\n##\s*Datasheet\b", out, "i")
    if m:
        i = m.start()
        out = f"{out[:i].rstrip()}\n\n{keep_last}\n{out[i:].lstrip()}"
    else:
        out = f"{out.rstrip()}\n\n{keep_last}"
    return replace(out, r"\n{3,}", "\n\n", "g").rstrip()


def _append_table_if_missing(body="", table="") -> str:
    b = str(body or "")
    t = str(table or "").strip()
    if not t or t.strip() in b:
        return b
    if test(r"\|\s*Quantity\s*\|[^\n]*\bUnit\s+[Pp]rice", b, "i") and "| Quantity |" in t:
        return b
    return f"{b.rstrip()}{'' if t.startswith(chr(10)) else chr(10)}{t}".rstrip()


def transform_inline_price_tier_content(text="") -> str:
    out = format_commerce_number_runs(str(text or ""))

    def tier_list(m):
        full, cell = m.group(0), m.group(1)
        tiers = parse_published_price_tiers(cell)
        if not tiers:
            return full.replace(cell, format_commerce_number_runs(cell), 1)
        return f"| Volume pricing | See table below |{format_price_tiers_markdown_table(tiers)}"

    out = replace(out, r"\|\s*Price[- ]tier list\s*\|\s*([^|\n]+)\|", tier_list, "gi")

    def tiers_cell(m):
        pre, cell, post = m.group(1), m.group(2), m.group(3)
        tiers = parse_published_price_tiers(cell)
        if not tiers:
            return f"{pre}{format_commerce_number_runs(cell.strip())}{post}"
        return f"{pre}See volume pricing table below{post}{format_price_tiers_markdown_table(tiers)}"

    out = replace(out, r"(\|\s*Price tiers\s*\|\s*)([^|\n]+)(\s*\|)", tiers_cell, "gi")
    lm = search(r"(?:^|\n)Price tiers:\s*([^\n]+)", out, "i")
    if lm and not test(r"\|\s*Quantity\s*\|\s*Unit price", out, "i"):
        tiers = parse_published_price_tiers(lm.group(1))
        if len(tiers) >= 2:
            out = out.replace(lm.group(0), "\nSee volume pricing below.", 1)
            out = _append_table_if_missing(out, format_price_tiers_markdown_table(tiers))
    if not test(r"\|\s*Quantity\s*\|\s*Unit\s+[Pp]rice", out, "i"):
        blob = parse_published_price_tiers(out)
        if len(blob) >= 3 and test(r"\d+\s*[-–]\s*\d+\s*@", out):
            out = _append_table_if_missing(out, format_price_tiers_markdown_table(blob))
    return dedupe_volume_pricing_markdown(out)


__all__ = ["format_count_en", "format_usd_amount", "parse_published_price_tiers", "tier_range_label", "format_price_tiers_markdown_table",
           "format_normalized_tiers_markdown_table", "format_price_tiers_inline", "format_commerce_number_runs",
           "dedupe_volume_pricing_markdown", "transform_inline_price_tier_content", "find_all", "rx"]
