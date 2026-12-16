"""Where the Rochester part finder gets candidate parts from (port of server/rag/rochesterPartSource.js).

  ROCHESTER_PART_INDEX=true   → MongoDB index (rochester_part_profiles), ~0 server RAM
  ROCHESTER_PART_INDEX=false  → live rocelec.com catalogue API per question
  ROCHESTER_PART_INDEX=file   → in-memory file index
  unset                       → MongoDB when MONGODB_URI is set, else live

Full port: mode, part meta, profile lookup and the requirement / replacement candidate pools for
every mode (MongoDB, live rocelec.com search API, in-memory file index).
"""
from __future__ import annotations

import asyncio
import gzip
import json
import logging
import os
from typing import Any

from ..env import DATA_DIR
from ..util.jsre import replace, search

log = logging.getLogger("rochester.part_source")
META_FILE = DATA_DIR / "rochester_part_meta.json.gz"


def part_key(s: Any) -> str:
    """rochesterPartIndex.partKey: upper-case, alphanumerics only."""
    return replace(str(s or "").upper(), r"[^A-Z0-9]", "", "g")


def part_source_mode() -> str:
    v = str(os.environ.get("ROCHESTER_PART_INDEX", "")).strip().lower()
    if v in ("true", "1", "yes", "mongo", "mongodb"):
        return "mongo"
    if v in ("false", "0", "no", "live", "api"):
        return "live"
    if v == "file":
        return "file"
    return "mongo" if os.environ.get("MONGODB_URI") else "live"


_meta: dict | None = None


def load_part_meta() -> dict:
    global _meta
    if _meta is not None:
        return _meta
    try:
        raw = json.loads(gzip.decompress(META_FILE.read_bytes()).decode("utf-8"))
        raw["phraseByGroup"] = {str(g.get("name", "")).lower(): g.get("phrases") or [] for g in raw.get("groups", [])}
        _meta = raw
        log.info("[part source] meta: %d groups, %d parts with Milvus datasheets (mode %s)",
                 len(raw.get("groups", [])), len(raw.get("docs") or {}), part_source_mode())
    except (OSError, ValueError) as err:
        log.warning("[part source] meta not loaded: %s", err)
        _meta = {"groups": [], "docs": {}, "phraseByGroup": {}}
    return _meta


def technology_group_names(min_count: int = 3) -> list[str]:
    m = load_part_meta()
    return [g["name"] for g in m["groups"] if g.get("name") and g.get("count", 0) >= min_count]


def device_group_phrases(groups: list[str], max_n: int = 1) -> list[str]:
    m = load_part_meta()
    out: list[str] = []
    for g in groups:
        for p in (m["phraseByGroup"].get(str(g).lower()) or [])[:max_n]:
            if p not in out:
                out.append(p)
    return out


def with_docs(p: dict | None) -> dict | None:
    if not p or p.get("documentIds"):
        return p
    ids = (load_part_meta().get("docs") or {}).get(p.get("productId"))
    return {**p, "documentIds": ids} if ids else p


# ------------------------------------------------------------------------------- MongoDB
def parts_db_name() -> str:
    return os.environ.get("ROCHESTER_PARTS_DB") or os.environ.get("MONGODB_DB_NAME") or "advanced_energy"


def parts_collection_name() -> str:
    return os.environ.get("ROCHESTER_PARTS_COLLECTION") or "rochester_part_profiles"


PROJECTION = {"keys": 0, "inStock": 0, "hasDocs": 0}
_collection = None
_lock = asyncio.Lock()


async def parts_collection():
    global _collection
    if _collection is not None:
        return _collection
    async with _lock:
        if _collection is None:
            from pymongo import AsyncMongoClient

            client = AsyncMongoClient(os.environ["MONGODB_URI"], serverSelectionTimeoutMS=8000, maxPoolSize=5)
            _collection = client[parts_db_name()][parts_collection_name()]
    return _collection


