"""Distributor pricing (port of the parts of server/marketPricingProviders.js Rochester uses)."""
from __future__ import annotations

import asyncio
import base64
import datetime as dt
import os

import httpx

from ..util.js import is_finite, to_fixed
from ..util.jsre import replace, search, test

MAX_RESULTS = 50
TIMEOUT = 8.0


def _clean(v) -> str:
    return str("" if v is None else v).strip()


def _part(v) -> str:
    return replace(_clean(v), r"\s+", "", "g")


def _price(v):
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return float(v)
    s_ = replace(_clean(v), r"[^0-9.-]", "", "g")
    try:
        return float(s_) if s_ else 0.0  # Number("") === 0 in JS
    except ValueError:
        return None


def _int_or_none(v):
    s_ = replace(_clean(v), r"[^0-9.-]", "", "g")
    if _clean(v) == "":
        return None
    try:
        n = float(s_) if s_ else 0.0
    except ValueError:
        return None
    return int(n) if n.is_integer() else n


def mpn_key(v) -> str:
    return replace(_clean(v).upper(), r"[^A-Z0-9]", "", "g")


def exact_mpn_key(v) -> str:
    return replace(_clean(v).upper(), r"[\s\-_/.,#]", "", "g")


def mpn_match(listing_mpn: str = "", query: str = ""):
    a, q = mpn_key(listing_mpn), mpn_key(query)
    if not a or not q:
        return None
    if exact_mpn_key(listing_mpn) == exact_mpn_key(query):
        return "exact"
    if a == q:
        return "suffix variant"
    if a.startswith(q) and len(a) - len(q) <= 5:
        return "suffix variant"
    if q.startswith(a) and len(q) - len(a) <= 3 and len(a) >= 6:
        return "suffix variant"
    return None


def _money(n, cur: str = "USD") -> str:
    if not is_finite(n):
        return ""
    prefix = "$" if cur == "USD" else f"{cur} "
    return f"{prefix}{to_fixed(n, 4) if n < 1 else to_fixed(n, 2)}"


def suffix_difference(requested: str = "", variant: str = "") -> dict:
    a, b = mpn_key(requested), mpn_key(variant)
    n = 0
    while n < min(len(a), len(b)) and a[n] == b[n]:
        n += 1

    def raw_tail(raw, key_len):
        seen = 0
        s_ = _clean(raw)
        for i, ch in enumerate(s_):
            if test(r"[A-Za-z0-9]", ch):
                seen += 1
            if seen == key_len:
                return replace(s_[i + 1:], r"^[\s\-_/.,#]+", "")
        return s_ if key_len == 0 else ""

    want = raw_tail(requested, n) or a[n:]
    got = raw_tail(variant, n) or b[n:]
    raw = f"{_clean(variant)} {got}"
    if test(r"V\d", got, "i") or test(r"\bV\d", _clean(variant), "i"):
        kind = "version / revision"
    elif test(r"883|QML|MIL|^B$|\/B\b", f"{want} {got} {_clean(variant)}", "i"):
        kind = "screening / qualification"
    elif test(r"^(?:G|Z|PBF|LF|E\d?)$|\+$", got, "i") or test(r"\+$", _clean(variant)):
        kind = "RoHS / lead-free"
    elif test(r"^(?:T|TR|R\d*|REEL\d*|T\d+)$", got, "i"):
        kind = "packaging (tape & reel / tray)"
    else:
        kind = "ordering / package code"
    return {
        "requestedSuffix": want or "(none)",
        "variantSuffix": got or ("+" if "+" in raw else "(none)"),
        "kind": kind,
        "text": f"{_clean(variant)} vs requested {_clean(requested)} — {kind} suffix \"{got or '(none)'}\"" + (f" (requested has \"{want}\")" if want else ""),
    }


NA = "Not available"


def _row_from_listing(supplier: str, l: dict, requested: str) -> dict:
    breaks = sorted(l.get("priceBreaks") or [], key=lambda t: t["quantity"])
    row = {
        "supplier": supplier,
        "mpn": l.get("manufacturerPartNumber"),
        "stock": l.get("inStock"),
        "stockText": f"{l['inStock']} in stock" if l.get("inStock") is not None else (l.get("availabilityText") or NA),
        "unitPrice": (f"{_money(breaks[0]['price'], breaks[0]['currency'])}" + (f" (min {breaks[0]['quantity']})" if breaks[0]["quantity"] > 1 else "")) if breaks else NA,
        "priceBreaks": "; ".join(f"{t['quantity']}+: {_money(t['price'], t['currency'])}" for t in breaks) if breaks else NA,
        "leadTime": l["leadTime"] if l.get("leadTime") and not test(r"^0\s*(?:days?|weeks?)$", l["leadTime"], "i") else NA,
        "url": l.get("url") or "",
    }
    if l.get("matchStatus") != "exact":
        row["difference"] = suffix_difference(requested, l.get("manufacturerPartNumber"))["text"]
    return row


