"""Per-product conversation memory (port of server/intent/rochesterProductMemory.js).

Stage 1: turn-classification predicates; stage 2 (below): the per-MPN memory store and
the deterministic memory answers.
"""
from __future__ import annotations

from ..shared.conversation_entities import (is_comparison_or_plural_reference_query, is_ordinal_product_reference_query,
                                            parse_requested_unit_count as _parse_requested_unit_count_shared)
from ..util.jsre import find_all, replace, search, split, test
from .engineering_signals import (has_loose_procurement_keyword, is_engineering_how_many_question,  # noqa: F401
                                  is_engineering_spec_numeric_turn, is_procurement_keyword_in_technical_context,
                                  mask_engineering_how_much)


def _ctx():
    from ..shared import conversation_context as c
    return c


def is_facet_attribute_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 240:
        return False
    if _ctx().is_attribute_facet_question(q) or is_ordinal_product_reference_query(q):
        return True
    if test(r"\b(who|what)\s+is\b", q, "i") and test(r"\b(manufacturer|category|package|rohs|description|voltage)\b", q, "i"):
        return True
    if requires_fresh_catalog_search(q):
        return False
    if test(r"\b(stock|availability|price|pricing|inventory|in stock|units available)\b", q, "i"):
        return False
    if test(r"\b(full|complete|all)\s+(spec|detail)", q, "i") or test(r"\b(give|show|list|tell me)\s+(me\s+)?(the\s+)?(spec|detail)", q, "i"):
        return False
    if is_comparison_or_plural_reference_query(q) and not test(r"\b(its|their)\b", q, "i"):
        return False
    return ((test(r"\b(this|that)\s+product\b", q, "i") and test(r"\b(rohs|lead[- ]?free|package|compliant|eccn|hts)\b", q, "i"))
            or (test(r"\b(is that|is this|is it)\b", q, "i") and test(r"\bpart\b", q, "i")
                and test(r"\b(stmicro|stmicroelectronics|manufacturer|made by)\b", q, "i"))
            or test(r"\b(is|are)\b[\s\S]{0,50}\brohs\b", q, "i")
            or test(r"\b(what is|what's|and)\s+(its|their|the)\s+(category|package|manufacturer|rohs|description|voltage|frequency|memory|price|stock)\b", q, "i")
            or test(r"\bwhat about\s+(its|their|the)\s+(category|package|manufacturer|rohs|description|voltage|frequency|memory)\b", q, "i")
            or test(r"\b(its|their)\s+(category|package|manufacturer|rohs|voltage|frequency|memory|price|stock)\b", q, "i")
            or test(r"\bwhat was its\s+(category|package|price|stock|voltage)\b", q, "i")
            or test(r"\boperating voltage\b", q, "i"))


def is_stock_or_price_follow_up(text: str = "") -> bool:
    q = mask_engineering_how_much(str(text or "").strip()).lower()
    if not q or len(q) > 160 or is_engineering_how_many_question(text):
        return False
    if is_commerce_confirmation_follow_up(text) or is_commerce_pricing_table_follow_up(text) or is_stock_price_table_request(text):
        return True
    return (test(r"\b(stock|availability|price|pricing|inventory|in stock|how many|units available|cost)\b", q)
            or test(r"\bhow much\b", q) or test(r"\bwhat would (?:be )?(?:the )?(?:that|it|this )?cost\b", q)
            or test(r"\bwhat(?:'s| is) the (cost|price)\b", q) or test(r"\bwhat(?:'s| is) (?:its?|their) (?:the )?(cost|price)\b", q))