def from_mongo(d: dict | None) -> dict | None:
    if not d:
        return None
    return {
        "productId": d.get("_id"),
        "mpn": d.get("mpn"),
        "generic": d.get("generic"),
        "sku": d.get("sku") or d.get("mpn"),
        "manufacturer": d.get("manufacturer"),
        "description": d.get("description"),
        "group": d.get("group"),
        "subcategory": d.get("subcategory"),
        "package": d.get("package"),
        "pins": d.get("pins"),
        "stockingOption": d.get("stockingOption"),
        "onHandSnapshot": d.get("onHandSnapshot"),
        "datasheetUrl": True if d.get("hasDs") else "",
        "documentIds": d.get("documentIds") or [],
        "active": True,
    }


async def _mongo_profile(part: str) -> dict | None:
    col = await parts_collection()
    key = part_key(part)
    if len(key) < 3:
        return None
    exact = await col.find_one({"keys": key}, projection=PROJECTION)
    if exact:
        return from_mongo(exact)
    if len(key) < 5:
        return None
    prefixes = [key[:n] for n in range(len(key) - 1, 4, -1)]
    longer, shorter = await asyncio.gather(
        col.find({"keys": {"$regex": f"^{key}"}}, projection=PROJECTION).limit(20).to_list(),
        col.find({"keys": {"$in": prefixes}}, projection=PROJECTION).limit(20).to_list(),
    )

    def dist(d):
        return min((abs(len(k) - len(key)) for k in d.get("keys") or []), default=10 ** 9)

    cands = sorted(longer + shorter, key=dist)
    return from_mongo(cands[0]) if cands else None


async def _live_profile(part: str, client_config: dict | None) -> dict | None:
    from ..catalog.catalog import fetch_rochester_catalog_products
    from ..catalog.part_index import pick_live_product, profile_from_catalog_product
    try:
        live = await fetch_rochester_catalog_products(query=part, client_config=client_config)
    except Exception:  # noqa: BLE001
        live = []
    exact = pick_live_product(live, part)
    return with_docs(profile_from_catalog_product(exact)) if exact else None


async def get_part_profile(part: str = "", *, client_config: dict | None = None) -> dict | None:
    """Catalogue profile of a part (exact MPN / SKU, else the closest spelling)."""
    if not part:
        return None
    mode = part_source_mode()
    if mode == "file":
        from ..catalog.part_index import find_part_profile
        return find_part_profile(part)
    if mode == "mongo":
        try:
            return await _mongo_profile(part)
        except Exception as err:  # noqa: BLE001
            log.warning("[part source] MongoDB profile failed, using live API: %s", err)
    return await _live_profile(part, client_config)


def part_source_ready() -> bool:
    mode = part_source_mode()
    if mode == "file":
        from ..catalog.part_index import load_part_index
        return bool(load_part_index())
    if mode == "mongo":
        return bool(os.environ.get("MONGODB_URI"))
    return True


class PartList(list):
    """list carrying the JS array's extra props (_pool, _relaxedSoft, _docRelevance)."""
    _pool = None
    _relaxedSoft = None
    _docRelevance = None


def _phrase_regex(phrase: str = ""):
    import re
    words = [w for w in re.split(r"[^a-z0-9.%µ]+", str(phrase).lower()) if w]
    if not words:
        return None
    return "(?i)" + "[^a-z0-9]*".join(re.escape(w) for w in words)


def _pool_limit() -> int:
    try:
        return int(float(os.environ.get("ROCHESTER_PART_POOL_LIMIT") or 2500))
    except ValueError:
        return 2500


def _rx(pattern: str) -> dict:
    flags = ""
    if pattern.startswith("(?i)"):
        pattern, flags = pattern[4:], "i"
    return {"$regex": pattern, "$options": flags} if flags else {"$regex": pattern}


def package_filter(q: dict) -> list:
    """The package the user asked for, on the catalogue's package field (exact for every part): q['packageRegex'] (family)
    and q['packagePins']. A part with no package recorded stays, to be shown as not verified."""
    if not q.get("packageRegex"):
        return []
    empty = {"package": {"$in": [None, ""]}}
    out = [{"$or": [{"package": {"$regex": q["packageRegex"], "$options": "i"}}, empty]}]
    if q.get("packagePins"):
        n = int(q["packagePins"])
        out.append({"$or": [{"pins": n}, {"pins": str(n)}, {"package": {"$regex": rf"(?<!\d){n}(?!\d)"}}, empty]})
    return out