def supplier_row(supplier: str, listings=None, error: str | None = None, requested: str = "") -> dict:
    listings = listings or []
    if error is not None:
        return {"supplier": supplier, "matchStatus": "Lookup failed", "note": error or "request failed", "variants": []}
    by_stock = lambda x: -(x.get("inStock") or 0)  # noqa: E731
    exact = sorted([l for l in listings if l.get("matchStatus") == "exact"], key=by_stock)
    variants = [{**_row_from_listing(supplier, l, requested), "matchStatus": "Variant — not exact requested MPN"}
                for l in sorted([l for l in listings if l.get("matchStatus") != "exact"], key=by_stock)]
    if not exact:
        return {"supplier": supplier, "matchStatus": "No exact MPN match", "variants": variants}
    return {**_row_from_listing(supplier, exact[0], requested), "matchStatus": "Exact", "variants": variants}


async def _mouser(client: httpx.AsyncClient, query: str, env) -> list[dict]:
    key = _clean(env.get("MOUSER_API_KEY"))
    if not key:
        return []
    r = await client.post(f"https://api.mouser.com/api/v1/search/keyword?apiKey={key}", json={
        "SearchByKeywordRequest": {"keyword": query, "records": MAX_RESULTS, "startingRecord": 0, "searchOptions": "", "responseGroup": "None"}})
    if r.status_code >= 400:
        raise RuntimeError(f"Mouser returned {r.status_code}")
    out = []
    for item in (r.json().get("SearchResults") or {}).get("Parts") or []:
        out.append({
            "distributor": "Mouser",
            "manufacturerPartNumber": _clean(item.get("ManufacturerPartNumber")),
            "manufacturer": _clean(item.get("Manufacturer")),
            "description": _clean(item.get("Description")),
            "packaging": _clean(", ".join(a.get("AttributeValue") or "" for a in (item.get("ProductAttributes") or [])
                                          if test(r"packaging", (a or {}).get("AttributeName") or "", "i"))),
            "distributorPartNumber": _clean(item.get("MouserPartNumber")),
            "inStock": _int_or_none(item.get("AvailabilityInStock")),
            "onOrder": [o for o in ({"quantity": _int_or_none(o.get("Quantity")), "date": _clean(o.get("Date"))[:10]}
                                    for o in (item.get("AvailabilityOnOrder") or [])) if o["quantity"]],
            "factoryStock": _int_or_none(item.get("FactoryStock")),
            "leadTime": _clean(item.get("LeadTime")),
            "lifecycle": _clean(item.get("LifecycleStatus")),
            "minimumOrder": _int_or_none(item.get("Min")),
            "orderMultiple": _int_or_none(item.get("Mult")),
            "availabilityText": _clean(item.get("Availability")),
            "priceBreaks": [t for t in ({"quantity": int(float(t.get("Quantity") or 1)), "price": _price(t.get("Price")),
                                         "currency": _clean(t.get("Currency")) or "USD"} for t in (item.get("PriceBreaks") or []))
                            if is_finite(t["price"])],
            "url": _clean(item.get("ProductDetailUrl")),
            "source": "supplier_api",
        })
    return out