def is_stock_inventory_confirmation_question(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 240 or not test(r"\b(are you sure|you sure|really|actually|confirm)\b", q, "i"):
        return False
    return (test(r"\b(?:you|we|they|there)\s+(?:have|got)\b", q, "i") or test(r"\b(?:that|this)\s+\d[\d,]*\s*units?\b", q, "i")
            or (test(r"\b\d[\d,]*\s*units?\b", q, "i") and test(r"\b(?:have|inventory|stock|available|on hand)\b", q, "i")))


def is_inventory_availability_question(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 220 or is_stock_inventory_confirmation_question(q):
        return False
    if test(r"\b(are you sure|you sure|correct|verify|right)\b", q, "i") and test(r"\b(price|pricing|cost)\b", q, "i"):
        return False
    if test(r"\b(?:is it|are they|is this)\s+(?:still\s+)?(?:available|in stock|orderable)\b", q, "i"):
        return True
    if test(r"\b(?:do you|have you)\s+have\s+(?:enough\s+)?(?:stock|inventory)\b", q, "i"):
        return True
    if test(r"\b(?:enough|sufficient)\s+stock\b", q, "i") or test(r"\bstock\s+for\s+\d", q, "i"):
        return True
    return test(r"\bavailability\b", q, "i") and not test(r"\b(price|pricing|cost|tier)\b", q, "i")


def is_commerce_confirmation_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 200 or is_inventory_availability_question(q):
        return False
    if is_stock_inventory_confirmation_question(q):
        return True
    price = test(r"\b(price|pricing|cost)\b", q, "i")
    stock = test(r"\b(stock|inventory|in stock|out of stock)\b", q, "i")
    if price and test(r"\b(are you sure|you sure|give\s+correct|correct)\b", q, "i"):
        return True
    if price and test(r"\b(?:is (?:that|this|it) (?:the )?)?correct\b", q, "i"):
        return True
    if test(r"\b(?:is (?:that|this) )?(?:the )?correct (?:price|pricing)\b", q, "i") or test(r"\bcorrect price\b", q, "i"):
        return True
    if _ctx().is_denial_reassurance_follow_up(q) and not price and not stock:
        return False
    sure = test(r"\b(are you sure|you sure)\b", q, "i")
    return ((sure and price) or (sure and stock) or (test(r"\b(is that (the )?right|give\s+correct)\b", q, "i") and price)
            or (test(r"\b(right now|currently|at the moment)\b", q, "i") and stock))


def is_bare_quantity_price_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 56 or is_stock_inventory_confirmation_question(q) or is_engineering_spec_numeric_turn(q):
        return False
    if test(r"\bhow\s+much\b", q, "i") or test(r"\b(?:price|cost|pricing)\s+(?:of|for)\b", q, "i"):
        return False
    return test(r"^(?:and\s+)?for\s+\d{1,9}\b", q, "i") or test(r"^(?:what|how)\s+about\s+\d{1,9}\b", q, "i")


def is_commerce_pricing_table_follow_up(text: str = "") -> bool:
    q = str(text or "").strip().lower()
    if is_complete_pricing_break_request(text) or is_stock_price_table_request(text):
        return True
    if test(r"\b(give\s+me|show\s+me|show)\b", q) and test(r"\btable\b", q):
        if test(r"\b(price|pricing|tier|break|stock|unit|volume)\b", q) or test(r"\d\s*[-–]\s*\d", q) or test(r"\bfrom\s+\d", q):
            return True
    return test(r"\btable\b", q) and test(r"\b(range|tier|break|pricing|price)\b", q)


def is_complete_pricing_break_request(text: str = "") -> bool:
    q = str(text or "").strip().lower()
    if not q or len(q) > 280:
        return False
    if test(r"\b(price|pricing)\s*breaks?\b", q) or test(r"\ball\s+(?:the\s+)?(?:price|pricing)\s*(?:tiers?|breaks?|levels?|steps?)\b", q):
        return True
    if test(r"\b(volume|quantity)\s+pricing\b", q) and test(r"\btiers?\b", q):
        return True
    return (test(r"\b(price|pricing|tier|break)\b", q) and test(r"\b(?:from|starting)\b", q)
            and (test(r"\bto\b", q) or test(r"\d\s*[-–]\s*\d", q)))


def is_stock_price_table_request(text: str = "") -> bool:
    q = str(text or "").strip().lower()
    if is_complete_pricing_break_request(text):
        return True
    return test(r"\b(table|tier(?:s)?|breakdown|price\s*list)\b", q) and test(r"\b(price|pricing|stock|availability|inventory|unit)\b", q)


def is_quantity_comparison_request(text: str = "") -> bool:
    q = str(text or "").strip()
    return test(r"\bcompare\b", q, "i") and len(find_all(r"\b\d[\d,]*\b", q, "g")) >= 2 and test(r"\b(price|pricing|cost|units?|qty|quantity)\b", q, "i")


def parse_requested_unit_count(text: str = ""):
    raw = str(text or "")
    if is_engineering_spec_numeric_turn(raw):
        return None
    shared = _parse_requested_unit_count_shared(raw)
    if shared:
        return shared
    q = replace(raw, r",", "", "g")
    for p in (r"\b(\d{1,9})\s*(?:units?|pcs|pieces?|qty)\b",
              r"\b(?:need|order|buy|want|purchase|require)\s+(?!to\b)(?:about|around|approximately\s+)?(\d{1,9})\b",
              r"\b(\d{1,9})\s*[- ]?\s*(?:unit|units)\s*build\b", r"\bfor\s+(\d{1,9})\b"):
        m = search(p, q, "i")
        if m:
            return int(m.group(1))
    return None


def is_procurement_quantity_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 220 or is_engineering_spec_numeric_turn(q):
        return False
    if is_bare_quantity_price_follow_up(q) or parse_requested_unit_count(q) or test(r"\bneed\s+[\d,]+", q, "i"):
        return True
    for p in (r"\b(?:what|how much)\s+(?:would|will|does)\s+(?:be\s+)?(?:the\s+)?(?:total\s+)?cost\b",
              r"\b(?:what|how much)\s+(?:would|will|does)\s+(?:that|it|this)\s+(?:cost|be)\b",
              r"\bhow\s+much\s+(?:is|for|would)\s+(?:that|it|this|the\s+cost)\b",
              r"\b(?:what(?:'s|\s+is)\s+(?:the\s+)?)?(?:total|extended)\s+cost\b",
              r"\b(?:what(?:'s|\s+is)\s+(?:the\s+)?)extended\s+price\b",
              r"\b(whole|full|entire|all)\s+(of\s+the\s+)?quantity\b", r"\bcan\s+you\s+supply\b",
              r"\bfor\s+\d[\d,]*\b(?![.,]\d|\s*[a-zµΩ°%])"):
        if test(p, q, "i"):
            return True
    return (test(r"\b(supply(?!\s+(?:current|voltage|rail|range|pin|rejection|side|sequenc\w*))|fulfill|ship|allocate)\b", q, "i")
            and test(r"\b(whole|full|all|quantity|that many|those)\b", q, "i"))


MANUFACTURER_LIST_FILTER_HINTS = [
    (r"\bstmicro(?:electronics)?\b|\bst\s+micro\b", "STMicroelectronics"),
    (r"\banalog\s+devices\b|\b(?:^|\s)adi(?:\s|$)", "Analog Devices"),
    (r"\btexas\s+instruments\b", "Texas Instruments"),
    (r"\bnational\s+semiconductor\b", "National Semiconductor"),
    (r"\brenesas\b", "Renesas"),
    (r"\binfineon\b", "Infineon"),
    (r"\bmicrochip\b", "Microchip"),
    (r"\bnxp\b", "NXP"),
]


def manufacturer_filter_label_from_query(q: str = "") -> str:
    return next((label for p, label in MANUFACTURER_LIST_FILTER_HINTS if test(p, q, "i")), "")


def is_datasheet_for_prior_list_cheapest_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    return test(r"\b(datasheet|data\s*sheet|pdf)\b", q, "i") and test(r"\b(cheapest|lowest\s+price|least\s+expensive|lowest\s+cost)\b", q, "i")


def is_prior_product_list_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 200:
        return False
    if is_datasheet_for_prior_list_cheapest_follow_up(q):
        return True
    if test(r"\bany\b", q, "i") and test(r"\bfrom\b", q, "i") and manufacturer_filter_label_from_query(q):
        return True
    if test(r"\b(cheapest|lowest price|least expensive|most expensive|highest price|priciest|lowest cost)\b", q, "i"):
        return True
    if test(r"\b(only\s+show|show\s+only|filter\s+to|limit\s+to)\b[\s\S]{0,40}\b(in\s*stock|stock)\b", q, "i") or test(r"^\s*only\s+in[- ]?stock\s*$", q, "i"):
        return True
    return test(r"\bwhich\s+(one|part)\b", q, "i") and test(r"\b(cheap|price|stock|cost)\b", q, "i")


def facet_field_from_query(user_query: str = "") -> str:
    q = str(user_query).lower()
    if (test(r"\b(is that|is this|is it)\b", q) and test(r"\bpart\b", q)
            and (test(r"\b(stmicro|stmicroelectronics|manufacturer|made by)\b", q) or manufacturer_filter_label_from_query(user_query))):
        return "manufacturer_confirm"
    for p, f in ((r"operating voltage|voltage rating|\bvoltage\b", "voltage"), (r"frequency", "frequency"), (r"memory|capacity", "memory"),
                 (r"category", "category")):
        if test(p, q):
            return f
    if "package" in q and "packaging" not in q:
        return "package"
    for p, f in ((r"packaging", "packaging"), (r"manufacturer", "manufacturer"), (r"rohs", "rohs"), (r"lead[- ]?free", "leadFree"),
                 (r"description", "description"), (r"price|pricing", "price"), (r"stock|availability|inventory", "stock"),
                 (r"eccn", "eccn"), (r"hts", "hts")):
        if test(p, q):
            return f
    return ""


def requires_fresh_catalog_search(text: str = "") -> bool:
    q = str(text or "").strip().lower()
    if is_prior_product_list_follow_up(text):
        return False
    if is_ordinal_product_reference_query(text) and facet_field_from_query(text):
        return False
    if test(r"\bwithout\s+(performing\s+)?(another\s+)?search\b", q) or test(r"\bfrom (our |the )?conversation\b", q):
        return False
    if (test(r"\b(what was|what is|what's|who is)\s+(?:the\s+)?(manufacturer|package|category|rohs)\b", q)
            and not test(r"\b(current|latest|now|today)\s+(stock|availability|price)\b", q)):
        return False
    if test(r"\b(is that|is this|is it)\b", q) and test(r"\bpart\b", q) and test(r"\b(stmicro|stmicroelectronics|manufacturer|made by)\b", q):
        return False
    if not test(r"\b(stock|availability|price|pricing|inventory|in stock|units available|how many)\b", q):
        return False
    if (test(r"\b(you said|you told|earlier you|from (your )?last answer|what was (the )?stock|what was (the )?price)\b", q)
            and not test(r"\b(current|latest|now|today|right now|updated|live)\b", q)):
        return False
    return True


# ─── Stage 2: per-MPN memory store + deterministic memory answers ─────────────────────────────────
# Imports are local to the functions that need them (pricing / conversation modules import this one).

def _extract_last_user_query(messages=None) -> str:
    last = next((m for m in reversed(messages or []) if (m or {}).get("role") == "user"), None)
    return str(last.get("content") or "").strip() if last else ""


FACET_LABEL = {
    "partNumber": "Part Number", "rochesterSku": "Rochester SKU", "manufacturer": "Manufacturer", "category": "Category",
    "technologySubcategory": "Technology Subcategory", "technologyGroup": "Technology Group", "genericPn": "Generic PN",
    "lifecycle": "Manufacturer life cycle", "package": "Package", "packaging": "Packaging", "description": "Description",
    "msl": "Moisture sensitivity", "rohs": "RoHS", "leadFree": "Lead-free", "stock": "Stock", "price": "Price",
    "priceTiers": "Published price tiers", "voltage": "Voltage", "frequency": "Frequency", "memory": "Memory", "eccn": "ECCN",
    "hts": "HTS", "tls360": "TLS360",
}
COMPARISON_ROW_KEYS = ["category", "package", "manufacturer", "memory", "voltage", "frequency", "price", "stock", "rohs", "leadFree", "description"]


def _parts(text, n=1) -> list[str]:
    from ..shared.part_numbers import extract_part_candidates
    return extract_part_candidates(str(text or ""), max=n)


def _key(part) -> str:
    from ..shared.part_numbers import normalize_part_key
    return normalize_part_key(part)


def _empty_record(part: str = "") -> dict:
    return {"partNumber": part, "fields": {}}


def _norm_value(raw="") -> str:
    return replace(replace(str(raw or ""), r"\s+", " ", "g"), r"\s+\.", ".", "g").strip()


def _values_equal(a, b) -> bool:
    return _norm_value(a).lower() == _norm_value(b).lower()


def assign_product_field(rec, field_key, raw_value) -> None:
    """Add a value to one product field; keep prior values; record conflicts instead of overwriting."""
    if not rec or not field_key:
        return
    val = _norm_value(raw_value)
    if not val or test(r"^unknown$|^not listed$|^n\/a$", val, "i"):
        return
    bucket = rec["fields"].setdefault(field_key, {"values": []})
    if any(_values_equal(v, val) for v in bucket["values"]):
        return
    bucket["values"].append(val)
    if field_key == "partNumber":
        rec["partNumber"] = bucket["values"][0]


def get_field_values(rec, field_key) -> list[str]:
    return list((((rec or {}).get("fields") or {}).get(field_key) or {}).get("values") or [])


def get_primary_field(rec, field_key) -> str:
    vals = get_field_values(rec, field_key)
    return vals[0] if vals else ""


_LABEL_KEYS = [
    (r"^manufacturer opn$|^part number$|^opn$", "partNumber"), (r"rochester sku|^sku$", "rochesterSku"), (r"^manufacturer$", "manufacturer"),
    (r"^category$", "category"), (r"technology\s*subcategory", "technologySubcategory"), (r"technology\s*group", "technologyGroup"),
    (r"^generic\s*pn$", "genericPn"), (r"manufacturer\s*life\s*cycle|life\s*cycle", "lifecycle"), (r"^package$", "package"),
    (r"^description$", "description"), (r"moisture\s*sensitivity", "msl"), (r"^rohs$", "rohs"), (r"lead[- ]?free", "leadFree"),
    (r"availability|^stock", "stock"), (r"inventory on hand|total inventory", "stock"), (r"price\s*(?:tiers?|breaks?|ranges?)", "priceTiers"),
    (r"price|pricing", "price"), (r"packaging", "packaging"), (r"^voltage|^operating voltage", "voltage"), (r"^frequency", "frequency"),
    (r"^memory|memory capacity", "memory"), (r"^eccn$", "eccn"), (r"^hts$", "hts"), (r"^tls360$", "tls360"),
]


def _field_key_from_label(label="") -> str:
    lab = replace(str(label), r"\*+", "", "g").strip().lower()
    return next((k for p, k in _LABEL_KEYS if test(p, lab)), "")


def _record_for_part(memory, part):
    key = _key(part)
    if not key:
        return None
    if key not in memory["byPart"]:
        memory["byPart"][key] = _empty_record(part)
    return memory["byPart"][key]


def _ingest_catalog_snippet(memory, part, snippet="") -> None:
    rec = _record_for_part(memory, part)
    if not rec or not snippet:
        return
    for line in str(snippet).split("\n"):
        t = line.strip()
        if test(r"\blast\s*time\s*(buy|ship)\b", t, "i"):
            continue
        m = search(r"^([^:]+):\s*(.+)$", t)
        if not m:
            continue
        fk = _field_key_from_label(m.group(1))
        if fk:
            assign_product_field(rec, fk, m.group(2))


_LINE_LABEL_PATTERNS = [
    ("manufacturer", r"\bmanufacturer\s*:\s*([^|—–,\n]+)"), ("package", r"\bpackage\s*:\s*([^|—–,\n]+)"),
    ("category", r"\bcategory\s*:\s*([^|—–,\n]+)"), ("stock", r"\b(?:stock|availability)\s*:\s*([^|—–,\n]+)"),
    ("price", r"\b(?:price|pricing)\s*:\s*([^|—–,\n]+)"), ("rohs", r"\brohs\s*:\s*([^|—–,\n]+)"),
    ("description", r"\bdescription\s*:\s*([^|—–,\n]+)"),
]


def _ingest_attributes_for_list_line(memory, line_text="", part="") -> None:
    """Bind labeled/em-dash attributes on one list line to a single MPN."""
    rec = _record_for_part(memory, part)
    if not rec or not line_text:
        return
    assign_product_field(rec, "partNumber", part)
    for fk, p in _LINE_LABEL_PATTERNS:
        m = search(p, line_text, "i")
        if m:
            assign_product_field(rec, fk, replace(m.group(1), r"\*+", "", "g").strip())
    if get_primary_field(rec, "manufacturer"):
        return
    m = search(r"[—–-]\s*\*?\*?\s*([^—–|*\n]{2,80}?)\s*(?:\*?\*?\s*[—–-]\s*Package\s*:|$)", line_text, "i")
    if m:
        value = replace(m.group(1), r"\*+", "", "g").strip()
        if value and not _parts(value):
            assign_product_field(rec, "manufacturer", value)


def _cells(line) -> list[str]:
    return [c.strip() for c in line.strip().split("|") if c.strip()]


def _ingest_product_listing_table(memory, body="") -> None:
    from ..shared.conversation_entities import parse_product_listing_table_header
    cols = None
    for line in str(body).split("\n"):
        if "|" not in line.strip():
            continue
        cells = _cells(line)
        if len(cells) < 3 or all(test(r"^:?-{3,}:?$", c) for c in cells):
            continue
        if test(r"part\s*number", " ".join(cells), "i"):
            cols = parse_product_listing_table_header(cells)
            continue
        if not cols or not test(r"^\d+$", cells[0]):
            continue
        idx = cols["part"] if cols.get("part", -1) >= 0 else 1
        found = _parts(cells[idx] if idx < len(cells) else "")
        if not found:
            continue
        rec = _record_for_part(memory, found[0])
        assign_product_field(rec, "partNumber", found[0])
        for fk in ("manufacturer", "package", "category", "description", "stock", "price"):
            i = cols.get(fk, -1)
            if 0 <= i < len(cells) and cells[i]:
                assign_product_field(rec, fk, cells[i])


_PROSE_KV = (r"^\s*(?:[-*]\s*)?(?:\*\*)?(Category|Package|Manufacturer|Product family|RoHS|Availability|Stock|Price|Pricing|Voltage|Frequency|"
             r"Memory|Lead[- ]?free|Life[- ]?cycle)(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.+)$")


def _ingest_prose_product_sections(memory, body="") -> None:
    """Per-MPN prose blocks (## MPN or standalone MPN line + Manufacturer: …)."""
    for chunk in split(str(body or ""), r"\n(?=#{1,3}\s+[A-Z0-9]|\n[A-Z0-9][A-Z0-9._\-/]{5,}\s*\n)"):
        lines = chunk.strip().split("\n")
        head = lines[0].strip()
        h = search(r"^#{1,3}\s+(.+)$", head)
        found = _parts(h.group(1) if h else head)
        if not found:
            continue
        rec = _record_for_part(memory, found[0])
        assign_product_field(rec, "partNumber", found[0])
        for line in lines[1:]:
            m = search(_PROSE_KV, line.strip(), "i")
            if not m:
                continue
            fk = _field_key_from_label(m.group(1))
            if fk:
                assign_product_field(rec, fk, replace(m.group(2), r"\*+\s*$", "").strip())
            elif test(r"product family", m.group(1), "i"):
                assign_product_field(rec, "category", m.group(2).strip())


_KV_LINE = (r"(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*)?(Category|Package|Manufacturer|RoHS|Availability|Stock|Price|Pricing|Voltage|Frequency|Memory|"
            r"Lead[- ]?free)(?:\*\*)?\s*:\s*(?:\*\*)?\s*([^\n|]+)")


def _ingest_assistant_text(memory, text="", hint_part="") -> None:
    from ..util.jsre import rx
    body = replace(replace(str(text), r"\n##\s*Related questions[\s\S]*$", "", "i"), r"\n##\s*Datasheet[\s\S]*$", "", "i").strip()
    _ingest_product_listing_table(memory, body)
    _ingest_prose_product_sections(memory, body)
    parts = _parts(body, 4)
    primary = hint_part or (parts[0] if parts else "")
    for line in body.split("\n"):
        t = line.strip()
        numbered = search(r"^(\d+)[.)]\s+(.+)$", t)
        bullet = search(r"^(?:[-*•]|•)\s+(.+)$", t)
        segment = numbered.group(2) if numbered else bullet.group(1) if bullet else ""
        if segment:
            lp = _parts(segment)
            if lp:
                _ingest_attributes_for_list_line(memory, segment, lp[0])
        dash = search(r"^([A-Z0-9][A-Z0-9._\-/]{4,})\s*[—–-]\s+(.+)$", t)
        if dash:
            _ingest_attributes_for_list_line(memory, t, dash.group(1))
    table_cols: list[str] = []
    for line in body.split("\n"):
        if "|" not in line.strip():
            continue
        cells = _cells(line)
        if len(cells) < 2:
            continue
        if test(r"^attribute$", cells[0], "i"):
            table_cols = [(_parts(c) or [""])[0] for c in cells[1:]]
            continue
        if all(test(r"^:?-{3,}:?$", c) for c in cells):
            continue
        fk = _field_key_from_label(cells[0])
        if not fk:
            table_cols = []
            continue
        if table_cols and len(cells) > 2:
            for i in range(1, len(cells)):
                rp = table_cols[i - 1] if i - 1 < len(table_cols) else ""
                if not rp or not cells[i] or test(r"^not available$", cells[i], "i"):
                    continue
                assign_product_field(_record_for_part(memory, rp), fk, cells[i])
            continue
        row_part = cells[1] if fk == "partNumber" else ((_parts(" ".join(cells)) or [""])[0] or primary)
        rec = _record_for_part(memory, row_part or primary)
        if not rec:
            continue
        assign_product_field(rec, fk, cells[1])
    if primary:
        rec = _record_for_part(memory, primary)
        if rec:
            for m in rx(_KV_LINE, "gi").finditer(body):
                fk = _field_key_from_label(m.group(1))
                if fk:
                    assign_product_field(rec, fk, replace(m.group(2), r"\*+\s*$", ""))
        _ingest_commerce_prose(memory, body, primary)
    mem = search(r"\b(\d+\s*k\s*[×x]\s*\d+|\d+\s*kb(?:it)?|\d+\s*mb)\b", body, "i")
    if primary and mem:
        assign_product_field(_record_for_part(memory, primary), "memory", mem.group(0))
    if primary:
        _record_for_part(memory, primary)


def _ingest_commerce_prose(memory, body="", part="") -> None:
    """Commerce-style assistant prose (stock/price sentences without "Stock:" labels)."""
    rec = _record_for_part(memory, part)
    if not rec or not body:
        return
    t = str(body)
    m = search(r"\blists?\s+([\d,]+)\s+in stock\b", t, "i")
    if m:
        assign_product_field(rec, "stock", m.group(1).replace(",", ""))
    m = search(r"\b([\d,]+)\s+units?\s+in stock\b", t, "i")
    if m and not get_primary_field(rec, "stock"):
        assign_product_field(rec, "stock", m.group(1).replace(",", ""))
    if not get_primary_field(rec, "stock"):
        m = search(r"\b([\d,]+)\s+in stock\b", t, "i")
        if m:
            assign_product_field(rec, "stock", m.group(1).replace(",", ""))
    m = search(r"\bat\s+\$([\d,.]+)\s+each\b", t, "i")
    if m:
        assign_product_field(rec, "price", f"${m.group(1)}")
    m = search(r"unit price is \*\*\$([\d,.]+)\*\*", t, "i")
    if m and not get_primary_field(rec, "price"):
        assign_product_field(rec, "price", f"${m.group(1)}")
    m = search(r"\*\*\$([\d,.]+)\*\*\s*\([^)]*quantity tier\)", t, "i")
    if m and not get_primary_field(rec, "price"):
        assign_product_field(rec, "price", f"${m.group(1)}")


def _new_memory(user_part_order=None, active_part="") -> dict:
    return {"byPart": {}, "userPartOrder": list(user_part_order or []), "assistantProductOrder": [], "activePart": active_part}


def _priced(memory, order) -> list[tuple[str, float]]:
    out = []
    for part in order:
        p = _parse_unit_price_usd(get_primary_field(get_product_record(memory, part), "price"))
        if p is not None:
            out.append((part, p))
    return out


def build_rochester_product_memory(messages=None) -> dict:
    """Build memory from the full thread (each MPN keeps its own attribute map)."""
    from ..shared.conversation_context import collect_canonical_assistant_product_order
    from ..shared.conversation_entities import collect_recent_assistant_product_order, collect_user_introduced_parts
    from ..shared.conversation_entity_resolve import resolve_active_part_for_follow_up
    lst = messages if isinstance(messages, list) else []
    memory = {"byPart": {}, "userPartOrder": collect_user_introduced_parts(lst), "assistantProductOrder": collect_recent_assistant_product_order(lst),
              "activePart": "", "previousPart": ""}
    last_user_part = ""
    for msg in lst:
        if not msg:
            continue
        if msg.get("role") == "user":
            p = _parts(msg.get("content"))
            if p:
                last_user_part = p[0]
            continue
        if msg.get("role") == "assistant":
            _ingest_assistant_text(memory, msg.get("content"), last_user_part)
    for part in memory["userPartOrder"]:
        _record_for_part(memory, part)
    memory["canonicalListOrder"] = collect_canonical_assistant_product_order(lst)
    memory["assistantProductOrder"] = (memory["canonicalListOrder"] if len(memory["canonicalListOrder"]) >= 2
                                       else collect_recent_assistant_product_order(lst))
    memory["activePart"] = resolve_active_part_for_follow_up(lst, _extract_last_user_query(lst))
    memory["cheapestPart"] = ""
    order = memory["assistantProductOrder"]
    priced = sorted(_priced(memory, order), key=lambda x: x[1])
    if priced:
        memory["cheapestPart"] = priced[0][0]
    if len(order) >= 2:
        ak = _key(memory["activePart"])
        idx = next((i for i, p in enumerate(order) if _key(p) == ak), -1)
        memory["previousPart"] = order[idx - 1] if idx > 0 else order[-2]
    return memory


def get_product_record(memory, part: str = ""):
    key = _key(part)
    return ((memory or {}).get("byPart") or {}).get(key) if key else None


def format_field_answer(rec, field_key):
    label = FACET_LABEL.get(field_key) or field_key
    vals = get_field_values(rec, field_key)
    if not vals:
        return None
    if len(vals) == 1:
        if field_key == "manufacturer":
            p = rec.get("partNumber") or ""
            return f"The manufacturer of **{p}** is **{vals[0]}**." if p else f"Manufacturer: **{vals[0]}**."
        if field_key == "description" and len(vals[0]) > 120:
            return f"{label}: {vals[0][:117]}…"
        if field_key == "voltage" and test(r"operating", str(rec.get("_voltageQuery") or ""), "i"):
            return f"The listed voltage rating is {vals[0]}."
        return f"{label}: {vals[0]}."
    if field_key == "stock":
        return f"The stock information is conflicting: one record shows {vals[0]}, while another lists {vals[1] or ', '.join(vals[1:])}."
    return f"The {label.lower()} information is conflicting: {' / '.join(vals)}."


def _parse_stock_count_from_field(raw=""):
    m = search(r"(\d{1,12})", str(raw).replace(",", ""))
    return int(m.group(1)) if m else None


def _sellable_units(rec):
    best = None
    for v in get_field_values(rec, "stock"):
        n = _parse_stock_count_from_field(v)
        if n is not None:
            best = n if best is None else max(best, n)
    return best


def _fmt_count(n) -> str:
    from ..commerce.pricing_presentation import format_count_en
    return format_count_en(n)


def _fmt_usd(a) -> str:
    from ..commerce.pricing_presentation import format_usd_amount
    return format_usd_amount(a)


def _tier_label(t) -> str:
    from ..commerce.pricing_presentation import tier_range_label
    return tier_range_label(t)


def _format_stock_availability_prose(rec, active_part=""):
    vals = get_field_values(rec, "stock")
    sellable = _sellable_units(rec)
    status = next((v for v in vals if test(r"stockingoptions|out of stock|in stock", v, "i")), None) or (vals[0] if vals else "")
    mpn = f" for **{active_part}**" if active_part else ""
    if sellable is not None and sellable > 0:
        if test(r"out of stock", status, "i") and not test(r"in stock\s*\(", status, "i"):
            return (f"Rochester's commerce record{mpn} shows **{_fmt_count(sellable)}** units on hand. StockingOptions is Out of Stock — confirm "
                    "whether the full quantity is orderable online with Rochester before committing.")
        return f"Rochester's catalogue{mpn} shows **{_fmt_count(sellable)}** units available ({status or 'in stock'})."
    if status:
        return f"Catalogue availability{mpn}: {replace(status, r'^Availability:\s*', '', 'i')}."
    return None


def _price_tiers_from_record(rec) -> list:
    from ..commerce.pricing_presentation import parse_published_price_tiers
    best: list = []
    for v in get_field_values(rec, "priceTiers"):
        parsed = parse_published_price_tiers(v)
        if len(parsed) > len(best):
            best = parsed
    return best


def tier_for_quantity(tiers, quantity):
    if not tiers or quantity is None:
        return None
    qty = int(quantity // 1)
    hit = next((t for t in tiers if qty >= t["minQuantity"] and (t.get("maxQuantity") is None or qty <= t["maxQuantity"])), None)
    if hit:
        return hit
    return tiers[0] if qty < tiers[0]["minQuantity"] else tiers[-1]


def _last_requested_quantity_in_thread(messages=None):
    lst = messages if isinstance(messages, list) else []
    for i in range(len(lst) - 2, -1, -1):
        if (lst[i] or {}).get("role") != "user":
            continue
        body = str(lst[i].get("content") or "")
        if is_stock_inventory_confirmation_question(body):
            continue
        n = parse_requested_unit_count(body)
        if n:
            return n
    return None


def resolve_order_quantity_from_turn(user_query: str = "", messages=None):
    """Order quantity for this turn — never treat scepticism stock counts as a new order size."""
    from ..shared.conversation_entities import pending_commerce_quantity_awaiting_mpn
    if is_stock_inventory_confirmation_question(user_query):
        return _last_requested_quantity_in_thread(messages)
    return (parse_requested_unit_count(user_query) or pending_commerce_quantity_awaiting_mpn(messages or [], user_query)
            or _last_requested_quantity_in_thread(messages))


def _build_stock_price_table_answer(rec, active_part="", user_query="", messages=None):
    from ..commerce.pricing_presentation import format_price_tiers_markdown_table
    from ..shared.conversation_entities import pending_commerce_quantity_awaiting_mpn
    tiers = _price_tiers_from_record(rec)
    if not tiers:
        return None
    availability = _format_stock_availability_prose(rec, active_part)
    table = format_price_tiers_markdown_table(tiers, "## Volume pricing (Rochester catalogue)")
    requested = (parse_requested_unit_count(user_query) or pending_commerce_quantity_awaiting_mpn(messages or [], user_query)
                 or _last_requested_quantity_in_thread(messages))
    lines = [availability] if availability else []
    lines.append(table)
    if requested:
        tier = tier_for_quantity(tiers, requested)
        if tier:
            lines += ["", f"For **{_fmt_count(requested)}** units, the applicable tier is **{_tier_label(tier)}** at **{_fmt_usd(tier['unitPrice'])}** "
                          f"(estimated extended **{_fmt_usd(tier['unitPrice'] * requested)}**)."]
    lines += ["", f"*Source: Rochester commerce guest API catalogue row for **{active_part}**.*"]
    return "\n".join(lines).strip()


def _build_quantity_comparison_answer(rec, active_part="", user_query=""):
    if not is_quantity_comparison_request(user_query):
        return None
    tiers = _price_tiers_from_record(rec)
    if not tiers:
        return None
    nums = [n for n in (int(x.replace(",", "")) for x in find_all(r"\b(\d[\d,]*)\b", user_query, "g")) if n > 0]
    if len(nums) < 2:
        return None
    rows = []
    for qty in list(dict.fromkeys(nums))[:3]:
        tier = tier_for_quantity(tiers, qty)
        unit = tier["unitPrice"] if tier and tier.get("unitPrice") is not None else _parse_unit_price_usd(get_primary_field(rec, "price"))
        ext = unit * qty if unit is not None else None
        rows.append(f"| {_fmt_count(qty)} | {_tier_label(tier) if tier else '—'} | {_fmt_usd(unit) if unit is not None else '—'} | "
                    f"{_fmt_usd(ext) if ext is not None else '—'} |")
    availability = _format_stock_availability_prose(rec, active_part)
    out = [availability or f"Quantity comparison for **{active_part}** from published price tiers:", "", "## Price comparison", "",
           "| Quantity | Tier | Unit price | Extended |", "| --- | --- | --- | --- |", *rows, "",
           f"*Source: Rochester commerce catalogue for **{active_part}**.*"]
    return "\n".join(x for x in out if x)


def _parse_reel_quantity(packaging=""):
    t = str(packaging or "").replace(",", "")
    m = search(r"(\d{1,9})\s*(?:units?\s*)?(?:per\s*)?reel", t, "i") or search(r"reel[^0-9]{0,24}(\d{1,9})", t, "i")
    return int(m.group(1)) if m else None


def _is_explicit_total_price_request_local(text="") -> bool:
    q = str(text or "").strip().lower()
    if not q:
        return False
    return (test(r"\b(total|extended)\s+(?:price|cost|amount)\b", q) or test(r"\bshow\s+(?:me\s+)?(?:the\s+)?total\b", q)
            or (test(r"\bhow\s+much\b", q) and test(r"\bfor\b", q) and test(r"\b(?:units?|pieces?|pcs)\b", q)))


def try_answer_procurement_from_memory(user_query: str = "", active_part: str = "", memory=None, messages=None):
    """STRICT COMMERCE MODE prose — no markdown tables (matches rochesterPrompt.js)."""
    from ..shared.conversation_entities import pending_commerce_quantity_awaiting_mpn
    messages = messages or []
    qty_fu = is_procurement_quantity_follow_up(user_query)
    price_fu = is_stock_or_price_follow_up(user_query)
    pending = pending_commerce_quantity_awaiting_mpn(messages, user_query)
    confirm_fu = is_commerce_confirmation_follow_up(user_query)
    table_fu = is_stock_price_table_request(user_query)
    compare_qty = is_quantity_comparison_request(user_query)
    if not memory or not active_part or not (qty_fu or price_fu or pending or confirm_fu or table_fu or compare_qty):
        return None
    rec = get_product_record(memory, active_part)
    if not rec:
        return None
    if table_fu:
        return _build_stock_price_table_answer(rec, active_part, user_query, messages) or None
    if compare_qty:
        return _build_quantity_comparison_answer(rec, active_part, user_query)
    stock = _sellable_units(rec)
    if stock is None:
        stock = next((n for n in (_parse_stock_count_from_field(v) for v in get_field_values(rec, "stock")) if n is not None), None)
    price_raw = get_primary_field(rec, "price")
    tiers = _price_tiers_from_record(rec)
    confirm_only = is_stock_inventory_confirmation_question(user_query)
    requested = _last_requested_quantity_in_thread(messages) if confirm_only else resolve_order_quantity_from_turn(user_query, messages)
    whole = (test(r"\b(whole|full|entire|all)\s+(of\s+the\s+)?quantity\b", user_query, "i") or test(r"\bsupply\s+the\s+whole\b", user_query, "i")
             or test(r"\b(can|could)\s+you\s+supply\b", user_query, "i"))
    target = requested
    if whole:
        prior = _last_requested_quantity_in_thread(messages)
        target = prior if prior is not None else (stock if stock is not None else requested)
    if target is None and stock is None:
        return None
    matched = tier_for_quantity(tiers, target)
    unit = matched["unitPrice"] if matched and matched.get("unitPrice") is not None else _parse_unit_price_usd(price_raw)
    tier_label = _tier_label(matched) if matched else ""
    reel = _parse_reel_quantity(get_primary_field(rec, "packaging"))
    paras: list[str] = []
    if confirm_only and stock is not None:
        paras.append(f"Yes — Rochester's catalogue currently shows **{_fmt_count(stock)}** units in stock for **{active_part}**.")
        if target is not None:
            paras.append(f"That inventory covers your earlier request for **{_fmt_count(target)}** units." if target <= stock else
                         f"Your earlier request for **{_fmt_count(target)}** units exceeds the quantity listed online; confirm fulfillment with "
                         "Rochester before committing.")
        paras += ["I'd still verify live stock with Rochester before ordering, since catalogue numbers can change.",
                  "*Revalidated from the Rochester commerce catalogue record for this thread (not prior chat prose).*"]
        return "\n\n".join(paras).strip()
    if stock is not None and target is not None:
        paras.append(f"Yes — Rochester's catalogue shows **{_fmt_count(stock)}** units in stock for **{active_part}**, which covers your request for "
                     f"**{_fmt_count(target)}** units." if target <= stock else
                     f"Rochester's catalogue shows **{_fmt_count(stock)}** units in stock for **{active_part}**. That is below your request for "
                     f"**{_fmt_count(target)}** units; supply beyond listed stock requires confirmation through Rochester Contact Us.")
    elif stock is not None:
        paras.append(f"Rochester's catalogue shows **{_fmt_count(stock)}** units in stock for **{active_part}**.")
    wants_total = _is_explicit_total_price_request_local(user_query) or test(r"\bhow\s+much\b", user_query, "i") or qty_fu
    if unit is not None and target is not None:
        ext = unit * target
        tp = f" ({tier_label} quantity tier)" if tier_label else ""
        tail = (f", for a line total of **{_fmt_usd(ext)}** ({_fmt_count(target)} × {_fmt_usd(unit)}) before shipping, taxes, and order fees."
                if wants_total else f", for an estimated extended price of about **{_fmt_usd(ext)}** before shipping, taxes, and order fees.")
        paras.append(f"At **{_fmt_count(target)}** pieces, the applicable unit price is **{_fmt_usd(unit)}**{tp}{tail}")
    elif unit is not None:
        in_stock = f" with **{_fmt_count(stock)}** units in stock" if stock is not None else ""
        paras.append(f"Rochester lists **{active_part}** at **{_fmt_usd(unit)}** each{in_stock}. Share a quantity if you need an extended total.")
    if whole and reel and target is not None and stock is not None and target <= stock:
        full = target // reel
        if full >= 1:
            paras.append(f"Packaging is listed at **{_fmt_count(reel)}** units per reel, so **{_fmt_count(target)}** units would be "
                         f"**{_fmt_count(full)}** full reel(s).")
    if confirm_fu and stock is None and not unit:
        av = _format_stock_availability_prose(rec, active_part)
        if av:
            paras.append(av)
    if paras:
        paras.append("I'd verify live stock and obtain a formal quote from Rochester before committing, since inventory and pricing can change.")
        if confirm_fu:
            paras.append("*Revalidated from the Rochester commerce catalogue record for this thread (not prior chat prose).*")
    return "\n\n".join(paras).strip() if paras else None


def _manufacturer_field_matches_label(manufacturer="", label="") -> bool:
    m, lab = str(manufacturer or "").lower(), str(label or "").lower()
    if not m or not lab:
        return False
    if lab in m:
        return True
    if "stmicro" in lab and (test(r"\bstm\b", m) or "stmicro" in m):
        return True
    if "analog" in lab and (test(r"\banalog\b", m) or test(r"\bana\b", m)):
        return True
    return "texas" in lab and test(r"\bti\b", m)


def _parse_unit_price_usd(raw=""):
    s = replace(str(raw), r"[^0-9.]", "", "g")
    try:
        n = float(s) if s else 0.0  # Number("") is 0 in JS
    except ValueError:
        return None
    return n if n > 0 else None


def resolve_cheapest_part_from_memory(memory=None) -> str:
    if (memory or {}).get("cheapestPart"):
        return memory["cheapestPart"]
    priced = sorted(_priced(memory, (memory or {}).get("assistantProductOrder") or []), key=lambda x: x[1])
    return priced[0][0] if priced else ""


def try_answer_prior_product_list_follow_up(user_query: str = "", memory=None):
    """Cheapest / in-stock filter against the last assistant product list in memory."""
    order = (memory or {}).get("assistantProductOrder") or []
    if len(order) < 2:
        return None
    q = str(user_query or "").strip()
    if (test(r"\b(only\s+show|show\s+only|filter\s+to|limit\s+to)\b[\s\S]{0,40}\b(in\s*stock|stock)\b", q, "i")
            or test(r"^\s*only\s+in[- ]?stock\s*$", q, "i")):
        not_in = [p for p in order if not test(r"in stock", get_primary_field(get_product_record(memory, p), "stock") or "", "i")]
        if not not_in:
            return (f"All **{len(order)}** parts from the list I just showed are already marked **in stock** in the Rochester catalogue "
                    f"({', '.join(order)}). Nothing was removed — the table was already in-stock only.")
        return f"From that list, in stock: **{', '.join(p for p in order if p not in not_in)}**. Not shown as in stock: {', '.join(not_in)}."
    if test(r"\bany\b", q, "i") and test(r"\bfrom\b", q, "i"):
        label = manufacturer_filter_label_from_query(q)
        if not label:
            return None
        matches, others = [], []
        for p in order:
            manu = get_primary_field(get_product_record(memory, p), "manufacturer")
            (matches if _manufacturer_field_matches_label(manu, label) else others).append(p)
        if not matches:
            manus = "; ".join(get_primary_field(get_product_record(memory, p), "manufacturer") or p for p in order)
            return f"None of the **{len(order)}** parts from the prior table are listed under **{label}** (manufacturers in that list: {manus})."
        tail = f". Others in that list are not labeled {label} ({', '.join(others)})." if others else "."
        return f"Yes — from the prior table, **{len(matches)}** part(s) are from **{label}**: **{', '.join(matches)}**{tail}"
    if test(r"\b(cheapest|lowest price|least expensive|lowest cost)\b", q, "i"):
        priced = sorted(_priced(memory, order), key=lambda x: x[1])
        if not priced:
            return None
        part, p = priced[0]
        memory["cheapestPart"] = part
        summary = ", ".join(f"{a} ({_fmt_usd(b)})" for a, b in priced)
        return f"From the parts in the prior table, **{part}** has the lowest listed unit price at **{_fmt_usd(p)}**. Catalogue prices: {summary}."
    if test(r"\b(most expensive|highest price|priciest)\b", q, "i"):
        priced = sorted(_priced(memory, order), key=lambda x: -x[1])
        if not priced:
            return None
        part, p = priced[0]
        return f"From the prior table, **{part}** has the highest listed unit price at **{_fmt_usd(p)}**."
    return None


def try_answer_from_product_memory(user_query: str = "", part: str = "", memory=None):
    if not memory or not part:
        return None
    field = facet_field_from_query(user_query)
    if field == "manufacturer_confirm":
        rec = get_product_record(memory, part)
        if not rec:
            return None
        label = manufacturer_filter_label_from_query(user_query) or ("STMicroelectronics" if test(r"\bstmicro", user_query, "i") else "")
        manu = get_primary_field(rec, "manufacturer")
        if not label:
            return f"Yes — **{part}** is listed as a **{manu}** part in the Rochester catalogue." if manu else None
        if _manufacturer_field_matches_label(manu, label):
            return f"Yes — **{part}** is an **{manu or label}** part in the Rochester catalogue."
        if not manu and label and test(r"^STM32", part, "i") and test(r"stmicro", label, "i"):
            return f"Yes — **{part}** is an **STMicroelectronics** part in the Rochester catalogue."
        return f"No — **{part}** is listed as **{manu or 'another manufacturer'}**, not **{label}**."
    if requires_fresh_catalog_search(user_query) or not field:
        return None
    rec = get_product_record(memory, part)
    if not rec:
        return None
    if field == "voltage" and test(r"operating", user_query, "i"):
        rec["_voltageQuery"] = user_query
    return format_field_answer(rec, field)


def _is_semantic_attribute_comparison_query(text="") -> bool:
    q = str(text or "")
    return (test(r"\b(which one|which part)\b[\s\S]{0,80}\b(larger|greater|more|higher|lower|less|smaller|bigger)\b", q, "i")
            or test(r"\b(larger|greater|more|higher|lower|less|smaller|bigger)\s+(memory|capacity|voltage|frequency)\b", q, "i"))


def _parse_memory_bits(text=""):
    t = str(text or "")
    m = search(r"(\d+)\s*k\s*[×x]\s*(\d+)", t, "i")
    if m:
        return int(m.group(1)) * int(m.group(2)) * 1024
    m = search(r"(\d+(?:\.\d+)?)\s*(kbit|kb|mb|mbit)", t, "i")
    if m:
        n = float(m.group(1))
        return n * 1_000_000 if m.group(2).lower().startswith("mb") else n * 1024
    return None


def _memory_summary_for_part(part, rec) -> dict:
    mem, desc = get_primary_field(rec, "memory"), get_primary_field(rec, "description")
    bits = _parse_memory_bits(mem) or _parse_memory_bits(desc)
    label = mem or (desc[:80] if desc and test(r"\d+\s*k", desc, "i") else "")
    return {"part": part, "label": label, "bits": bits,
            "isMemoryDevice": bool(bits or test(r"eeprom|flash|sram|dram|memory|nvram", f"{mem} {desc}", "i"))}


def try_semantic_comparison_answer(user_query: str = "", messages=None, memory=None):
    from ..shared.conversation_entities import resolve_comparison_pair_from_thread
    if not memory or not _is_semantic_attribute_comparison_query(user_query):
        return None
    pair = resolve_comparison_pair_from_thread(messages or [], user_query).get("pair") or []
    if len(pair) != 2:
        return None
    a, b = pair
    ra, rb = get_product_record(memory, a), get_product_record(memory, b)
    if not ra and not rb:
        return None
    if test(r"memory|capacity", str(user_query).lower()):
        ma, mb = _memory_summary_for_part(a, ra or _empty_record(a)), _memory_summary_for_part(b, rb or _empty_record(b))
        if ma["bits"] and mb["bits"]:
            win = ma if ma["bits"] >= mb["bits"] else mb
            lose = mb if win["part"] == a else ma
            return (f"{win['part']} has the larger memory capacity ({win['label'] or 'stored record'}). "
                    f"{lose['part']} is listed at {lose['label'] or 'a lower capacity'}.")
        if ma["bits"] and not mb["bits"]:
            at = f", at {ma['label']}" if ma["label"] else ""
            tail = f" ({mb['label']})" if mb["label"] else " — it is not characterized as a memory device in this thread"
            return f"{a} has the memory capacity{at}. {b} does not have a memory capacity in the stored records{tail}."
        if not ma["bits"] and mb["bits"]:
            at = f", at {mb['label']}" if mb["label"] else ""
            return f"{b} has the memory capacity{at}. {a} does not have a memory capacity in the stored records."
    return None


def _cell_for_comparison(rec, fk) -> str:
    if not rec:
        return "Not available"
    vals = get_field_values(rec, fk)
    return " / ".join(vals) if vals else "Not available"


def try_build_comparison_answer_from_memory(user_query: str = "", messages=None, memory=None):
    from ..shared.conversation_entities import (build_underspecified_comparison_reply, is_comparison_summary_request,
                                                resolve_comparison_pair_from_thread)
    if not memory or is_comparison_summary_request(user_query):
        return None
    res = resolve_comparison_pair_from_thread(messages or [], user_query)
    if res.get("summaryOnly"):
        return None
    if res.get("needsClarification"):
        m = search(r"\*\*([^*]+)\*\*", res.get("clarifyPrompt") or "")
        return {"clarify": build_underspecified_comparison_reply(m.group(1) if m else "")}
    pair = res.get("pair") or []
    if len(pair) != 2:
        return None
    if not is_comparison_or_plural_reference_query(user_query) and not test(r"\bcompare\b", user_query, "i"):
        return None
    a, b = pair
    ra, rb = get_product_record(memory, a), get_product_record(memory, b)
    if not ra or not rb:
        return None
    if not all(any(_cell_for_comparison(r, k) != "Not available" for k in COMPARISON_ROW_KEYS) for r in (ra, rb)):
        return None
    rows = [(FACET_LABEL.get(k) or k, _cell_for_comparison(ra, k), _cell_for_comparison(rb, k)) for k in COMPARISON_ROW_KEYS]
    rows = [r for r in rows if not (r[1] == "Not available" and r[2] == "Not available")]
    if not rows:
        return None
    return {"answer": "\n".join(["## Comparison", "", f"| Attribute | {a} | {b} |", "| --- | --- | --- |",
                                 *(f"| {x} | {lv} | {rv} |" for x, lv, rv in rows)])}


def try_answer_procurement_from_catalog_results(user_query: str = "", active_part: str = "", catalog_results=None, messages=None):
    from ..shared.conversation_entities import pending_commerce_quantity_awaiting_mpn
    messages = messages or []
    if not active_part or not (is_procurement_quantity_follow_up(user_query) or is_stock_or_price_follow_up(user_query)
                               or is_commerce_confirmation_follow_up(user_query) or is_stock_price_table_request(user_query)
                               or is_quantity_comparison_request(user_query) or pending_commerce_quantity_awaiting_mpn(messages, user_query)):
        return None
    memory = _new_memory()
    merge_catalog_into_memory(memory, catalog_results or [], active_part)
    return try_answer_procurement_from_memory(user_query, active_part, memory, messages)


def try_answer_commerce_from_prior_assistant(user_query: str = "", active_part: str = "", messages=None):
    """Cost/qty follow-up when catalogue search was skipped but the prior assistant turn already quoted stock/price."""
    from ..shared.conversation_entities import collect_user_introduced_parts
    if not is_procurement_quantity_follow_up(user_query) and not is_stock_or_price_follow_up(user_query):
        return None
    lst = messages if isinstance(messages, list) else []
    part = str(active_part or "").strip()
    if not part:
        introduced = collect_user_introduced_parts(lst)
        part = introduced[-1] if introduced else ""
    if not part:
        return None
    for i in range(len(lst) - 2, -1, -1):
        if (lst[i] or {}).get("role") != "assistant":
            continue
        body = str(lst[i].get("content") or "")
        if not test(r"\bin stock\b", body, "i") and not test(r"\$[\d,.]+", body):
            continue
        memory = _new_memory(collect_user_introduced_parts(lst), part)
        _ingest_assistant_text(memory, body, part)
        answer = try_answer_procurement_from_memory(user_query, part, memory, lst)
        if answer:
            return answer
        break
    return None


def try_memory_deterministic_answer(user_query: str = "", active_part: str = "", memory=None, messages=None):
    """Facet, semantic comparison, or stored-record comparison table — no cross-product mixing."""
    from ..shared.conversation_context import collect_canonical_assistant_product_order
    from ..shared.conversation_entities import collect_user_introduced_parts, resolve_ordinal_product_index
    messages = messages or []
    ans = try_answer_prior_product_list_follow_up(user_query, memory)
    if ans:
        return ans
    part = str(active_part or "").strip()
    mo = (memory or {}).get("assistantProductOrder") or []
    order = mo if len(mo) >= 2 else collect_canonical_assistant_product_order(messages)
    idx = resolve_ordinal_product_index(user_query)
    if not part and 0 <= idx < len(order) and order[idx]:
        part = order[idx]
    ans = try_answer_procurement_from_memory(user_query, part, memory, messages) or try_answer_commerce_from_prior_assistant(user_query, part, messages)
    if ans:
        return ans
    if len(mo) >= 2:
        known = mo
    elif memory and memory.get("userPartOrder") is not None:
        known = memory["userPartOrder"]
    else:
        known = collect_user_introduced_parts(messages)
    if len(known) > 2 and test(r"\b(the\s+)?other\s+(one|part|product)\b", str(user_query or ""), "i"):
        return f"Which product do you mean? Please name one of: {', '.join(known)}."
    comp = try_build_comparison_answer_from_memory(user_query, messages, memory)
    if comp and comp.get("answer"):
        return comp["answer"]
    return try_semantic_comparison_answer(user_query, messages, memory) or try_answer_from_product_memory(user_query, part, memory)


def format_product_memory_for_synthesis(memory=None, active_part: str = "", include_all_parts: bool = False, user_query: str = "") -> str:
    if not (memory or {}).get("byPart"):
        return ""
    order = memory.get("assistantProductOrder") or []
    include_all = include_all_parts or is_comparison_or_plural_reference_query(user_query or "") or len(order) >= 2
    lines = ["CONVERSATION PRODUCT MEMORY (each attribute belongs to exactly one part — never mix fields across products):"]
    if include_all:
        keys = [k for k in (_key(p) for p in (order if len(order) >= 2 else memory.get("userPartOrder") or [])) if k]
    else:
        keys = [_key(active_part)] if active_part else list(memory["byPart"].keys())
    seen = set()
    for key in keys:
        if not key or key in seen:
            continue
        seen.add(key)
        rec = memory["byPart"].get(key)
        if not rec:
            continue
        lines.append(f"--- {rec.get('partNumber') or key} ---")
        for fk, label in FACET_LABEL.items():
            if fk == "partNumber":
                continue
            vals = get_field_values(rec, fk)
            if vals:
                lines.append(f"{label}: {vals[0]}" if len(vals) == 1 else f"{label} (conflicting): {' | '.join(vals)}")
    return "\n".join(lines) if len(lines) > 1 else ""


def merge_catalog_into_memory(memory, catalog_results=None, part: str = "") -> None:
    from ..catalog.catalog_extract import is_better_catalog_row_for_opn, part_from_catalog_row
    if not memory:
        return
    focus = _key(part) if part else ""
    best: dict[str, dict] = {}
    for item in catalog_results or []:
        if (item or {}).get("sourceType") != "catalog" and not (item or {}).get("officialCatalogRecord"):
            continue
        opn = part_from_catalog_row(item)
        if not opn:
            continue
        k = _key(opn)
        if focus and k != focus:
            continue
        prev = best.get(k)
        if not prev or is_better_catalog_row_for_opn(item, prev):
            best[k] = item
    for item in best.values():
        opn = part_from_catalog_row(item)
        if opn:
            _ingest_catalog_snippet(memory, opn, item.get("snippet"))