async def _mongo_requirement_pool(q: dict) -> list:
    from ..catalog.part_index import is_identifier_term, manufacturer_codes_for_name
    col = await parts_collection()
    base: dict = {"hasDocs": True} if q.get("requireDocs") else {}
    mfr_codes = manufacturer_codes_for_name(q["manufacturer"]) if q.get("manufacturer") else []
    if mfr_codes and any(is_identifier_term(t) for t in q.get("mustTerms") or []):
        mfr_codes.append("REI")
    if mfr_codes:
        base["manufacturer"] = {"$regex": f"(?:^|;)(?:{'|'.join(mfr_codes)})(?:;|$)"}

    def fields_or(r):
        return [{"description": _rx(r)}, {"group": _rx(r)}, {"subcategory": _rx(r)}, {"mpn": _rx(r)}, {"generic": _rx(r)}]

    terms = [t for t in q.get("mustTerms") or [] if t]
    id_res = [r for r in (_phrase_regex(replace(str(t), r"x+$", "", "i")) for t in terms if is_identifier_term(t)) if r]
    words = [{"$or": fields_or(r)} for r in (_phrase_regex(t) for t in terms if not is_identifier_term(t)) if r]
    must = [{"$or": [f for r in id_res for f in fields_or(r)]}] if id_res else []  # a part-number stem the user typed is hard
    if words:  # catalogue words decide only for parts without a datasheet; a part with one is checked against its datasheet
        must.append({"$or": [{"hasDocs": True}, {"$and": words}]})
    must += package_filter(q)
    if must:
        base["$and"] = must
    sort = [("hasDocs", -1), ("inStock", -1), ("onHandSnapshot", -1)]  # datasheet-backed parts first; stock only breaks ties
    lim = _pool_limit()
    jobs = []
    if q.get("groups"):
        in_groups = {"$or": [{"group": {"$in": q["groups"]}}, {"subcategory": {"$in": q["groups"]}}]}
        jobs.append(col.find({**base, **in_groups}, projection=PROJECTION).sort(sort).limit(lim).to_list())
        jobs.append(col.find({**base, **in_groups, "hasDocs": True}, projection=PROJECTION).limit(lim).to_list())
    for d in [d for d in q.get("deviceTerms") or [] if d][:3]:
        phrase = str(d).replace(chr(34), "")
        jobs.append(col.find({**base, "$text": {"$search": f'"{phrase}"'}}, projection=PROJECTION).sort(sort).limit(lim).to_list())
    if q.get("queryText"):
        # The user's own words (OR-search ranked by text score): finds the right family when the resolver's device type / group missed it.
        jobs.append(col.find({**base, "$text": {"$search": str(q["queryText"])[:300]}}, projection={**PROJECTION, "score": {"$meta": "textScore"}})
                    .sort([("score", {"$meta": "textScore"})]).limit(150).to_list())
    n_plain = len(jobs)
    for iface in [t for t in q.get("interfaceTerms") or [] if t][:2]:
        # An interface the user requires ("I2C"): the phrase must be in the description, ranked by the user's other words - finds
        # parts filed under an unexpected catalogue group (an I2C current monitor under Supervisors).
        jobs.append(col.find({**{k: v for k, v in base.items() if k != "hasDocs"}, "$text": {"$search": f'"{iface}" {str(q.get("queryText") or "")[:250]}'}},
                             projection={**PROJECTION, "score": {"$meta": "textScore"}}).sort([("score", {"$meta": "textScore"})]).limit(100).to_list())
    from ..catalog.part_index import text_tokens
    words = set(str(q.get("queryText") or "").split())
    seen, out = set(), []
    for i, lst in enumerate(await asyncio.gather(*jobs)):
        text_job = bool(words) and i == n_plain - 1 and q.get("queryText")
        for d in lst:
            if text_job and not words & set(text_tokens(f"{d.get('description') or ''} {d.get('group') or ''}")):
                continue  # a text-score hit must share one of the user's distinctive words in its own description
            if d["_id"] not in seen:
                seen.add(d["_id"])
                out.append({**from_mongo(d), **({"_ifaceHit": True} if i >= n_plain else {})})  # kept through ranking below
    return out