async def _digikey(client: httpx.AsyncClient, query: str, env) -> list[dict]:
    id_, secret = _clean(env.get("DIGIKEY_CLIENT_ID")), _clean(env.get("DIGIKEY_CLIENT_SECRET"))
    if not id_ or not secret:
        return []
    tr = await client.post("https://api.digikey.com/v1/oauth2/token", content="grant_type=client_credentials", headers={
        "Authorization": "Basic " + base64.b64encode(f"{id_}:{secret}".encode()).decode(),
        "Content-Type": "application/x-www-form-urlencoded"})
    if tr.status_code >= 400:
        raise RuntimeError(f"DigiKey auth returned {tr.status_code}")
    token = _clean(tr.json().get("access_token"))
    if not token:
        return []
    currency = _clean(env.get("MARKET_PRICING_CURRENCY")) or "USD"
    r = await client.post("https://api.digikey.com/products/v4/search/keyword", headers={
        "Authorization": f"Bearer {token}", "X-DIGIKEY-Client-Id": id_, "X-DIGIKEY-Locale-Site": _clean(env.get("DIGIKEY_SITE")) or "US",
        "X-DIGIKEY-Locale-Language": "en", "X-DIGIKEY-Locale-Currency": currency, "Content-Type": "application/json"},
        json={"Keywords": query, "RecordCount": MAX_RESULTS, "RecordStartPosition": 0})
    if r.status_code >= 400:
        raise RuntimeError(f"DigiKey returned {r.status_code}")
    out = []
    for item in r.json().get("Products") or []:
        var0 = (item.get("ProductVariations") or [{}])[0] or {}
        desc = item.get("Description") or {}
        out.append({
            "distributor": "DigiKey",
            "manufacturerPartNumber": _clean(item.get("ManufacturerProductNumber")),
            "manufacturer": _clean((item.get("Manufacturer") or {}).get("Name")),
            "description": _clean(desc.get("ProductDescription") or desc.get("DetailedDescription")),
            "packaging": _clean((var0.get("PackageType") or {}).get("Name")),
            "distributorPartNumber": _clean(var0.get("DigiKeyProductNumber")),
            "inStock": _int_or_none(item.get("QuantityAvailable")),
            "onOrder": [],
            "factoryStock": None,
            "leadTime": f"{_clean(item.get('ManufacturerLeadWeeks'))} weeks" if item.get("ManufacturerLeadWeeks") else "",
            "lifecycle": _clean((item.get("ProductStatus") or {}).get("Status")),
            "minimumOrder": _int_or_none(var0.get("MinimumOrderQuantity")),
            "orderMultiple": None,
            "availabilityText": "",
            "priceBreaks": [t for t in ({"quantity": int(float(t.get("BreakQuantity") or 1)), "price": _price(t.get("UnitPrice")), "currency": currency}
                                        for t in (item.get("StandardPricing") or var0.get("StandardPricing") or [])) if is_finite(t["price"])],
            "url": _clean(item.get("ProductUrl")),
            "source": "supplier_api",
        })
    return out


def _listings_to_offers(listings: list[dict]) -> list[dict]:
    seen, per, out = set(), {}, []
    for l in listings:
        for t in l["priceBreaks"]:
            o = {"distributor": l["distributor"], "manufacturerPartNumber": l["manufacturerPartNumber"], "manufacturer": l.get("manufacturer"),
                 "quantity": t["quantity"], "price": t["price"], "currency": t["currency"],
                 "availability": f"{l['inStock']} in stock" if l.get("inStock") is not None else (l.get("availabilityText") or "Availability not published"),
                 "url": l.get("url"), "source": l.get("source")}
            if not is_finite(o["price"]):
                continue
            key = "|".join(str(x) for x in (o["distributor"], o["manufacturerPartNumber"], o["quantity"], o["price"]))
            if key in seen:
                continue
            seen.add(key)
            n = per.get(o["distributor"], 0)
            if n >= MAX_RESULTS:
                continue
            per[o["distributor"]] = n + 1
            out.append(o)
    return out


async def get_market_availability(part_number: str, env=None) -> dict:
    env = env if env is not None else os.environ
    query = _part(part_number)
    if not query:
        return {"partNumber": "", "offers": [], "stock": [], "listings": [], "providerErrors": [], "enabledProviders": []}
    async with httpx.AsyncClient(timeout=TIMEOUT) as client:
        tasks = []
        if _clean(env.get("MOUSER_API_KEY")):
            tasks.append(("Mouser", _mouser(client, query, env)))
        if _clean(env.get("DIGIKEY_CLIENT_ID")) and _clean(env.get("DIGIKEY_CLIENT_SECRET")):
            tasks.append(("DigiKey", _digikey(client, query, env)))
        settled = await asyncio.gather(*(t for _, t in tasks), return_exceptions=True)
    results = [r if not isinstance(r, BaseException) else [] for r in settled]
    listings = [{**l, "matchStatus": mpn_match(l["manufacturerPartNumber"], query)} for rows in results for l in rows]
    listings = [l for l in listings if l["matchStatus"]]
    suppliers = []
    for (name, _), res in zip(tasks, settled):
        err = (str(res) or "request failed") if isinstance(res, BaseException) else None
        suppliers.append(supplier_row(name, [l for l in listings if l["distributor"] == name], err, query))
    return {
        "partNumber": query,
        "offers": _listings_to_offers(listings),
        "stock": [],
        "listings": listings,
        "suppliers": suppliers,
        "providerErrors": [f"{name}: {res or 'request failed'}" for (name, _), res in zip(tasks, settled) if isinstance(res, BaseException)],
        "enabledProviders": [name for name, _ in tasks],
        "checkedAt": dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    }


__all__ = ["mpn_key", "exact_mpn_key", "mpn_match", "suffix_difference", "supplier_row", "get_market_availability", "search"]
