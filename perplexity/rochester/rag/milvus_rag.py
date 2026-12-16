"""Rochester datasheet retrieval from the Milvus / Zilliz v2 collection (port of server/rag/rochesterMilvusRag.js).

Returns the pack shape the rest of the RAG code expects ({query, requestedPart, results: hits[]}).
On top of the hybrid search it: verifies which datasheets really describe the asked part, scopes
the search to them, and adds the chunks a single hybrid search misses (feature list, exact
identifiers, one search per ask, ratings, pins, referenced equations / tables, formula
constants); then it labels every spec-table chunk with its test conditions.
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import time
from typing import Any, Awaitable
from urllib.parse import unquote, urlparse

from ..rag_lib import search_milvus as sm
from ..shared.part_numbers import extract_part_candidates, normalize_part_key
from ..util.js import i32, num, num_or, uniq
from ..util.jsre import escape, find_all, match_all, replace, rx, search, split, test
from . import table_conditions as tc
from .part_source import get_part_profile

log = logging.getLogger("rochester.rag")


def milvus_row_to_hit(r: dict) -> dict:
    """Milvus row → hit object (chunkId, text, page, section, datasheet, documentId, metadata)."""
    leaf = str(r.get("section") or r.get("section_path") or "").strip()
    dist = r.get("distance")
    return {
        "chunkId": r.get("chunk_id"),
        "text": r.get("text") or "",
        "similarity": dist if isinstance(dist, (int, float)) and not isinstance(dist, bool) else None,
        "distance": None,
        "product": r.get("product_name") or r.get("product_generic") or None,
        "series": r.get("product_generic") or None,
        "section": leaf or None,
        "page": r.get("page"),
        "datasheet": r.get("datasheet_url") or None,
        "documentId": r.get("document_id") or None,
        "metadata": {
            "verifiedFor": r.get("verified_for") or None,
            "documentId": r.get("document_id") or None,
            "productName": r.get("product_name") or None,
            "productGeneric": r.get("product_generic") or None,
            "series": r.get("product_generic") or None,
            "manufacturer": r.get("manufacturer") or None,
            "manufacturerKey": r.get("manufacturer_key") or None,
            "section": leaf or None,
            "sectionPath": r.get("section_path") or None,
            "page": r.get("page"),
            "pageEnd": r.get("page_end"),
            "chunkIndex": r.get("chunk_index"),
            "isTable": bool(r.get("is_table")),
            "contentType": r.get("content_type") or None,
            "pipelineVersion": r.get("pipeline_version") or None,
            "datasheetUrl": r.get("datasheet_url") or None,
            "documentParts": r.get("document_parts") or None,
            "retrievalBackend": "milvus",
        },
    }


def digit_family_keys(key: str = "") -> list[str]:
    """Family members that differ in ONE digit, plus wildcard spellings ("87c196nt" → "8xc196nt")."""
    k = normalize_part_key(key)
    out: list[str] = []
    for i, ch in enumerate(k):
        if not ch.isdigit() or not ch.isascii():
            continue
        for c in "0123456789x":
            if c != ch:
                v = k[:i] + c + k[i + 1:]
                if v not in out:
                    out.append(v)
    return out


RELATED_CONTEXT_RE = rx(
    r"\b(?:related|other|similar|see also|also see|recommended|companion|alternative|competitive|competitor|replacement|replaces|upgrade|selector|selection guide|evaluation (?:kit|board)|reference design)\b",
    "i")


def identity_names_part(text: str = "", key: str = "", strict: bool = False) -> bool:
    """Does a datasheet's own title / first page name this part (literally, as a wildcard family
    "8XC196NT", or inside a numbered family range "MAX220–MAX249")?"""
    k = normalize_part_key(key)
    if len(k) < 4:
        return False
    flat = str(text or "").lower()
    maker_prefix = "(?:[a-z]{1,3})?" if test(r"^\d", k) else ""
    literal = rx(rf"(?:^|[^a-z0-9]){maker_prefix}{escape(k)}(?:[^a-z0-9]|$)", "g")
    for m in literal.finditer(flat):
        if strict and m.start() > 1500:
            break
        before = flat[max(0, m.start() - 250):m.start()]
        if not RELATED_CONTEXT_RE.search(before):
            return True
    for tok in find_all(r"[a-z0-9]*\d[a-z0-9]*x[a-z0-9]*|[a-z0-9]*x[a-z0-9]*\d[a-z0-9]*", flat, "g"):
        if len(tok) != len(k) or len(tok.replace("x", "")) < 3:
            continue
        if not any(c == "x" and k[i] != "x" for i, c in enumerate(tok)):
            continue
        if rx("^" + escape(tok).replace("x", "[0-9a-z]") + "$").search(k):
            return True
    km = search(r"^([a-z]+)(\d{2,})$", k)
    if km:
        n = int(km.group(2))
        for m in match_all(r"\b([a-z]{1,6})(\d{2,})\s*(?:[–—-]|to)\s*(?:([a-z]{1,6}))?(\d{2,})\b", flat, "g"):
            if m.group(1) != km.group(1) or (m.group(3) and m.group(3) != km.group(1)):
                continue
            if len(m.group(2)) != len(km.group(2)) or len(m.group(4)) != len(km.group(2)):
                continue
            lo, hi = int(m.group(2)), int(m.group(4))
            if hi > lo and hi - lo <= 200 and lo <= n <= hi:
                return True
    return False


def expand_slash_part_lists(text: str = "") -> str:
    """"87C196KR/JV/JT" → also 87C196JV, 87C196JT."""
    flat = str(text or "").lower()
    extra: list[str] = []
    for m in match_all(r"\b([a-z0-9-]{4,})((?:\/[a-z0-9-]{1,12})+)", flat, "g"):
        base = m.group(1)
        for seg in (s for s in m.group(2).split("/") if s):
            extra.append(seg if len(seg) >= len(base) - 1 else base[:len(base) - len(seg)] + seg)
    return f"{flat}\n{' '.join(extra)}" if extra else flat


def document_relation(doc: dict, identity_text: str = "", part: str = "", generic: str = "", strict: bool = False) -> str:
    """"own" / "named" / "other" / "unknown": how a datasheet relates to the asked part."""
    p = normalize_part_key(part)
    g = normalize_part_key(generic)
    name = normalize_part_key(doc.get("productName") or "")
    dg = normalize_part_key(doc.get("productGeneric") or "")

    def related(k):
        return bool(k) and len(k) >= 4 and any(x and (x == k or (len(k) >= 5 and k in x)) for x in (p, g))

    if related(dg) or (name and name == p):
        return "own"
    text = expand_slash_part_lists(identity_text)
    if (g and identity_names_part(text, g, strict)) or identity_names_part(text, p, strict):
        return "named"
    return "other" if (dg or name) else "unknown"


def _is_digit_sibling_key(a: str = "", b: str = "") -> bool:
    """"iso7740q1" vs "iso7741q1": same length, one differing digit."""
    if not a or not b or len(a) != len(b) or len(a) < 5 or a == b:
        return False
    diff = -1
    for i in range(len(a)):
        if a[i] == b[i]:
            continue
        if diff >= 0 or not test(r"\d", a[i]) or not test(r"\d", b[i]):
            return False
        diff = i
    return diff > 0


RELATION_SCORE = {"own": 3, "named": 2, "unknown": 0, "other": -1}
_verified_docs_cache: dict[str, dict] = {}


async def _safe(aw: Awaitable, default):
    try:
        return await aw
    except Exception:  # noqa: BLE001
        return default


async def verified_part_document_ids(part: str = "") -> dict:
    """Datasheets that really describe a part, best first. {"ids": [], "how": ""} = could not verify."""
    p = normalize_part_key(part)
    if len(p) < 4 or not test(r"\d", p):
        return {"ids": [], "how": ""}
    if p in _verified_docs_cache:
        return _verified_docs_cache[p]
    profile = await _safe(get_part_profile(part), None)
    matches = bool(profile) and any(v and normalize_part_key(v) == p for v in (profile.get("mpn"), profile.get("sku")))
    generic = str(profile.get("generic") or "").strip() if matches else ""
    profile_ids = [str(x) for x in (profile.get("documentIds") or [])] if matches else []

    text_hits_task = asyncio.create_task(_safe(sm.find_part_text_hits_milvus(part), [])) if len(p) >= 6 else None
    text_hits: dict[str, dict] = {}

    async def rate(docs: list[dict], strict: bool = False) -> list[dict]:
        if not docs:
            return []
        identity = await sm.load_document_identity_text_milvus([d["documentId"] for d in docs], chunks=3)
        out = []
        for d in docs:
            ident = identity.get(d["documentId"]) or ""
            relation = document_relation(d, ident, part, generic, strict)
            hit = text_hits.get(d["documentId"])
            if hit and relation in ("other", "unknown") and any(pg <= 2 for pg in hit["pages"]):
                relation = "named"
            in_mpn_list = p in [normalize_part_key(x) for x in (d.get("mpns") or [])]
            if (relation == "other" and in_mpn_list and str(d["documentId"]) in profile_ids
                    and _is_digit_sibling_key(normalize_part_key(d.get("productGeneric") or ""), normalize_part_key(generic))):
                relation = "named"
            name = normalize_part_key(d.get("productName"))
            prefix = 0
            while prefix < min(len(name), len(p)) and name[prefix] == p[prefix]:
                prefix += 1
            exact = name == p or bool(hit) or in_mpn_list or identity_names_part(expand_slash_part_lists(ident), p)
            dg = normalize_part_key(d.get("productGeneric") or "")
            specific = len(dg) if relation == "own" and dg and dg in p else 0
            out.append({**d, "relation": relation, "score": RELATION_SCORE[relation], "prefix": prefix,
                        "exact": exact, "specific": specific})
        return out

    def best(rated: list[dict]) -> list[dict]:
        ok = [d for d in rated if d["score"] >= 2]
        glen = len(normalize_part_key(generic))
        if glen <= 5:
            if any(d["exact"] for d in ok):
                ok = [d for d in ok if d["exact"]]
            else:
                top = max([0] + [d["specific"] for d in ok])
                if top > glen:
                    ok = [d for d in ok if d["specific"] == top or d["relation"] == "named"]
        elif any(d["exact"] for d in ok):
            ok = [d for d in ok if d["exact"]]
        return sorted(ok, key=lambda d: (-int(d["exact"]), -d["score"], -d["specific"], -d["prefix"]))[:6]

    direct = await sm.find_documents_by_mpn_keys_milvus([p] + ([generic] if generic else []), max_docs=30)
    text_hits = {h["documentId"]: h for h in ((await text_hits_task) if text_hits_task else [])}
    known = {d["documentId"] for d in direct}
    missing_profile = [x for x in uniq(profile_ids + [h["documentId"] for h in text_hits.values()
                                                      if any(pg <= 2 for pg in h["pages"])]) if x not in known][:12]
    profile_docs: list[dict] = []
    if missing_profile:
        rows = await sm.load_document_head_rows_milvus(missing_profile, chunks=1)
        seen: set[str] = set()
        for r in rows:
            if r.get("document_id") in seen:
                continue
            seen.add(r.get("document_id"))
            profile_docs.append({"documentId": r.get("document_id"), "productName": r.get("product_name") or "",
                                 "productGeneric": r.get("product_generic") or ""})
    rated_direct = await rate(direct + profile_docs)
    result = {"ids": [d["documentId"] for d in best(rated_direct)], "how": "verified"}
    all_other = all(d["relation"] == "other" for d in rated_direct)
    if not result["ids"] and all_other:
        base = normalize_part_key(generic or part)
        if len(base) >= 5 and test(r"\d", base):
            family = [d for d in await sm.find_documents_by_mpn_keys_milvus(digit_family_keys(base), max_docs=40)
                      if d["documentId"] not in known]
            rated_family = await rate(family, strict=True)
            ids = [d["documentId"] for d in best([d for d in rated_family if d["relation"] == "named"])]
            if ids:
                result = {"ids": ids, "how": "family"}
    log.info("[Rochester RAG] verified documents %s", json.dumps({
        "part": part, "generic": generic or None,
        "direct": [f"{d.get('productName')}:{d['relation']}" for d in rated_direct][:8],
        "used": result["how"], "ids": len(result["ids"])}))
    if len(_verified_docs_cache) > 500:
        _verified_docs_cache.pop(next(iter(_verified_docs_cache)))
    _verified_docs_cache[p] = result
    return result


async def _catalogue_scoped_chunks(query: str, part: str, top_k: int) -> dict | None:
    """The exact orderable part is not in any chunk's MPN list: scope through its catalogue record
    (its Milvus documents, then its generic part, then the catalogue datasheet PDF)."""
    profile = await get_part_profile(part)
    key = normalize_part_key(part)
    if not profile or not any(v and normalize_part_key(v) == key for v in (profile.get("mpn"), profile.get("sku"))):
        return None
    k = min(max(1, top_k), 20)
    if profile.get("documentIds"):
        out = await sm.search_datasheet_chunks(query=query, document_ids=profile["documentIds"], mpn=None, top_k=k)
        if out["mpnFiltered"]:
            return {"results": out["results"], "scopedBy": "catalogue_documents"}
    generic = str(profile.get("generic") or "").strip()
    if generic and normalize_part_key(generic) != key and len(normalize_part_key(generic)) >= 4:
        out = await sm.search_datasheet_chunks(query=query, mpn=generic, top_k=k)
        if out["mpnFiltered"]:
            return {"results": out["results"], "scopedBy": f"generic:{generic}"}
    filename = ""
    ds = profile.get("datasheetUrl")
    if isinstance(ds, str) and ds:
        u = urlparse(ds)
        if u.scheme and u.netloc:
            filename = unquote(u.path.split("/")[-1])
    if test(r"\.pdf$", filename, "i"):
        out = await sm.search_datasheet_chunks(query=query, pdf={"filename": filename, "url": ""}, top_k=k)
        if out["results"]:
            return {"results": out["results"], "scopedBy": "catalogue_pdf"}
    return None


UNIT_TOKEN_RE = rx(
    r"^[-+]?\d+(?:\.\d+)?(?:v|mv|kv|a|ma|ua|µa|na|hz|khz|mhz|ghz|w|mw|kw|ns|us|µs|ms|s|c|°c|k|ohms?|pf|nf|uf|µf|db|dbm|bits?|mb|kb|gb|pins?|x|th|st|nd|rd)?$",
    "i")
COMMON_CAPS = set(
    "THE AND FOR WHAT WHICH DOES HAVE WITH FROM THIS THAT ARE ITS IS IT OF IN ON TO A AN OR IF SO DO MAX MIN TYP PDF RAM ROM IC CHIP PART DATASHEET RoHS ECCN HTS USA".upper().split(" "))


def exact_identifier_tokens(query: str = "", part: str = "") -> list[str]:
    """Pin names (P19), register / bit names (CCB1, WDE), hex addresses (0AH) in a question."""
    part_keys = {k for k in [normalize_part_key(part)] if k}
    out: list[str] = []
    for raw in find_all(r"[A-Za-z0-9_#]+", str(query), "g"):
        t = replace(raw, r"^#", "")
        if len(t) < 2 or len(t) > 16:
            continue
        nk = normalize_part_key(t)
        if nk in part_keys or (len(nk) >= 6 and any(nk in k for k in part_keys)):
            continue
        if UNIT_TOKEN_RE.search(t) or test(r"^\d+$", t):
            continue
        mixed = test(r"[A-Za-z]", t) and test(r"\d", t)
        caps = test(r"^[A-Z][A-Z_]{1,7}$", t) and t not in COMMON_CAPS
        hexv = test(r"^(?:0x[0-9a-f]+|[0-9][0-9a-f]*h)$", t, "i")
        if mixed or caps or hexv:
            out.append(t)
    return uniq(out)[:5]


def _doc_parts_list(r: dict) -> list[str]:
    """[r.document_parts].flat().join(",").split(",") trimmed, non-empty."""
    dp = r.get("document_parts")
    flat = dp if isinstance(dp, list) else [dp]
    joined = ",".join("" if x is None else str(x) for x in flat)
    return [s.strip() for s in joined.split(",") if s.strip()]


def _with_part(r: dict, part: str) -> str:
    return ", ".join(uniq(_doc_parts_list(r) + [part]))


HEAD_STOPWORDS = set(
    "the and for are does did has have had its it this that what which who whom with from into about any can could would should will was were been being there their they them then than how many much what's is a an of to in on at by or if so do yes no type kind sort please tell me give show list part device chip datasheet".split(" "))


async def _identifier_chunks(query: str, part: str, results: list[dict]) -> list[dict]:
    tokens = exact_identifier_tokens(query, part)
    if not tokens:
        return []
    doc_ids = uniq(r.get("document_id") for r in results if r.get("document_id"))[:3]
    if not doc_ids:
        return []
    variants = uniq(v for t in tokens for v in (t, t.upper()))
    lists = await asyncio.gather(*(_safe(sm.find_chunks_with_token_milvus(t, doc_ids), []) for t in variants))
    by_id: dict[str, dict] = {}
    for i, rows in enumerate(lists):
        for r in rows:
            e = by_id.get(r["chunk_id"]) or {"row": r, "tokens": set()}
            e["tokens"].add(variants[i].upper())
            by_id[r["chunk_id"]] = e
    seen = {r.get("chunk_id") for r in results}
    words = [w for w in find_all(r"[a-z]{4,}", str(query).lower(), "g") if w not in HEAD_STOPWORDS]
    scored = []
    for e in by_id.values():
        if e["row"].get("chunk_id") in seen:
            continue
        text = str(e["row"].get("text") or "").lower()
        scored.append((e, len(e["tokens"]) * 10 + sum(1 for w in words if w in text)))
    scored.sort(key=lambda x: -x[1])
    return [{**e["row"], "document_parts": _with_part(e["row"], part)} for e, _ in scored[:3]]


async def _feature_head_chunks(query: str, part: str, results: list[dict]) -> list[dict]:
    """Front-page feature list chunks that contain a query word (capability questions)."""
    part_key = normalize_part_key(part)
    terms = [replace(w, r"(?:es|s)$", "") for w in uniq(find_all(r"[a-z][a-z0-9-]{2,}", str(query).lower(), "g"))
             if w not in HEAD_STOPWORDS and normalize_part_key(w) != part_key]
    terms = [w for w in terms if len(w) >= 3]
    if not terms:
        return []
    doc_ids = uniq(r.get("document_id") for r in results if r.get("document_id"))[:2]
    if not doc_ids:
        return []
    rows = await sm.load_document_head_rows_milvus(doc_ids, chunks=4)
    seen_ids = {r.get("chunk_id") for r in results}
    seen_text = {str(r.get("text") or "")[-400:] for r in results}
    res = [rx(rf"(?:^|[^a-z]){escape(t)}", "i") for t in terms]
    out = []
    for r in rows:
        if len(out) >= 2:
            break
        text = str(r.get("text") or "")
        if r.get("chunk_id") in seen_ids or text[-400:] in seen_text or num_or(r.get("page"), 0) > 3:
            continue
        if not any(x.search(text) for x in res):
            continue
        seen_text.add(text[-400:])
        out.append({**r, "document_parts": _with_part(r, part)})
    return out


ASPECT_STOPWORDS = set((
    "a an the its it this that these those of for to at in on with from by per into than then what which "
    "how does do did is are was were be been can could would should will shall may might give me tell show "
    "list also please there any much many exact exactly this part device datasheet value values spec specs "
    "specified specify guarantee guaranteed i we you my our use using if when where").split(" "))


def question_aspects(question: str = "", part: str = "") -> list[str]:
    """The separate asks of one question (up to seven)."""
    part_key = normalize_part_key(part)
    text = replace(str(question or ""), r"^\s*[A-Za-z0-9][\w#+,./-]{3,40}\s*:\s*", "")
    aspects: list[str] = []
    for piece in split(text, r"[?;]|,(?![^(]*\))|\b(?:and|also|plus|versus|vs\.?|while)\b", "i"):
        words = find_all(r"[a-z0-9µ°±][a-z0-9µ°±./()+-]*", piece.lower(), "g")
        content = [w for w in words if w not in ASPECT_STOPWORDS and (not part_key or part_key not in normalize_part_key(w))]
        if not content or len("".join(content)) < 4:
            continue
        aspects.append(" ".join(content))
    return uniq(aspects)[:7]


def _singularize_aspect(aspect: str = "") -> str:
    out = []
    for w in rx(r"\s+").split(str(aspect or "")):
        if len(w) <= 4 or test(r"(?:ss|us|is|ics)$", w):
            out.append(w)
        elif test(r"(?:anc|enc)es$", w):
            out.append(w[:-1])
        elif test(r"ies$", w):
            out.append(f"{w[:-3]}y")
        elif test(r"[^s]s$", w):
            out.append(w[:-1])
        else:
            out.append(w)
    return " ".join(out)


def _last_user_text(messages) -> str:
    for m in reversed(messages or []):
        if isinstance(m, dict) and m.get("role") == "user":
            return str(m.get("content") or "")
    return ""


def _supply_question(options: dict, query: str = "") -> str:
    """The latest question, or the latest earlier user turn that names a supply voltage."""
    latest = str(options.get("userQuestion") or _last_user_text(options.get("messages")) or query or "")
    if tc.question_supply_voltages(latest):
        return latest
    thread = options.get("threadMessages") if isinstance(options.get("threadMessages"), list) else options.get("messages")
    users = [m for m in (thread if isinstance(thread, list) else []) if isinstance(m, dict) and m.get("role") == "user"][-5:]
    for m in reversed(users):
        text = m.get("content") if isinstance(m.get("content"), str) else ""
        if tc.question_supply_voltages(text):
            return text
    return latest


async def _aspect_chunks(question: str, part: str, document_ids: list[str], results: list[dict]) -> list[dict]:
    """Top chunks per ask, inside the verified datasheets only."""
    aspects = question_aspects(question, part)
    if len(aspects) < 2 or not document_ids:
        return []

    async def one(a):
        try:
            o = await sm.search_datasheet_chunks(query=f"{part} {_singularize_aspect(a)}", document_ids=document_ids,
                                                 mpn=None, top_k=5)
            return o.get("results") or []
        except Exception:  # noqa: BLE001
            return []

    packs = list(await asyncio.gather(*(one(a) for a in aspects)))
    if len(packs) >= 3:
        freq: dict[str, int] = {}
        for pack in packs:
            for r in pack:
                freq[r["chunk_id"]] = freq.get(r["chunk_id"], 0) + 1
        hub_min = max(3, math.ceil(len(packs) * 0.6))
        packs = [[r for r in pack if freq.get(r["chunk_id"], 0) < hub_min] for pack in packs]
    seen = {r.get("chunk_id") for r in results}
    seen_text = {str(r.get("text") or "")[-300:] for r in results}
    out = []
    for rank in range(3):
        for pack in packs:
            r = pack[rank] if rank < len(pack) else None
            tail = str((r or {}).get("text") or "")[-300:]
            if not r or r.get("chunk_id") in seen or tail in seen_text:
                continue
            seen.add(r.get("chunk_id"))
            seen_text.add(tail)
            out.append(r)
    return out[:10]


RATING_ASKS = [
    {"ask": rx(r"dissipat|derat|power rating", "i"),
     "tokens": ["Dissipation", "dissipation", "DISSIPATION", "derate", "Derate", "derating", "Derating"],
     "value": rx(r"\d\s*(?:m?W)\b")},
    {"ask": rx(r"absolute[\s-]*max|abs\.?\s*max|stress rating", "i"),
     "tokens": ["ABSOLUTE MAXIMUM", "Absolute Maximum", "Absolute maximum", "Limiting values", "LIMITING VALUES"],
     "value": rx(r"\d")},
    {"ask": rx(r"absolute[\s-]*max|abs\.?\s*max|stress rating", "i"), "tokens": ["........"],
     "value": rx(r"\.{6,}\s*[-+±]?\(?[-+±]?\d[\d.]*\s*(?:k?V|m?A|°C|m?W)\b")},
    {"ask": rx(r"thermal resistance|θ\s?J[AC]|theta|R\s?th|junction[\s-]to[\s-](?:ambient|case)", "i"),
     "tokens": ["Thermal Resistance", "THERMAL RESISTANCE", "Thermal resistance", "thermal resistance"],
     "value": rx(r"°C\/W|K\/W|C\/W")},
    {"ask": rx(r"\b(?:die|junction)\s+temp|\bhow\s+hot\b|\bT\s?J\b|self[\s-]?heat|temperature\s+rise", "i"),
     "tokens": ["Thermal Information", "THERMAL INFORMATION", "Thermal information", "RθJA", "Junction-to-ambient", "junction-to-ambient"],
     "value": rx(r"°C\/W|K\/W|C\/W")},
    {"ask": rx(r"\buvlo\b|under[\s-]?voltage lock", "i"), "tokens": ["UVLO", "Undervoltage", "undervoltage", "UNDERVOLTAGE", "Turn-on threshold", "Turn-off threshold", "turn-on threshold", "Lockout", "lockout"],
     "value": rx(r"\d(?:\s*\|)*\s*m?V\b")},
    {"ask": rx(r"dropout|head[\s-]?room|lowest\s+input|minimum\s+input|min(?:imum)?\s+vin|still\s+regulat|stays?\s+in\s+regulation|100\s?%\s*duty|battery\s+(?:sags?|droops?)", "i"),
     "tokens": ["100% Duty", "100% duty", "100% Mode", "100% mode", "Dropout", "dropout", "DROPOUT"],
     "value": rx(r"V(?:IN|OUT|\b)")},
    {"ask": rx(r"\b(?:where(?:'s|\s+is|\s+are)\b[^?]{0,40}\bpins?\b|which\s+pins?\b|pin\s*(?:out|number|location|assignment)s?\b)", "i"),
     "tokens": ["Pin Functions", "PIN FUNCTIONS", "Pin Configuration", "PIN CONFIGURATION", "Pin Descriptions", "PIN DESCRIPTIONS"],
     "value": rx(r"\|")},
    {"ask": rx(r"\bpins?\s*#?\s*\d{1,2}\b", "i"),
     "tokens": ["Pin Functions", "PIN FUNCTIONS", "Pin Configuration", "PIN CONFIGURATION", "Pin Descriptions", "PIN DESCRIPTIONS"],
     "value": rx(r"\|")},
    # "Could I run the B side from 5 V?" / "is 40 V OK?": both the operating range and the damage limit decide it.
    {"ask": rx(r"\b(?:can|could|may)\s+I\s+(?:run|use|power|drive|supply|feed|apply|connect|operate)\b[^?]{0,60}\d\s*V\b|\bis\s+(?:a\s+)?\d[\d.]*\s*V\b[^?]{0,30}\b(?:ok|okay|safe|fine|allowed|acceptable)\b|\b(?:from|at)\s+(?:a\s+)?\d[\d.]*\s*V\s+(?:bus|rail|supply)\b", "i"),
     "tokens": ["ABSOLUTE MAXIMUM", "Absolute Maximum", "MAXIMUM RATINGS", "Maximum Ratings", "RECOMMENDED OPERATING", "Recommended Operating"],
     "value": rx(r"\d(?:\s*\|)*\s*V\b")},
    {"ask": rx(r"\b(?:supply|VCC|VDD|VIN|input|operating)\s+(?:voltage\s+)?range\b|\boperates?\s+from\b|\bwhat\s+(?:supply|VCC|VDD)\s+(?:voltage|range)", "i"),
     "tokens": ["Operating Conditions", "OPERATING CONDITIONS", "Recommended Operating", "RECOMMENDED OPERATING"],
     "value": rx(r"\d(?:\s*\|)*\s*V\b|±\s*\d+\s*%")},
    {"ask": rx(r"\bmin(?:imum)?\s+(?:load|output)\s+current|\bminimum\s+load\b|\bno[\s-]load\s+regulation", "i"),
     "tokens": ["Minimum Load", "MINIMUM LOAD", "Minimum Output Current", "minimum output current", "Minimum load"],
     "value": rx(r"\d\s*m?A\b")},
    {"ask": rx(r"\b(?:usable|input|full[\s-]?scale|differential)\s+(?:input\s+)?range\b|±\s*V\s?REF\s*/\s*gain|\bPGA\b[^?]{0,40}\brange", "i"),
     "tokens": ["Input Range", "INPUT RANGE", "Input range", "PGA", "Full-Scale", "full-scale", "Absolute input"],
     "value": rx(r"(?:AVDD|VDD|AVSS|Gain|FSR|V\s?REF)")},
    # Register code / reading questions need the datasheet's data-format table (temperature ↔ binary ↔ hex rows).
    {"ask": rx(r"\b0x[0-9a-f]{2,4}\b|\b(?:write|value|code|hex|bytes?)\b[^?]{0,60}\b(?:register|limit|THIGH|TLOW|T\s?CRIT)\b|\b(?:register|limit)\b[^?]{0,60}\d\s*°\s*C|\bin\s+hex\b", "i"),
     "tokens": ["Data Format", "DATA FORMAT", "data format", "TEMPERATURE DATA", "Temperature Data", "DIGITAL OUTPUT", "Digital Output"],
     "value": rx(r"[0-9A-F]{3,4}\s*(?:\||=)|\|\s*[01 ]{8,}\|")},
    # Mains / working-voltage questions on isolators need the insulation table, not only the 1-minute VISO line.
    {"ask": rx(r"\b(?:mains|working\s+voltage|reinforced|basic\s+insulation|VIORM|VIOTM|creepage|clearance|installation\s+class|isolation\s+(?:ratings?|voltage)|\d{3}\s*V\s*(?:rms|ac|drive|mains|line|bus)\b)", "i"),
     "tokens": ["VIORM", "Working Insulation", "Insulation Characteristics", "INSULATION CHARACTERISTICS", "Installation", "Creepage", "creepage"],
     "value": rx(r"V\s*(?:peak|pk|RMS|rms)|\bmm\b")},
    {"ask": rx(r"over[\s-]?heat|thermal\s+(?:shut\s?down|protection|limit)|over[\s-]?temperature|too\s+hot|\bTSD\b|\bOTP\b", "i"),
     "tokens": ["Thermal shutdown", "thermal shutdown", "THERMAL SHUTDOWN", "Thermal Shutdown", "overtemperature", "Overtemperature", "Tth(", "TSD"],
     "value": rx(r"\d(?:\s*\|)*\s*°\s*C")},
    {"ask": rx(r"brown[\s-]?out|\bbod\b", "i"), "tokens": ["Brownout", "brownout", "Brown-out", "brown-out", "BOD"],
     "value": rx(r"\d\s*V\b")},
]


def _question_words(question: str) -> list[str]:
    return [w for w in find_all(r"[a-z0-9][a-z0-9-]{2,}", str(question).lower(), "g") if w not in ASPECT_STOPWORDS]


async def _rating_chunks(question: str, document_ids: list[str], results: list[dict]) -> list[dict]:
    wanted = [r for r in RATING_ASKS if r["ask"].search(question)]
    if not wanted or not document_ids:
        return []
    doc_ids = document_ids[:3]
    seen = {r.get("chunk_id") for r in results}
    seen_text = {str(r.get("text") or "")[-300:] for r in results}
    words = _question_words(question)
    out = []
    for rating in wanted:
        lists = await asyncio.gather(*(_safe(sm.find_chunks_with_token_milvus(t, doc_ids, limit=30), []) for t in rating["tokens"]))
        by_id: dict[str, dict] = {}
        for r in (x for lst in lists for x in lst):
            if r and r.get("chunk_id") and r["chunk_id"] not in by_id:
                by_id[r["chunk_id"]] = r
        tails = [r for r in by_id.values() if any(t in str(r.get("text") or "")[-220:] for t in rating["tokens"])
                 and isinstance((r.get("metadata") or {}).get("chunkIndex"), int)]
        if tails:  # the section heading closes this chunk - its table starts in the next one
            nxt = await _safe(sm.load_chunks_by_index_milvus([{"documentId": (r.get("metadata") or {}).get("documentId") or r.get("document_id"),
                                                               "chunkIndex": r["metadata"]["chunkIndex"] + 1} for r in tails[:3]]), [])
            for r in nxt or []:
                if r and r.get("chunk_id") and r["chunk_id"] not in by_id:
                    by_id[r["chunk_id"]] = r
        ranked = [(r, sum(1 for w in words if w in str(r.get("text") or "").lower())) for r in by_id.values()
                  if r["chunk_id"] not in seen and rating["value"].search(str(r.get("text") or ""))]
        ranked.sort(key=lambda x: -x[1])
        taken = 0
        for r, _ in ranked:
            tail = str(r.get("text") or "")[-300:]
            if taken >= 2 or tail in seen_text:  # at most 2 chunks per rating ask
                continue
            seen.add(r["chunk_id"])
            seen_text.add(tail)
            out.append(r)
            taken += 1
    return out[:6]


def question_pin_names(question: str = "") -> list[str]:
    """Pins the question names ("the TEMP pin", "EN pin", "TRIM/NR pin")."""
    out: list[str] = []
    for m in match_all(r"\b([A-Z][A-Z0-9]{0,7}(?:\/[A-Z][A-Z0-9]{0,7})?)\s+(?:pins?|output|input|terminal)\b", str(question or ""), "g"):
        if not test(r"^(?:I|A|AN|THE|AND|OR|IC|PCB|DC|AC|USB|LED)$", m.group(1)) and m.group(1) not in out:
            out.append(m.group(1))
    return out[:3]


async def pin_chunks(question: str, document_ids: list[str], results: list[dict]) -> list[dict]:
    """Prose chunks that describe a pin the question names."""
    pins = question_pin_names(question)
    if not pins or not document_ids:
        return []
    doc_ids = document_ids[:3]
    seen = {r.get("chunk_id") for r in results}
    seen_text = {str(r.get("text") or "")[-300:] for r in results}
    words = _question_words(question)
    out = []
    for pin in pins:
        rows = await _safe(sm.find_chunks_with_token_milvus(pin, doc_ids, limit=40), [])
        pin_re = rx(rf"(?<![A-Za-z0-9]){escape(pin)}(?![A-Za-z0-9])", "g")
        sec_re = rx(escape(pin), "i")
        ranked = []
        for r in rows:
            if r.get("chunk_id") in seen or r.get("is_table"):
                continue
            text = str(r.get("text") or "")
            lower = text.lower()
            mentions = len(pin_re.findall(text))
            in_section = 3 if sec_re.search(str(r.get("section") or "")) else 0
            score = mentions + in_section + sum(1 for w in words if w in lower)
            if score >= 3:
                ranked.append((r, score))
        ranked.sort(key=lambda x: -x[1])
        taken = 0
        for r, _ in ranked:
            tail = str(r.get("text") or "")[-300:]
            if taken >= 2 or tail in seen_text:
                continue
            seen.add(r["chunk_id"])
            seen_text.add(tail)
            out.append(r)
            taken += 1
    return out[:4]


FORMULA_SYMBOL_RE = rx(r"\b[A-Z][A-Za-z]{0,3}\([A-Z][A-Za-z0-9-]{1,10}\)", "g")


def formula_symbols(text: str = "") -> list[str]:
    """Symbols on the right-hand side of formulas in table rows ("K(SET) × V(PRECHG)")."""
    out: list[str] = []
    for line in str(text or "").split("\n"):
        for m in match_all(r"=\s*\(?([^|=]{3,80}?(?:×|\*|\/)[^|=]{1,60})", line, "g"):
            for s in FORMULA_SYMBOL_RE.findall(m.group(1)):
                if s not in out:
                    out.append(s)
    return out


def defines_symbol(text: str = "", symbol: str = "") -> bool:
    """True when the text has a table row for the symbol with a number in it."""
    pat = rx(rf"(?:^|\n|\]\s)\s*{escape(symbol)}\s*(?:\(\d+\)\s*)?\|([^\n]*)", "g")
    for m in pat.finditer(str(text or "")):
        if test(r"\|\s*[-–−±]?\d+(?:\.\d+)?\s*(?:\||$)", m.group(1)):
            return True
    return False


async def _formula_constant_chunks(results: list[dict], document_ids: list[str]) -> list[dict]:
    if not document_ids:
        return []
    head = results[:10]
    all_text = "\n".join(str(r.get("text") or "") for r in results)
    missing = [s for s in uniq(s for r in head for s in formula_symbols(r.get("text"))) if not defines_symbol(all_text, s)][:3]
    if not missing:
        return []
    doc_ids = document_ids[:3]
    seen = {r.get("chunk_id") for r in results}
    out = []
    for symbol in missing:
        found = await _safe(sm.find_chunks_with_token_milvus(symbol, doc_ids, limit=30), [])
        hit = next((r for r in found if r and r.get("chunk_id") and r["chunk_id"] not in seen and defines_symbol(r.get("text"), symbol)), None)
        if hit:
            seen.add(hit["chunk_id"])
            out.append(hit)
    return out


EQUATION_REF_RE = rx(
    r"\b(?:following|these|below)\s+equations?\b|\bequations?\s+(?:below|calculates?|gives?|shows?)\b|\b(?:calculated|given|set|determined)\s+(?:by|with|using)\s+(?:the\s+)?(?:following|equation)\b",
    "i")
TABLE_REF_RE = rx(r"\bTable\s+(\d{1,2}(?:-\d{1,2})?)\b", "g")


def _is_int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


async def _referenced_chunks(results: list[dict], document_ids: list[str]) -> list[dict]:
    """The chunk after an equation reference and the chunk whose caption is a referenced table."""
    docs = set(document_ids[:3])
    head = [r for r in results[:10] if r.get("document_id") in docs]
    if not head:
        return []
    seen = {r.get("chunk_id") for r in results}
    have = {f"{r.get('document_id')}#{r.get('chunk_index')}" for r in results}
    all_text = "\n".join(str(r.get("text") or "") for r in results)
    pairs = []
    for r in head:
        if not EQUATION_REF_RE.search(str(r.get("text") or "")) or not _is_int(r.get("chunk_index")):
            continue
        if f"{r.get('document_id')}#{r['chunk_index'] + 1}" not in have:
            pairs.append({"documentId": r.get("document_id"), "chunkIndex": r["chunk_index"] + 1})
    tables: list[str] = []
    for r in head:
        for m in TABLE_REF_RE.finditer(str(r.get("text") or "")):
            if m.group(1) not in tables:
                tables.append(m.group(1))

    def caption_re(n: str):
        return rx(rf"(?:^|\n)\s*Table\s+{n.replace('-', chr(92) + '-', 1)}\.\s+\S")

    want_tables = [n for n in tables if not caption_re(n).search(all_text)][:2]
    out: list[dict] = []

    def add(row):
        if not row or not row.get("chunk_id") or row["chunk_id"] in seen or len(out) >= 3:
            return
        seen.add(row["chunk_id"])
        out.append(row)

    if pairs:
        for row in await _safe(sm.load_chunks_by_index_milvus(pairs[:3]), []):
            add(row)
    for n in want_tables:
        found = await _safe(sm.find_chunks_with_token_milvus(f"Table {n}", list(docs), limit=30), [])
        add(next((row for row in found if caption_re(n).search(str(row.get("text") or ""))), None))
    return out


# document_id → {byChunk, contradicted, continued}; documents are immutable per version.
TABLE_CONDITION_CACHE: dict[str, dict] = {}


async def _with_table_conditions(rows: list[dict], question: str = "", part: str = "") -> dict:
    if os.environ.get("ROCHESTER_TABLE_CONDITIONS") == "0" or not rows:
        return {"rows": rows, "labelled": 0}
    doc_ids = uniq(r.get("document_id") for r in rows if r.get("document_id"))[:4]
    missing = [d for d in doc_ids if d not in TABLE_CONDITION_CACHE]
    if missing:
        doc_rows = await sm.load_document_rows_milvus(missing)
        for did in missing:
            own = [r for r in doc_rows if (r.get("metadata") or {}).get("documentId") == did]
            by_chunk = tc.table_conditions_by_chunk(own)
            contradicted: set[str] = set()
            for r in own:
                cond = by_chunk.get(r.get("chunk_id"))
                if cond and tc.single_supply_rows_contradict(r.get("text")):
                    contradicted.add(f"{cond}@{_js_val((r.get('metadata') or {}).get('page'))}")
            TABLE_CONDITION_CACHE[did] = {"byChunk": by_chunk, "contradicted": contradicted,
                                          "continued": tc.continuation_labels(own), "headers": tc.continuation_headers(own)}
        while len(TABLE_CONDITION_CACHE) > 300:
            TABLE_CONDITION_CACHE.pop(next(iter(TABLE_CONDITION_CACHE)))
    supplies = [] if os.environ.get("ROCHESTER_TABLE_SUPPLY") == "0" else tc.question_supply_voltages(question)
    labelled = 0
    matched = 0
    out = []
    for r in rows:
        cached = TABLE_CONDITION_CACHE.get(r.get("document_id"))
        cond = (cached or {}).get("byChunk", {}).get(r.get("chunk_id"))
        carried = tc.with_continuation_label(r.get("text"), ((cached or {}).get("continued") or {}).get(r.get("chunk_id")))
        if os.environ.get("ROCHESTER_CARRY_HEADER") != "0":
            carried = tc.with_continuation_header(carried, ((cached or {}).get("headers") or {}).get(r.get("chunk_id")))
        conditioned = tc.with_table_condition_text(carried, cond) if cond else carried
        if conditioned != r.get("text"):
            labelled += 1
        supply = ""
        if cond and supplies:
            supply = ("mismatch" if f"{cond}@{_js_val(r.get('page'))}" in cached["contradicted"]
                      else tc.table_supply_match(cond, supplies, r.get("text")))
            if supply == "mismatch":
                conditioned = tc.with_supply_mismatch_note(conditioned, cond, supplies)
            if supply == "match":
                matched += 1
        fixed = tc.annotate_merged_part_rows(
            tc.fix_table_units(tc.unstack_table_rows(tc.collapse_repeated_header_words(conditioned))), part)
        labelled_cols = fixed if os.environ.get("ROCHESTER_TABLE_COLUMNS") == "0" else tc.flag_min_above_typ(tc.label_table_columns(fixed))
        text = tc.mark_default_condition_rows(tc.carry_row_conditions(labelled_cols), cond)
        row = r if text == r.get("text") else {**r, "text": text}
        out.append({**row, "supply_match": supply} if supply else row)
    ordered = ([r for r in out if r.get("supply_match") != "mismatch"] + [r for r in out if r.get("supply_match") == "mismatch"]
               if matched else out)
    return {"rows": ordered, "labelled": labelled}


def _js_val(v) -> str:
    """Template-literal rendering of a page number (undefined / null as in JS)."""
    if v is None:
        return "undefined"
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v)


async def label_table_conditions(rows: list[dict], question: str = "", part: str = "") -> dict:
    try:
        return await _with_table_conditions(rows, question, part)
    except Exception as err:  # noqa: BLE001
        log.warning("[Rochester RAG] table conditions failed: %s", err)
        return {"rows": rows, "labelled": 0}


def _env_off(name: str) -> bool:
    return os.environ.get(name) == "0"


async def search_datasheet_rag_milvus(query: str, top_k: int = 5, options: dict | None = None) -> dict:
    """Port of searchDatasheetRagMilvus(query, topK, options)."""
    options = options or {}
    q = str(query or "").strip()
    if not q:
        raise ValueError("query is required")
    requested_part = str(options.get("requestedPart") or "").strip() or (extract_part_candidates(q, max=1) or [""])[0]
    t0 = time.monotonic()
    k = min(max(1, top_k), 20)
    plain_search = asyncio.create_task(sm.search_datasheet_chunks(query=q, mpn=requested_part or "", top_k=k))
    if requested_part and not _env_off("ROCHESTER_VERIFIED_DOCS"):
        try:
            verified = await verified_part_document_ids(requested_part)
        except Exception as err:  # noqa: BLE001
            log.warning("[Rochester RAG] verified documents failed: %s", err)
            verified = {"ids": [], "how": ""}
    else:
        verified = {"ids": [], "how": ""}
    results: list[dict] = []
    mpn_key = normalize_part_key(requested_part) if requested_part else None
    mpn_filtered = False
    scoped_by = ""
    if verified["ids"]:
        out = await sm.search_datasheet_chunks(query=q, document_ids=verified["ids"], mpn=None, top_k=k)
        if out["mpnFiltered"]:
            results = out["results"]
            scoped_by = "family_documents" if verified["how"] == "family" else "verified_documents"
    if not scoped_by:
        plain = await plain_search
        results, mpn_key, mpn_filtered = plain["results"], plain["mpnKey"], plain["mpnFiltered"]
    else:
        plain_search.cancel()
    if scoped_by:
        results = [{**r, "verified_for": requested_part, "document_parts": _with_part(r, requested_part)} for r in results]
    elif requested_part and not mpn_filtered:
        scoped = await _safe(_catalogue_scoped_chunks(q, requested_part, top_k), None)
        if scoped:
            scoped_by = scoped["scopedBy"]
            results = [{**r, "document_parts": _with_part(r, requested_part)} for r in scoped["results"]]

    head_added = id_added = 0
    if requested_part and (mpn_filtered or scoped_by) and results:
        head, ids = await asyncio.gather(_safe(_feature_head_chunks(q, requested_part, results), []),
                                         _safe(_identifier_chunks(q, requested_part, results), []))
        head_added, id_added = len(head), len(ids)
        seen = {r["chunk_id"] for r in ids}
        head_new = [({**r, "verified_for": requested_part} if scoped_by else r) for r in head if r.get("chunk_id") not in seen]
        results = results[:2] + ids + results[2:] + head_new

    question = str(options.get("userQuestion") or _last_user_text(options.get("messages")) or "")
    added = {"aspect": 0, "rating": 0, "pin": 0, "referenced": 0, "constant": 0}

    async def splice(name: str, env: str, coro_fn) -> None:
        nonlocal results
        if not (scoped_by and verified["ids"] and results and not _env_off(env)):
            return
        try:
            extra = await coro_fn()
        except Exception as err:  # noqa: BLE001
            log.warning("[Rochester RAG] %s failed: %s", name, err)
            extra = []
        if extra:
            added[name] = len(extra)
            documented = [{**r, "verified_for": requested_part, "document_parts": _with_part(r, requested_part)} for r in extra]
            results = results[:4] + documented + results[4:]

    await splice("aspect", "ROCHESTER_ASPECT_SEARCH", lambda: _aspect_chunks(question, requested_part, verified["ids"], results))
    await splice("rating", "ROCHESTER_RATING_SEARCH", lambda: _rating_chunks(question, verified["ids"], results))
    await splice("pin", "ROCHESTER_PIN_SEARCH", lambda: pin_chunks(question, verified["ids"], results))
    await splice("referenced", "ROCHESTER_REFERENCED_CHUNKS", lambda: _referenced_chunks(results, verified["ids"]))
    await splice("constant", "ROCHESTER_FORMULA_CONSTANTS", lambda: _formula_constant_chunks(results, verified["ids"]))

    conditioned = await label_table_conditions(results, _supply_question(options, q), requested_part)
    results = conditioned["rows"]
    log.info("[Rochester RAG] milvus retrieve %s", json.dumps({
        "query": q[:160], "topK": top_k, "mpn": mpn_key, "mpnFiltered": mpn_filtered, "scopedBy": scoped_by,
        "hits": len(results), "headAdded": head_added, "idAdded": id_added, "aspectAdded": added["aspect"],
        "ratingAdded": added["rating"], "pinAdded": added["pin"], "referencedAdded": added["referenced"],
        "constantAdded": added["constant"], "tableConditions": conditioned["labelled"],
        "ms": int((time.monotonic() - t0) * 1000)}))
    return {
        "query": q,
        "topK": len(results),
        "route": "milvus_rag",
        "intent": "datasheet",
        "productionIntent": None,
        "requestedPart": requested_part or None,
        "comparisonParts": None,
        "extractedRequirements": None,
        "numericClock": None,
        "ragProfiles": ["milvus"],
        "retrievalBackend": "milvus",
        "results": [milvus_row_to_hit(r) for r in results],
    }


async def search_selected_rochester_pdfs(query: str, documents: list[dict], top_k) -> dict:
    k = min(12, max(1, int(num_or(top_k, 5))))
    packs = await asyncio.gather(*(sm.search_datasheet_chunks(query=query, pdf=pdf, top_k=k) for pdf in documents))
    longest = max([0] + [len(p["results"]) for p in packs])
    # Interleave evidence so each selected document appears early in the prompt.
    results = [milvus_row_to_hit(p["results"][i]) for i in range(longest) for p in packs if i < len(p["results"])]
    return {"results": results, "missing": [pdf["filename"] for pdf, p in zip(documents, packs) if not p["results"]]}


async def search_rochester_spec_tables(query: str, part: str, top_k) -> list[dict]:
    out = await sm.search_datasheet_chunks(query=query, mpn=part, spec_table_only=True,
                                           top_k=min(16, max(8, int(num_or(top_k, 8)))))
    return [milvus_row_to_hit(r) for r in (await label_table_conditions(out["results"], query, part))["rows"]]


async def milvus_retrieve_formatted(query: str, options: dict | None = None) -> dict:
    """Drop-in for the v1 multiManufacturerRetrieveFormatted(query, options)."""
    options = options or {}
    out = await sm.search_datasheet_chunks(query=str(query or ""), mpn=options.get("requestedPart") or "",
                                           top_k=min(max(1, int(num_or(options.get("topK"), 8))), 20), rerank=False)
    return {"query": query, "results": [milvus_row_to_hit(r) for r in out["results"]], "route": "milvus_rag"}


def milvus_document_store_hooks() -> dict:
    """Whole-datasheet pass hooks backed by Milvus."""

    async def load_rows(ids: list[str]) -> list[dict]:
        rows = await sm.load_document_rows_milvus(ids)
        shaped = [{**r, "document_id": (r.get("metadata") or {}).get("documentId"), "page": (r.get("metadata") or {}).get("page")}
                  for r in rows]
        labelled = (await label_table_conditions(shaped, "", ""))["rows"]
        return [{k: v for k, v in r.items() if k not in ("document_id", "page", "supply_match")} for r in labelled]

    return {"loadRows": load_rows, "findDocumentsMentioning": lambda token: sm.find_document_ids_by_mpn_milvus(token)}