_STOP = set("the and for with from tray tube reel t/r cut tape bulk each pack".split(" "))


def _description_words(text: str = "", max_n: int = 10) -> list[str]:
    from ..catalog.part_index import text_tokens
    from ..util.jsre import test
    return [w for w in text_tokens(text) if len(w) >= 3 and not test(r"^\d", w) and w not in _STOP][:max_n]


async def _mongo_replacement_pool(orig: dict) -> list:
    from ..catalog.part_index import core_number
    col = await parts_collection()
    scope = {"group": orig["group"]} if orig.get("group") else ({"subcategory": orig["subcategory"]} if orig.get("subcategory") else None)
    if not scope:
        return []
    words = _description_words(orig.get("description"))
    jobs = []
    lim = _pool_limit()
    if words:
        jobs.append(col.find({**scope, "$text": {"$search": " ".join(words)}}, projection={**PROJECTION, "score": {"$meta": "textScore"}})
                    .sort([("score", {"$meta": "textScore"})]).limit(lim).to_list())
    core = core_number(orig.get("mpn"))
    if core:
        jobs.append(col.find({**scope, "mpn": {"$regex": f"^[A-Z]{{1,5}}{core}(?![0-9])"}}, projection=PROJECTION).limit(300).to_list())
    seen, out = set(), []
    for lst in await asyncio.gather(*jobs):
        for d in lst:
            if d["_id"] not in seen:
                seen.add(d["_id"])
                out.append(from_mongo(d))
    return out


# ------------------------------------------------------------------------------- live rocelec.com API
ORIGIN = "https://www.rocelec.com"
ROOT_CATEGORY = "0ZG4w0000008VRGGA2"


def _search_url() -> str:
    ws = os.environ.get("ROCHESTER_WEBSTORE_ID") or "0ZE4w0000008UotGAE"
    return f"{ORIGIN}/webruntime/api/services/data/v68.0/commerce/webstores/{ws}/search/product-search?language=en-US&asGuest=true&htmlEncode=false"


def _live_detail_limit() -> int:
    try:
        return int(float(os.environ.get("ROCHESTER_LIVE_DETAIL_LIMIT") or 40))
    except ValueError:
        return 40


async def _live_search(search_term: str = "", group: str = "", page_size: int = 200, page: int = 0) -> list:
    import httpx
    body: dict = {"categoryId": ROOT_CATEGORY, "page": page, "pageSize": page_size, "includePrices": False}
    if search_term:
        body["searchTerm"] = search_term
    if group:
        body["refinements"] = [{"nameOrId": "TechnologyGroup__c", "type": "DistinctValue", "attributeType": "Custom", "values": [group]}]
    timeout = float(os.environ.get("ROCHESTER_LIVE_SEARCH_TIMEOUT_MS") or 12000) / 1000
    try:
        async with httpx.AsyncClient(timeout=timeout) as c:
            res = await c.post(_search_url(), json=body, headers={"Accept": "application/json", "User-Agent": "Mozilla/5.0 (Rochester assistant)"})
            data = res.json()
    except Exception:  # noqa: BLE001
        return []
    if not data or isinstance(data, list):
        return []

    def v(x):
        val = x.get("value") if isinstance(x, dict) and "value" in x else x
        return val if val is not None else ""

    out = []
    for p in ((data.get("productsPage") or {}).get("products") or []):
        f = p.get("fields") or {}
        out.append({"productId": p.get("id"), "mpn": str(v(f.get("ProductCode")) or p.get("name") or ""), "description": str(v(f.get("Description")) or "")})
    return out


async def _live_profiles(ids: list, client_config) -> list:
    if not ids:
        return []
    from ..catalog.catalog import catalog_config
    from ..catalog.dynamic_crawler import crawl_commerce_bulk_products
    from ..catalog.part_index import profile_from_catalog_product
    cfg = catalog_config(client_config or {})

    async def chunk(c):
        try:
            return await crawl_commerce_bulk_products(cfg, c, None, 15_000)
        except Exception:  # noqa: BLE001
            return []

    lists = await asyncio.gather(*(chunk(ids[i:i + 20]) for i in range(0, len(ids), 20)))
    return [with_docs({**profile_from_catalog_product(p), "onHandSnapshot": 0, "active": True}) for lst in lists for p in lst]


