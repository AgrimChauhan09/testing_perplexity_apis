"""On-disk index for Rochester products (port of server/catalog/rochesterCrawlIndex.js).
One JSON file per product id; same layout as the Node index so both can share it."""
from __future__ import annotations

import hashlib
import json
import os
import time
from pathlib import Path

from ..env import DATA_DIR
from ..shared.part_numbers import normalize_part_key
from ..util.jsre import replace, search
from .crawl_policy import REFRESH_CLASS, classify_product_refresh_class


def _now() -> int:
    return int(time.time() * 1000)


def get_rochester_index_dir() -> Path:
    return Path(os.environ.get("ROCHESTER_CRAWL_INDEX_DIR") or DATA_DIR / "rochester-crawl-index")


def _ensure_dirs() -> Path:
    base = get_rochester_index_dir()
    (base / "products").mkdir(parents=True, exist_ok=True)
    (base / "mpn").mkdir(parents=True, exist_ok=True)
    return base


def _rf(fields, key) -> str:
    raw = (fields or {}).get(key)
    if raw is None:
        return ""
    if isinstance(raw, dict) and "value" in raw:
        v = raw.get("value")
        return ("" if v is None else str(v)).strip()
    return str(raw).strip()


def _dump(obj, indent=None) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=None if indent else (",", ":"), indent=indent)


def compute_commerce_fingerprint(product=None) -> str:
    f = (product or {}).get("fields") or {}
    blob = "|".join(_rf(f, k) for k in ("ProductCode", "StockKeepingUnit", "Description", "StockingOptions__c", "TotalInventory__c", "TechnologySubcategory__c", "DataSheetURL__c"))
    return hashlib.sha256(blob.encode()).hexdigest()[:20]


def build_search_blob(product=None, page_extract=None) -> str:
    f = (product or {}).get("fields") or {}
    parts = [_rf(f, k) for k in ("ProductCode", "Name", "Description", "ProductSearch__c", "TechnologySubcategory__c", "TechnologyGroup__c", "Vendor_Reference_Code__c")]
    parts.append((page_extract or {}).get("specText") or "")
    return replace(" ".join(parts).lower(), r"\s+", " ", "g").strip()


def _product_path(pid) -> Path:
    return get_rochester_index_dir() / "products" / f"{pid}.json"


def _mpn_path(key: str) -> Path:
    return get_rochester_index_dir() / "mpn" / f"{replace(key, r'[^a-z0-9_-]', '_', 'gi')[:120]}.json"


def read_indexed_product(product_id):
    if not product_id:
        return None
    try:
        return json.loads(_product_path(product_id).read_text("utf-8"))
    except Exception:
        return None


def write_indexed_product(record):
    if not (record or {}).get("productId"):
        return None
    _ensure_dirs()
    payload = {**record, "updatedAt": _now()}
    _product_path(record["productId"]).write_text(_dump(payload), "utf-8")
    if record.get("mpn"):
        key = normalize_part_key(record["mpn"])
        if len(key) >= 4:
            _mpn_path(key).write_text(_dump({"productId": record["productId"], "mpn": record["mpn"], "url": record.get("url")}), "utf-8")
    return payload


def find_indexed_product_by_mpn(mpn):
    key = normalize_part_key(mpn)
    if len(key) < 4:
        return None
    try:
        ptr = json.loads(_mpn_path(key).read_text("utf-8"))
        return read_indexed_product(ptr.get("productId")) if ptr.get("productId") else None
    except Exception:
        return None


def _keep(existing, k, default):
    v = (existing or {}).get(k)
    return default if v is None else v


def upsert_index_from_commerce_product(product, page_url: str = ""):
    if not (product or {}).get("id"):
        return None
    existing = read_indexed_product(product["id"])
    fp = compute_commerce_fingerprint(product)
    mpn = _rf(product.get("fields"), "ProductCode") or product.get("name") or product.get("sku") or ""
    record = {
        "productId": product["id"], "mpn": mpn, "url": page_url or (existing or {}).get("url") or "",
        "refreshClass": classify_product_refresh_class(product), "apiFingerprint": fp, "apiSyncedAt": _now(),
        "stockStatus": _rf(product.get("fields"), "StockingOptions__c"),
        "searchBlob": build_search_blob(product, (existing or {}).get("pageExtract")),
        "pageCrawledAt": _keep(existing, "pageCrawledAt", None), "pageContentHash": _keep(existing, "pageContentHash", None),
        "unitPriceUsd": _keep(existing, "unitPriceUsd", None), "priceTiers": _keep(existing, "priceTiers", []),
        "specBlocks": _keep(existing, "specBlocks", []), "sitemapLastmod": _keep(existing, "sitemapLastmod", None),
        "discoveredAt": _keep(existing, "discoveredAt", _now()),
        "_pendingApiChange": bool(existing) and existing.get("apiFingerprint") != fp,
    }
    write_indexed_product(record)
    return record