async def _live_requirement_pool(q: dict, client_config) -> list:
    from ..catalog.part_index import phrase_in
    device = [d for d in q.get("deviceTerms") or [] if d]
    must = [m for m in q.get("mustTerms") or [] if m]
    term = " ".join(dict.fromkeys(x for x in [device[0] if device else None, *must] if x))
    docs = load_part_meta().get("docs") or {}
    pages = 2 if q.get("requireDocs") else 1
    jobs = [_live_search(term, g, page=pg) for g in (q.get("groups") or [])[:2] for pg in range(pages)]
    if not q.get("groups") or not jobs:
        jobs += [_live_search(term, page=pg) for pg in range(pages)]
    hits: dict = {}
    for lst in await asyncio.gather(*jobs):
        for h in lst:
            if h.get("productId") and h["productId"] not in hits:
                hits[h["productId"]] = h
    short = [h for h in hits.values() if (not q.get("requireDocs") or docs.get(h["productId"])) and all(phrase_in(h["description"], m) for m in must)]
    short = sorted(({"h": h, "s": 2 if any(phrase_in(h["description"], d) for d in device) else 0} for h in short), key=lambda x: -x["s"])
    return await _live_profiles([x["h"]["productId"] for x in short[:_live_detail_limit()]], client_config)


async def _live_replacement_pool(orig: dict, client_config) -> list:
    from ..catalog.part_index import core_number, text_tokens
    words = _description_words(orig.get("description"), 6)
    if not words and not orig.get("group"):
        return []
    core = core_number(orig.get("mpn"))

    async def none():
        return []

    lists = await asyncio.gather(_live_search(" ".join(words), orig.get("group") or ""),
                                 _live_search(core, orig.get("group") or "") if core else none())
    seen, hits = set(), []
    for h in [h for lst in lists for h in lst]:
        if h.get("productId") and h["productId"] not in seen:
            seen.add(h["productId"])
            hits.append(h)
    orig_words = set(_description_words(orig.get("description"), 30))
    scored = []
    for h in hits:
        if part_key(h["mpn"]) == part_key(orig.get("mpn")):
            continue
        w = text_tokens(h["description"])
        shared = sum(1 for x in orig_words if x in w)
        scored.append({"h": h, "s": shared / max(1, len(orig_words)) + (1 if core and core_number(h["mpn"]) == core else 0)})
    scored.sort(key=lambda x: -x["s"])
    return await _live_profiles([x["h"]["productId"] for x in scored[:_live_detail_limit()]], client_config)


async def _with_fallback(label, mongo_fn, live_fn):
    if part_source_mode() == "mongo":
        try:
            return await mongo_fn()
        except Exception as err:  # noqa: BLE001
            log.warning("[part source] MongoDB %s failed, using live API: %s", label, err)
    return await live_fn()


async def _query_doc_relevance(q: dict, pool: list):
    import time
    from ..catalog.part_index import find_parts_by_requirement
    if not q.get("relevanceQuery") or os.environ.get("ROCHESTER_FINDER_RELEVANCE") == "0":
        return None
    t0 = time.monotonic()
    try:
        gated = find_parts_by_requirement({**q, "profiles": pool, "limit": 100_000, "perFamily": 1_000, "docRelevance": None})
        # only the best catalogue matches' datasheets are ranked (ranking orders the pool; unranked parts stay in it and are verified)
        docs = list(dict.fromkeys(d for p in gated for d in p.get("documentIds") or []))[:int(os.environ.get("ROCHESTER_RELEVANCE_DOCS", "40"))]
        if not docs:
            return None
        from ..rag_lib.search_milvus import rank_documents_by_query_milvus
        rel = await rank_documents_by_query_milvus(q["relevanceQuery"], docs, target="rochester")
        log.info("[part source] relevance: %s parts, %s docs → %s ranked (%s ms)", len(gated), len(docs), len(rel), int((time.monotonic() - t0) * 1000))
        return rel
    except Exception as err:  # noqa: BLE001
        log.warning("[part source] relevance ranking skipped: %s", err)
        return None


async def _requirement_candidates_once(q: dict, client_config) -> PartList:
    from ..catalog.part_index import find_parts_by_requirement
    if part_source_mode() == "file":
        out = PartList(find_parts_by_requirement(q))
        return out
    discovery = asyncio.ensure_future(_safe_discovery(q))  # datasheet discovery runs while the catalogue pool is built
    pool = await _with_fallback("requirement pool", lambda: _mongo_requirement_pool(q), lambda: _live_requirement_pool(q, client_config))
    doc_rel = q.get("docRelevance") or await _query_doc_relevance(q, pool)
    out = PartList(find_parts_by_requirement({**q, "profiles": pool, "docRelevance": doc_rel}))
    have = {part_key(p.get("mpn")) for p in out}
    from ..catalog.part_index import text_tokens
    words = set(str(q.get("queryAll") or "").split())
    hits = sorted((p for p in pool if p.get("_ifaceHit") and part_key(p.get("mpn")) not in have),
                  key=lambda p: -len(words & set(text_tokens(f"{p.get('description') or ''} {p.get('group') or ''}"))))
    out.extend(hits[:12])  # required-interface hits closest to the whole request survive the rank cut
    have = {part_key(p.get("mpn")) for p in out}
    found = [p for p in await discovery if part_key(p.get("mpn")) not in have]
    out.extend(found)  # datasheets whose own opening pages match the request: discovery beyond the catalogue description
    out._pool = len(pool) + len(found)
    out._docRelevance = doc_rel
    return out


_doc_products: dict[str, list[str]] | None = None


def _products_by_document() -> dict[str, list[str]]:
    """documentId → catalogue productIds (reverse of the meta docs map written by scripts/mark_milvus_docs.py)."""
    global _doc_products
    if _doc_products is None:
        rev: dict[str, list[str]] = {}
        for pid, docs in (load_part_meta().get("docs") or {}).items():
            for d in docs or []:
                rev.setdefault(d, []).append(pid)
        _doc_products = rev
    return _doc_products


async def discovered_parts(q: dict, max_docs: int = 40, per_doc: int = 3) -> list:
    """Parts whose datasheet's opening pages match the request (Milvus hybrid search over title / features / description /
    applications, manufacturer filter): found even when the catalogue's one-line description never states the requirement.
    Datasheet order is kept; a few orderables per datasheet, in-stock first. Marked _docHit (rank)."""
    from ..catalog.part_index import manufacturer_codes_for_name
    from ..rag_lib.search_milvus import discover_documents_milvus
    query = str(q.get("discoveryQuery") or "").strip()
    if not query or part_source_mode() != "mongo":
        return []
    codes = manufacturer_codes_for_name(q["manufacturer"]) if q.get("manufacturer") else []
    docs = await discover_documents_milvus(query, codes, target="rochester", limit=max_docs)
    rev = _products_by_document()
    pids = list(dict.fromkeys(pid for d in docs for pid in rev.get(d, [])))
    if not pids:
        return []
    col = await parts_collection()
    flt: dict = {"_id": {"$in": pids[:2000]}}
    if codes:
        flt["manufacturer"] = {"$regex": f"(?:^|;)(?:{'|'.join(codes)})(?:;|$)"}
    if package_filter(q):
        flt["$and"] = package_filter(q)
    rows = [from_mongo(d) for d in await col.find(flt, projection=PROJECTION).to_list(length=None)]
    exclude = {part_key(k) for k in q.get("excludeKeys") or []}
    rows = [p for p in rows if part_key(p.get("mpn")) not in exclude]
    rank = {d: i for i, d in enumerate(docs)}
    best = lambda p: min((rank[d] for d in p.get("documentIds") or [] if d in rank), default=len(rank))  # noqa: E731
    rows.sort(key=lambda p: (best(p), -(1 if str(p.get("onHandSnapshot") or "0") not in ("0", "") else 0)))
    out, per = [], {}
    for p in rows:
        b = best(p)
        if per.get(b, 0) < per_doc:
            per[b] = per.get(b, 0) + 1
            out.append({**p, "_docHit": b + 1})
    return out