def merge_page_extract_into_index(product_id, page_extract=None):
    existing = read_indexed_product(product_id)
    if not existing:
        return None
    pe = page_extract or {}
    record = {**existing, "pageCrawledAt": _now(), "pageContentHash": pe.get("contentHash") or existing.get("pageContentHash"),
              "unitPriceUsd": pe["unitPriceUsd"] if pe.get("unitPriceUsd") is not None else existing.get("unitPriceUsd"),
              "priceTiers": pe["priceTiers"] if pe.get("priceTiers") else (existing.get("priceTiers") if existing.get("priceTiers") is not None else []),
              "stockStatus": pe.get("availabilityText") or existing.get("stockStatus"),
              "specBlocks": pe["specBlocks"] if pe.get("specBlocks") else existing.get("specBlocks"),
              "pageExtract": {"specText": pe.get("specText") or "", "extractedAt": _now()}, "_pendingApiChange": False}
    record["searchBlob"] = " ".join(x for x in (existing.get("searchBlob"), pe.get("specText") or "") if x)
    write_indexed_product(record)
    return record


def register_sitemap_url(url=None, lastmod=None, product_id=None, mpn=None):
    if not url:
        return None
    m = search(r"\/part\/([^/?#]+)", url, "i")
    pid = product_id or ((m.group(1).split("-")[0] if m else "") or "").strip()
    if not pid or len(pid) < 10:
        return {"url": url, "lastmod": lastmod, "stub": True}
    ex = read_indexed_product(pid) or {}
    record = {"productId": pid, "mpn": mpn or ex.get("mpn") or "", "url": url, "refreshClass": REFRESH_CLASS["STATIC"],
              "apiFingerprint": ex.get("apiFingerprint") or "", "apiSyncedAt": ex.get("apiSyncedAt") or 0,
              "stockStatus": ex.get("stockStatus") or "", "searchBlob": ex.get("searchBlob") or "",
              "pageCrawledAt": ex.get("pageCrawledAt"), "pageContentHash": ex.get("pageContentHash"), "unitPriceUsd": ex.get("unitPriceUsd"),
              "priceTiers": _keep(ex, "priceTiers", []), "specBlocks": ex.get("specBlocks") or [], "sitemapLastmod": lastmod or None,
              "discoveredAt": _keep(ex, "discoveredAt", _now())}
    write_indexed_product(record)
    return record


def read_sitemap_state() -> dict:
    try:
        return json.loads((get_rochester_index_dir() / "sitemap-state.json").read_text("utf-8"))
    except Exception:
        return {"sitemaps": {}}


def write_sitemap_state(state) -> None:
    _ensure_dirs()
    (get_rochester_index_dir() / "sitemap-state.json").write_text(_dump(state, 2), "utf-8")


def get_rochester_index_stats() -> dict:
    base = get_rochester_index_dir()
    try:
        products = [f for f in os.listdir(base / "products") if f.endswith(".json")]
        mpn = [f for f in os.listdir(base / "mpn") if f.endswith(".json")]
        try:
            state = json.loads((base / "sitemap-state.json").read_text("utf-8"))
        except Exception:
            state = {}
        return {"indexDir": str(base), "productFiles": len(products), "mpnPointers": len(mpn), "sitemapState": state}
    except Exception:
        return {"indexDir": str(base), "productFiles": 0, "mpnPointers": 0, "sitemapState": {}}


def search_indexed_keywords(tokens=None, limit: int = 12) -> list:
    terms = [t for t in (normalize_part_key(x) for x in tokens or []) if len(t) >= 3]
    if not terms:
        return []
    base = get_rochester_index_dir() / "products"
    try:
        files = os.listdir(base)
    except Exception:
        return []
    try:
        cap = int(float(os.environ.get("ROCHESTER_INDEX_SCAN_CAP") or 0)) or 2500
    except ValueError:
        cap = 2500
    scored = []
    for f in files[:cap]:
        if not f.endswith(".json"):
            continue
        try:
            row = json.loads((base / f).read_text("utf-8"))
        except Exception:
            continue
        blob = str(row.get("searchBlob") or "")
        if not blob:
            continue
        score = sum((4 if len(t) >= 6 else 2) for t in terms if t in blob)
        if score > 0:
            scored.append((score, row))
    scored.sort(key=lambda r: -r[0])
    return [r for _, r in scored[:limit]]