async def _safe_discovery(q: dict) -> list:
    try:
        return await discovered_parts(q)
    except Exception as err:  # noqa: BLE001
        log.warning("[part source] datasheet discovery skipped: %s", err)
        return []


def _min_strict() -> int:
    try:
        return int(float(os.environ.get("ROCHESTER_FINDER_MIN_STRICT") or 6))
    except ValueError:
        return 6


async def requirement_candidates(q: dict | None = None, *, client_config=None) -> PartList:
    """Tier 1: every must-term filters. Too few parts → tier 2: family terms filter, the rest rank."""
    import json as _json
    import time
    from ..catalog.part_index import is_identifier_term
    q = q or {}
    t0 = time.monotonic()
    must = [t for t in q.get("mustTerms") or [] if t]
    out = await _requirement_candidates_once(q, client_config)
    tier = "strict"
    if must and len(out) < _min_strict():
        hard = [t for t in must if is_identifier_term(t)]
        soft = [t for t in must if not is_identifier_term(t)]
        if soft:
            relaxed = await _requirement_candidates_once({**q, "mustTerms": hard, "anyTerms": list(dict.fromkeys([*(q.get("anyTerms") or []), *soft])),
                                                          "anyWeight": 3}, client_config)
            if len(relaxed) > len(out):
                seen = {part_key(p.get("mpn")) for p in out}
                merged = PartList([*out, *(p for p in relaxed if part_key(p.get("mpn")) not in seen)][:q.get("limit") or 30])
                merged._pool = relaxed._pool
                merged._relaxedSoft = soft
                out = merged
                tier = f"relaxed(hard={_json.dumps(hard)} soft={_json.dumps(soft)})"
    log.info("[part source] %s requirement pool %s → %s %s (%s ms)", part_source_mode(), out._pool if out._pool is not None else "-", len(out), tier,
             int((time.monotonic() - t0) * 1000))
    return out


async def replacement_candidates(part: str = "", opts: dict | None = None, *, client_config=None) -> dict:
    import time
    from ..catalog.part_index import find_replacement_candidates
    opts = opts or {}
    kw = {"limit": opts.get("limit", 12), "prefer_in_stock": opts.get("preferInStock", True), "original_profile": opts.get("originalProfile"),
          "exclude_keys": opts.get("excludeKeys") or [], "exclude_manufacturers": opts.get("excludeManufacturers") or [],
          "manufacturer": opts.get("manufacturer") or ""}
    t0 = time.monotonic()
    if part_source_mode() == "file":
        return find_replacement_candidates(part, **kw)
    orig = opts.get("originalProfile") or await get_part_profile(part, client_config=client_config)
    if not orig:
        return {"original": None, "candidates": []}
    pool = await _with_fallback("replacement pool", lambda: _mongo_replacement_pool(orig), lambda: _live_replacement_pool(orig, client_config))
    out = find_replacement_candidates(part, **{**kw, "original_profile": orig}, profiles=pool)
    log.info("[part source] %s replacement pool %s → %s (%s ms)", part_source_mode(), len(pool), len(out["candidates"]), int((time.monotonic() - t0) * 1000))
    return out


async def keep_manufacturer_hits(hits: list, manufacturer: str = "") -> list:
    """Unscoped datasheet hits (no part named) restricted to the manufacturer the user required (a TI-only request must not
    answer from an Infineon datasheet). The hit's part is looked up in the part index; unchanged when none matches."""
    from ..catalog.part_index import manufacturer_codes_for_name
    codes = manufacturer_codes_for_name(manufacturer) if manufacturer else []
    mpns = list(dict.fromkeys(str(h.get("product") or "") for h in hits or [] if h.get("product")))
    if not codes or not mpns:
        return hits
    try:
        col = await parts_collection()
        docs = await col.find({"mpn": {"$in": mpns}}, projection={"mpn": 1, "manufacturer": 1}).to_list()
    except Exception:  # noqa: BLE001
        return hits
    code_re = rf"(?:^|;)(?:{'|'.join(codes)})(?:;|$)"
    ok = {part_key(d.get("mpn")) for d in docs if search(code_re, str(d.get("manufacturer") or ""))}
    kept = [h for h in hits if part_key(h.get("product")) in ok]
    return kept or hits
