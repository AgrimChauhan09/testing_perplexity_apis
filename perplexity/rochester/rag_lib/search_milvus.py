"""Hybrid retrieval over the v2 Milvus collection (port of pipeline/src/rag/milvus/searchMilvus.js).

Dense (bge-small q8) + BM25 sparse, fused with RRF, exact MPN filtering on the typed `mpns`
array, non-evidence content (TOC / legal / revision history / boilerplate) excluded by default.

    python -m rochester.rag_lib.search_milvus "What Flash, data EEPROM and RAM does the STM32L151VC have?"
"""
from __future__ import annotations

import asyncio
import logging
import os
import sys
from typing import Any, Awaitable, Callable
from urllib.parse import parse_qs, unquote, urlparse, quote

from ..embeddings.onnx_embedder import OnnxEmbedder, milvus_embedder
from ..milvus.schema import expr_string
from ..milvus.zilliz_client import MilvusConfig, ZillizClient, load_milvus_config
from ..util.js import i32, is_safe_integer, num, num_or, uniq
from ..util.jsre import escape_slash, find_all, replace, rx, test
from .part_numbers import extract_part_candidates, normalize_part_key

log = logging.getLogger("rochester.milvus")

NON_EVIDENCE_CONTENT_TYPES = ["toc", "legal", "revision_history", "boilerplate"]

OUTPUT_FIELDS = [
    "chunk_id", "document_id", "source_file_ids", "manufacturer", "product_name", "product_generic",
    "section_path", "content_type", "page", "page_end", "chunk_index", "is_table", "datasheet_url",
    "product_url", "chunk_mpns", "document_parts", "manufacturer_key", "pipeline_version", "content_hash",
    "section", "text",
]

# One client per Milvus target; the embedder is shared (same model + dtype for every target).
_shared: dict[str, tuple[MilvusConfig, ZillizClient]] = {}


def _deps(target: str | None) -> tuple[MilvusConfig, ZillizClient, OnnxEmbedder]:
    t = str(target or "").lower()
    key = t if t in ("ae", "miller", "sei", "littelfuse") else "rochester"
    if key not in _shared:
        cfg = load_milvus_config(target=key)
        _shared[key] = (cfg, ZillizClient(cfg))
    cfg, client = _shared[key]
    return cfg, client, milvus_embedder()


async def close_clients() -> None:
    for _, client in _shared.values():
        await client.aclose()
    _shared.clear()


def _target_collections(collection: str | None, cfg: MilvusConfig) -> list[str]:
    if collection:
        return [collection]
    return cfg.collections if cfg.collections else [cfg.collection]


QUERY_CAP = 16384
HEX = list("0123456789abcdef")


async def _query_all(client: ZillizClient, collections: list[str], filter_expr: str, fields: list[str],
                     limit: int) -> list[dict]:
    """Query every collection in parallel; a failing collection is skipped; one copy per chunk_id."""

    async def one(c: str) -> list[dict]:
        try:
            rows = await client.query(c, filter_expr, fields, limit)
            return [{**r, "collection": c} for r in rows]
        except Exception as err:  # noqa: BLE001
            log.warning("[milvus] query on %s failed: %s", c, err)
            return []

    parts = await asyncio.gather(*(one(c) for c in collections))
    seen: set[str] = set()
    out: list[dict] = []
    for r in (x for p in parts for x in p):
        cid = r.get("chunk_id")
        if cid:
            if cid in seen:
                continue
            seen.add(cid)
        out.append(r)
    return out


async def _query_all_sharded(client, collections, filter_expr, fields, prefix: str = "", depth: int = 0) -> list[dict]:
    """Every row matching the filter past the 16384-row cap: split on document_id hex prefixes."""
    scoped = f"({filter_expr}) and document_id like {expr_string(prefix + '%')}" if prefix else filter_expr
    rows = await _query_all(client, collections, scoped, fields, QUERY_CAP)
    per: dict[str, int] = {}
    for r in rows:
        per[r.get("collection")] = per.get(r.get("collection"), 0) + 1
    full = any(n >= QUERY_CAP for n in per.values())
    if not full or depth >= 3:
        return rows
    parts: list[dict] = []
    for h in HEX:
        parts.extend(await _query_all_sharded(client, collections, filter_expr, fields, prefix + h, depth + 1))
    return parts


async def _text_like_rows(client, collections, p: str, fields, limit: int) -> list[dict]:
    """Rows whose text contains p (infix LIKE); the part's own opening / ordering / table rows first."""
    like = f"text like {expr_string('%' + p + '%')}"
    own, any_ = await asyncio.gather(
        _query_all(client, collections, f'{like} and (chunk_index < 3 or content_type == "ordering" or is_table == true)', fields, limit),
        _query_all(client, collections, like, fields, limit),
    )
    seen: set[str] = set()
    out = []
    for r in own + any_:
        k = r.get("chunk_id") or f"{r.get('document_id')}|{r.get('page')}|{str(r.get('text') or '')[:80]}"
        if k in seen:
            continue
        seen.add(k)
        out.append(r)
    return out


def _squash(s: Any) -> str:
    return replace(str(s or "").lower(), r"[^a-z0-9]+", "", "g")


async def _documents_mentioning(client: ZillizClient, collection: str, token: str, max_docs: int = 2) -> list[str]:
    t = str(token or "").strip()
    if len(t) < 4 or test(r'["\\]', t):
        return []
    # TEXT_MATCH is OR over analyzer tokens: require every >=3-char sub-token, then verify the whole token.
    subs = [s for s in rx(r"[^A-Za-z0-9]+").split(t) if len(s) >= 3]
    if not subs:
        return []
    want = _squash(t)
    try:
        expr = " and ".join(f"TEXT_MATCH(text, {expr_string(s)})" for s in subs)
        id_rows = await client.query(collection, expr, ["document_id"], 2000)
        counts: dict[str, int] = {}
        for r in id_rows:
            counts[r.get("document_id")] = counts.get(r.get("document_id"), 0) + 1
        top = [k for k, _ in sorted(counts.items(), key=lambda kv: -kv[1])[:5]]
        if not top:
            return []
        scope = f"document_id in [{', '.join(expr_string(x) for x in top)}]"
        text_rows = await client.query(collection, f"{expr} and {scope}", ["document_id", "text"], 200)
        verified: dict[str, int] = {}
        for r in text_rows:
            if want in _squash(r.get("text")):
                verified[r.get("document_id")] = verified.get(r.get("document_id"), 0) + 1
        return [k for k, _ in sorted(verified.items(), key=lambda kv: -kv[1])[:max_docs]]
    except Exception:  # noqa: BLE001
        return []


def _collapse_identical_text(rows: list[dict]) -> list[dict]:
    """Sibling-part datasheets share chunks word for word: keep the best-ranked copy."""
    seen: set = set()
    out = []
    for r in rows:
        key = r.get("content_hash") or r.get("text")
        if key in seen:
            continue
        seen.add(key)
        out.append(r)
    return out


def _rerank_enabled() -> bool:
    return not test(r"^(0|false|off|no)$", str(os.environ.get("MILVUS_RERANK", "1")).strip(), "i")


STOP = set(
    "the a an and or of for to in on at by with from is are was be this that what which how does do can its it their there about into as per vs than please tell me show give find list".split(" ")
)


def _query_terms(query: str = "") -> list[str]:
    toks = find_all(r"[a-z0-9][a-z0-9.\-/]*[a-z0-9]|[a-z0-9]", str(query).lower(), "g")
    return [t for t in uniq(toks) if len(t) >= 2 and t not in STOP]


def _env_num(name: str, default: float) -> float:
    raw = os.environ.get(name)
    return default if raw is None else num(raw)


def lightweight_rerank(query: str, rows: list[dict], top_k: int = 8) -> list[dict]:
    """Model-free re-rank (~1 ms): pool-normalised RRF score blended with query-term coverage,
    table-row and datasheet priors, then per-document diversity."""
    terms = _query_terms(query)
    max_d = max([num_or(r.get("distance"), 0) for r in rows] + [1e-9])
    w = min(1.0, max(0.0, _env_num("RAG_LIGHT_RERANK_FUSED_WEIGHT", 0.35)))
    table_bonus = _env_num("RAG_LIGHT_RERANK_TABLE_BONUS", 0.1)
    ds_bonus = _env_num("RAG_LIGHT_RERANK_DATASHEET_BONUS", 0.08)
    scored = []
    for i, r in enumerate(rows):
        body = str(r.get("text") or "").lower()
        hits = sum(1 for t in terms if t in body)
        coverage = hits / len(terms) if terms else 0
        fused = num_or(r.get("distance"), 0) / max_d
        rows_with_term = any(
            " | " in line and test(r"\d", line) and any(len(t) >= 4 and t in line for t in terms)
            for line in body.split("\n")
        )
        header = body[:160]
        is_ds = test(r"^\[[^\]|]*\bdata ?sheet\b", header) or not test(
            r"^\[[^\]|]*\b(technical reference|application note|manual|guide|brochure|catalog|white paper|instructions)\b", header)
        score = w * fused + (1 - w) * coverage + (table_bonus if rows_with_term else 0) + (ds_bonus if is_ds else 0)
        scored.append((r, i, score))
    scored.sort(key=lambda x: (-x[2], x[1]))
    first, rest = [], []
    per_doc: dict[str, int] = {}
    quota = max(1, int(_env_num("RAG_LIGHT_RERANK_PER_DOC", 2)))
    for s in scored:
        doc = s[0].get("document_id") or s[0].get("chunk_id")
        n = per_doc.get(doc, 0)
        if n < quota:
            per_doc[doc] = n + 1
            first.append(s)
        else:
            rest.append(s)
    return [
        {**r, "rerankScore": score, "rerankRank": k + 1, "rerankerMode": "lightweight_fused"}
        for k, (r, _, score) in enumerate((first + rest)[:top_k])
    ]


def _bge_requested() -> bool:
    def v(k):
        return str(os.environ.get(k, "")).strip().lower()

    if v("RAG_RERANKER_USE_BGE") in ("0", "false", "no") or v("RAG_RERANKER_USE_HF") in ("0", "false", "no"):
        return False
    return v("RAG_RERANKER_USE_BGE") in ("1", "true", "yes") or v("RAG_RERANKER_USE_HF") in ("1", "true", "yes")


async def _rerank_pool(query: str, rows: list[dict], top_k: int = 8) -> list[dict]:
    if not _rerank_enabled() or len(rows) <= 1:
        return rows[:top_k]
    if _bge_requested():
        # The BGE cross-encoder (default OFF: ~6-7 s / 1-2 GB per query) is not ported;
        # the lightweight re-rank is what production runs.
        log.warning("[milvus] RAG_RERANKER_USE_BGE is set but the BGE cross-encoder is not ported; using lightweight re-rank")
    return lightweight_rerank(query, rows, top_k)


def _build_filter(mpn_key: str | None, manufacturer_key: Any, include_non_evidence: bool) -> str:
    parts = []
    if not include_non_evidence:
        parts.append(f"content_type not in [{', '.join(expr_string(x) for x in NON_EVIDENCE_CONTENT_TYPES)}]")
    if isinstance(manufacturer_key, list) and manufacturer_key:
        parts.append(f"manufacturer_key in [{', '.join(expr_string(x) for x in manufacturer_key)}]")
    elif manufacturer_key and not isinstance(manufacturer_key, list):
        parts.append(f"manufacturer_key == {expr_string(manufacturer_key)}")
    if mpn_key:
        parts.append(f"array_contains(mpns, {expr_string(mpn_key)})")
    return " and ".join(parts)


def _pick_query_part(query: str) -> str:
    """Prefer a real part number over a short parameter symbol ("ID25 of IXFH230N10T")."""
    cands = extract_part_candidates(query, max=4)
    if len(cands) < 2:
        return cands[0] if cands else ""

    def part_like(c: str) -> bool:
        return len(replace(c, r"[^A-Za-z0-9]", "", "g")) >= 6 and test(r"[A-Za-z]", c) and test(r"\d", c)

    return next((c for c in cands if part_like(c)), cands[0])


def _encode_uri_component(s: str) -> str:
    return quote(s, safe="-_.!~*'()")


def _selected_pdf_filter(pdf: dict) -> str:
    name = pdf["filename"]
    names = uniq([name, name.lower(), name.upper(), replace(name.upper(), r"\.PDF$", ".pdf")])
    paths = [pdf["url"]] if pdf.get("url") else [f"%/{_encode_uri_component(v)}" for v in names]
    matches = []
    for p in paths:
        matches.append(f"datasheet_url == {expr_string(p)}" if pdf.get("url") else f"datasheet_url like {expr_string(p)}")
        for suffix in ("?", "#"):
            matches.append(f"datasheet_url like {expr_string(p + suffix + '%')}")
    page = num(pdf.get("page"))
    page_filter = f"page <= {int(page)} and (page_end >= {int(page)} or page == {int(page)})" if is_safe_integer(page) and page > 0 else ""
    return " and ".join(x for x in [f"({' or '.join(matches)})", page_filter] if x)


def _matches_selected_pdf(row: dict, pdf: dict) -> bool:
    try:
        page = num(pdf.get("page"))
        if is_safe_integer(page) and page > 0 and (
            num(row.get("page")) > page or max(num_or(row.get("page"), 0), num_or(row.get("page_end"), 0)) < page
        ):
            return False
        u = urlparse(row.get("datasheet_url") or "")
        if not u.scheme or not u.netloc:
            return False
        if pdf.get("url"):
            return f"{u.scheme}://{u.netloc}{u.path or '/'}" == pdf["url"]
        return unquote(u.path.split("/")[-1]).lower() == pdf["filename"].lower()
    except Exception:  # noqa: BLE001
        return False


_SPEC_COL_RE = rx(r"\b(?:min(?:imum)?|typ(?:ical)?|max(?:imum)?)\.?\s*(?:\||$)", "im")


async def search_datasheet_chunks(
    *,
    query: str,
    mpn: Any = "",
    top_k: int = 8,
    target: str | None = None,
    collection: str | None = None,
    manufacturer_key: Any = None,
    include_non_evidence: bool = False,
    rerank: bool = True,
    pdf: dict | None = None,
    spec_table_only: bool = False,
    document_ids: list | None = None,
) -> dict:
    """Port of searchDatasheetChunks(args). `mpn=None` means "no part in this query" (JS null);
    `mpn=""` lets the query text pick one. Returns {results, mpnKey, mpnFiltered}."""
    cfg, client, embedder = _deps(target)
    collections = _target_collections(collection, cfg)
    top_k = top_k or 8
    do_rerank = _rerank_enabled() and rerank is not False
    pool_size = max(16, top_k * 2) if do_rerank else top_k
    requested = "" if (pdf or mpn is None) else (mpn or _pick_query_part(query or ""))
    mpn_key = normalize_part_key(requested) if requested else None
    dense = await embedder.embed_query(query)

    async def run_one(coll: str, flt: str) -> list[dict]:
        table = f"{flt} and is_table == true" if flt else "is_table == true"
        body = {
            "collectionName": coll,
            "search": [
                {"data": [dense], "annsField": "dense", "limit": top_k * 3, **({"filter": flt} if flt else {})},
                {"data": [query], "annsField": "sparse", "limit": top_k * 3, **({"filter": flt} if flt else {})},
                # Table-only keyword + dense lists: a matching spec table gets extra RRF votes.
                {"data": [query], "annsField": "sparse", "limit": top_k * 2, "filter": table},
                {"data": [dense], "annsField": "dense", "limit": top_k * 2, "filter": table},
            ],
            "rerank": {"strategy": "rrf", "params": {"k": 60}},
            "limit": min(max(pool_size, top_k), 60),
            "outputFields": OUTPUT_FIELDS,
        }
        try:
            rows = await client.hybrid_search(body)
            return [{**r, "collection": coll} for r in rows]
        except Exception as err:  # noqa: BLE001
            log.warning("[milvus] search on %s failed: %s", coll, err)
            return []

    async def run(filter_for: Callable[[str], Awaitable[str | None]]) -> list[dict]:
        async def per(c: str) -> list[dict]:
            flt = await filter_for(c)
            if flt is None:
                return []
            scoped = " and ".join(x for x in [flt, "is_table == true"] if x) if spec_table_only else flt
            return await run_one(c, scoped)

        lists = await asyncio.gather(*(per(c) for c in collections))
        rows = [r for lst in lists for r in lst]
        if spec_table_only:
            rows = [r for r in rows if r.get("is_table") and test(r"^https?:\/\/", r.get("datasheet_url") or "", "i")
                    and _SPEC_COL_RE.search(r.get("text") or "")]
        merged = sorted(rows, key=lambda r: -num_or(r.get("distance"), 0))
        return _collapse_identical_text(merged)

    mpn_filtered = False
    results: list[dict] = []
    scoped_ids = uniq(str(x) for x in (document_ids or []) if x)[:50] if isinstance(document_ids, list) else []
    base_no_mpn = _build_filter(None, manufacturer_key, include_non_evidence)

    if pdf:
        scope = _selected_pdf_filter(pdf)

        async def f_pdf(_c):
            return " and ".join(x for x in [base_no_mpn, scope] if x)

        results = [r for r in await run(f_pdf) if _matches_selected_pdf(r, pdf)]
    elif scoped_ids:
        scope = f"document_id in [{', '.join(expr_string(x) for x in scoped_ids)}]"

        async def f_ids(_c):
            return f"{base_no_mpn} and {scope}" if base_no_mpn else scope

        results = await run(f_ids)
        mpn_filtered = len(results) > 0

    if mpn_key and not results:
        async def f_mpn(_c):
            return _build_filter(mpn_key, manufacturer_key, include_non_evidence)

        results = await run(f_mpn)
        mpn_filtered = len(results) > 0
        if not results:
            # Family / short names printed in the text but not catalogue MPNs: scope to
            # documents whose text holds the token, most mentions first.
            async def f_mention(c):
                doc_ids = await _documents_mentioning(client, c, requested)
                if not doc_ids:
                    return None
                scope = f"document_id in [{', '.join(expr_string(x) for x in doc_ids)}]"
                return f"{base_no_mpn} and {scope}" if base_no_mpn else scope

            results = await run(f_mention)
            mpn_filtered = len(results) > 0

    if not pdf and not spec_table_only and len(results) < min(3, top_k):
        # Unknown / mistyped MPN or no MPN: fall back to unfiltered hybrid search.
        async def f_open(_c):
            return base_no_mpn

        extra = await run(f_open)
        seen = {r.get("chunk_id") for r in results}
        results = (results + [r for r in extra if r.get("chunk_id") not in seen])[:pool_size]

    results = results[: max(pool_size, top_k)]
    results = await _rerank_pool(query, results, top_k) if do_rerank else results[:top_k]
    results = _demote_figure_caption_chunks(results)
    return {"results": results, "mpnKey": mpn_key, "mpnFiltered": mpn_filtered}


def is_figure_caption_chunk(text: str = "") -> bool:
    """Chunks that are mostly figure captions hold no values (the numbers are in the plot)."""
    lines = [l.strip() for l in str(text or "").split("\n")]
    lines = [l for l in lines if l and not test(r"^\[.*\]$", l)]
    if len(lines) < 2:
        return False
    captions = sum(1 for l in lines if test(r"^(figure|fig\.)\s*\d+", l, "i"))
    has_data = any(" | " in l and test(r"\d", l) for l in lines)
    return not has_data and captions / len(lines) >= 0.3 and captions >= 2


def _demote_figure_caption_chunks(rows: list[dict]) -> list[dict]:
    if test(r"^(0|false|off|no)$", str(os.environ.get("RAG_DEMOTE_FIGURE_CAPTIONS", "1")).strip(), "i"):
        return rows
    data, caps = [], []
    for r in rows:
        (caps if is_figure_caption_chunk((r or {}).get("text")) else data).append(r)
    return data + caps if caps and data else rows


def datasheet_url_stem(url: str = "") -> str:
    """".../assetdocs/varistors-tmov-datasheet?assetguid=…" → "varistors-tmov-datasheet"."""
    raw = replace(str(url or ""), r"&amp;", "&", "g")
    u = urlparse(raw)
    if u.scheme and u.netloc:
        fname = (parse_qs(u.query).get("filename") or [None])[0]
        segs = [s for s in u.path.split("/") if s]
        base = fname or unquote(segs[-1] if segs else "")
        return replace(base, r"\.pdf$", "", "i").lower()
    segs = [s for s in rx(r"[/?#]").split(raw) if s]
    return replace(segs[-1], r"\.pdf$", "", "i").lower() if segs else ""


async def find_opening_page_chunks_milvus(phrases: list, *, collection=None, target=None, max_page: int = 2) -> list[dict]:
    lst = [str(p or "").strip() for p in phrases]
    lst = [p for p in lst if len(p) >= 3 and not test(r'["\\%_]', p)]
    if not lst:
        return []
    cfg, client, _ = _deps(target)
    flt = " and ".join([f"page <= {max(1, i32(max_page))}"] + [f"text like {expr_string('%' + p + '%')}" for p in lst])
    return await _query_all_sharded(client, _target_collections(collection, cfg), flt,
                                    ["chunk_id", "document_id", "page", "datasheet_url", "product_name", "manufacturer", "text"])


async def list_documents_milvus(*, collection=None, target=None) -> list[dict]:
    """One row per indexed document (its first chunk)."""
    cfg, client, _ = _deps(target)
    rows = await _query_all_sharded(client, _target_collections(collection, cfg), "chunk_index == 0",
                                    ["document_id", "datasheet_url", "product_url", "product_name", "product_generic",
                                     "manufacturer", "document_parts"])
    by_doc: dict[str, dict] = {}
    for r in rows:
        did = r.get("document_id")
        if not did or did in by_doc:
            continue
        dp = r.get("document_parts")
        by_doc[did] = {
            "documentId": did,
            "datasheetUrl": r.get("datasheet_url") or "",
            "productUrl": r.get("product_url") or "",
            "productName": r.get("product_name") or "",
            "productGeneric": r.get("product_generic") or "",
            "documentParts": dp if isinstance(dp, list) else [x for x in rx(r"[,;\s]+").split(str(dp or "")) if x],
            "title": str(r.get("product_name") or r.get("product_generic") or "").strip(),
            "stem": datasheet_url_stem(r.get("datasheet_url")),
        }
    return list(by_doc.values())


def _in_list(ids) -> str:
    return ", ".join(expr_string(x) for x in ids)


async def load_document_rows_milvus(document_ids: list, *, collection=None, target=None, where: str = "") -> list[dict]:
    """Every chunk of the documents, or only those matching an extra filter expression (where)."""
    ids = uniq(x for x in document_ids if x)
    if not ids:
        return []
    cfg, client, _ = _deps(target)
    rows = await _query_all(client, _target_collections(collection, cfg), f"document_id in [{_in_list(ids)}]" + (f" and ({where})" if where else ""),
                            OUTPUT_FIELDS, 16384)
    return [milvus_row_to_chunk_row(r) for r in rows]


async def load_document_identity_text_milvus(document_ids: list, *, collection=None, chunks: int = 2, target=None) -> dict[str, str]:
    """document_id → opening text (page 1 + first chunks): where a datasheet says WHAT the device is."""
    ids = uniq(x for x in document_ids if x)[:100]
    out: dict[str, str] = {}
    if not ids:
        return out
    cfg, client, _ = _deps(target)
    rows = await _query_all(
        client, _target_collections(collection, cfg),
        f"document_id in [{_in_list(ids)}] and (page <= 1 or chunk_index < {max(1, i32(chunks))})",
        ["chunk_id", "document_id", "chunk_index", "text"], 16384)
    rows.sort(key=lambda r: i32(r.get("chunk_index")))
    for r in rows:
        did = r.get("document_id")
        out[did] = f"{out.get(did, '')}\n{r.get('text') or ''}".strip()
    return out


async def load_document_head_rows_milvus(document_ids: list, *, collection=None, chunks: int = 4, target=None) -> list[dict]:
    ids = uniq(x for x in document_ids if x)[:20]
    if not ids:
        return []
    cfg, client, _ = _deps(target)
    rows = await _query_all(client, _target_collections(collection, cfg),
                            f"document_id in [{_in_list(ids)}] and chunk_index < {max(1, i32(chunks))}", OUTPUT_FIELDS, 1000)
    order = {d: i for i, d in enumerate(ids)}
    return sorted(rows, key=lambda r: (order.get(r.get("document_id"), 0), i32(r.get("chunk_index"))))


async def find_document_ids_by_mpn_milvus(token: str = "", *, collection=None, max_docs: int = 2, target=None) -> list[str]:
    """Documents that list a part (normalised key) in their MPN set, most chunks first."""
    key = normalize_part_key(token)
    if len(key) < 3:
        return []
    cfg, client, _ = _deps(target)
    colls = _target_collections(collection, cfg)
    owners = await _query_all(client, colls, f"array_contains(mpns, {expr_string(key)}) and chunk_index == 0",
                              ["document_id"], QUERY_CAP)
    owner_ids = uniq(r.get("document_id") for r in owners if r.get("document_id"))
    scoped = bool(owner_ids) and len(owner_ids) <= 200
    either = f"array_contains(mpns, {expr_string(key)}) or array_contains(chunk_mpns, {expr_string(key)})"
    rows = await _query_all(client, colls,
                            f"document_id in [{_in_list(owner_ids)}] and ({either})" if scoped else either,
                            ["chunk_id", "document_id"], 8000 if scoped else 2000)
    counts: dict[str, int] = {}
    for r in rows:
        counts[r.get("document_id")] = counts.get(r.get("document_id"), 0) + 1
    return [k for k, _ in sorted(counts.items(), key=lambda kv: -kv[1])[:max_docs]]


async def find_documents_by_mpn_keys_milvus(keys: list, *, collection=None, target=None, max_docs: int = 20) -> list[dict]:
    """Documents whose MPN set holds ANY of the keys (family siblings), one row per document."""
    lst = uniq(k for k in (normalize_part_key(x) for x in keys) if len(k) >= 3)[:200]
    if not lst:
        return []
    cfg, client, _ = _deps(target)
    rows = await _query_all(client, _target_collections(collection, cfg),
                            f"array_contains_any(mpns, [{_in_list(lst)}]) and chunk_index < 2",
                            ["chunk_id", "document_id", "product_name", "product_generic", "mpns"], 4000)
    by_doc: dict[str, dict] = {}
    for r in rows:
        did = r.get("document_id")
        if did in by_doc:
            continue
        by_doc[did] = {
            "documentId": did,
            "productName": r.get("product_name") or "",
            "productGeneric": r.get("product_generic") or "",
            "mpns": r.get("mpns") if isinstance(r.get("mpns"), list) else [],
        }
    return list(by_doc.values())[:max_docs]


_PART_OK = rx(r"^[A-Za-z0-9][A-Za-z0-9\-/#.+]*$")


async def find_part_text_hits_milvus(part: str = "", *, collection=None, target=None, limit: int | None = None) -> list[dict]:
    """Documents whose chunk TEXT contains the exact part number (token-boundary check)."""
    p = str(part or "").strip()
    if len(p) < 3 or not _PART_OK.search(p):
        return []
    limit = limit or (400 if len(p) <= 5 else 80)
    cfg, client, _ = _deps(target)
    rows = await _text_like_rows(client, _target_collections(collection, cfg), p,
                                 ["chunk_id", "document_id", "page", "text", "datasheet_url", "product_name"], limit)
    rgx = rx(rf"(?<![A-Za-z0-9]){escape_slash(p)}(?![A-Za-z0-9])", "i")
    by_doc: dict[str, dict] = {}
    for r in rows:
        if not rgx.search(str(r.get("text") or "")):
            continue
        did = r.get("document_id")
        d = by_doc.get(did) or {"documentId": did, "datasheetUrl": r.get("datasheet_url") or "",
                                "productName": r.get("product_name") or "", "pages": set(), "hits": 0}
        d["hits"] += 1
        if num(r.get("page")) > 0:
            d["pages"].add(int(num(r.get("page"))))
        by_doc[did] = d
    out = sorted(by_doc.values(), key=lambda d: -d["hits"])
    return [{**d, "pages": sorted(d["pages"])} for d in out]


async def find_chunks_containing_all_milvus(values: list, *, collection=None, target=None, limit: int = 300,
                                            document_ids: list | None = None) -> list[dict]:
    """Chunks whose text contains every value ("275", "350"): parametric selection."""
    vals = uniq(v for v in (str(x).strip() for x in values) if test(r"^[0-9][0-9.]*$", v))
    if len(vals) < 2:
        return []
    cfg, client, _ = _deps(target)
    ids = uniq(str(x) for x in (document_ids or []) if x)[:400]
    scope = f"document_id in [{_in_list(ids)}] and " if ids else ""
    flt = scope + " and ".join(f"text like {expr_string('%' + v + '%')}" for v in vals)
    return await _query_all(client, _target_collections(collection, cfg), flt, OUTPUT_FIELDS, limit)


async def load_chunks_by_index_milvus(pairs: list, *, collection=None, target=None) -> list[dict]:
    """Chunks by (documentId, chunkIndex)."""
    lst = [p for p in pairs if p and p.get("documentId") and isinstance(p.get("chunkIndex"), int)
           and not isinstance(p.get("chunkIndex"), bool) and p["chunkIndex"] >= 0][:20]
    if not lst:
        return []
    cfg, client, _ = _deps(target)
    flt = " or ".join(f"(document_id == {expr_string(p['documentId'])} and chunk_index == {p['chunkIndex']})" for p in lst)
    return await _query_all(client, _target_collections(collection, cfg), flt, OUTPUT_FIELDS, len(lst) * 2)


async def find_chunks_with_token_milvus(token: str = "", document_ids: list | None = None, *, collection=None,
                                       target=None, limit: int = 60) -> list[dict]:
    """Chunks of the documents whose text holds an exact identifier ("P19", "WDE") as a whole token."""
    t = str(token or "").strip()
    ids = uniq(str(x) for x in (document_ids or []) if x)[:20]
    if len(t) < 2 or not ids or test(r'["\\%_]', t):
        return []
    cfg, client, _ = _deps(target)
    flt = f"document_id in [{_in_list(ids)}] and text like {expr_string('%' + t + '%')}"
    rows = await _query_all(client, _target_collections(collection, cfg), flt, OUTPUT_FIELDS, limit)
    rgx = rx(rf"(?<![A-Za-z0-9]){escape_slash(t)}(?![A-Za-z0-9])")
    return [r for r in rows if rgx.search(str(r.get("text") or ""))]


async def rank_documents_by_query_milvus(query: str = "", document_ids: list | None = None, *, collection=None,
                                         target=None, batch: int = 300, max_docs: int = 1200,
                                         per_batch: int = 200) -> dict[str, dict]:
    """Relevance of each candidate document to a free-text request: dense + BM25 per batch of ids,
    then one global RRF over each document's best rank. score in (0, 1], rank 1 = best."""
    out: dict[str, dict] = {}
    ids = uniq(str(x) for x in (document_ids or []) if x)[:max_docs]
    if not str(query or "").strip() or not ids:
        return out
    cfg, client, embedder = _deps(target)
    dense = await embedder.embed_query(query)
    base = f"content_type not in [{_in_list(NON_EVIDENCE_CONTENT_TYPES)}]"
    jobs: dict[str, list] = {"dense": [], "sparse": []}

    async def one(c, kind, data, flt):
        try:
            return await client.search({"collectionName": c, "data": [data], "annsField": kind, "limit": per_batch,
                                        "filter": flt, "outputFields": ["document_id", "text", "page"]})
        except Exception as err:  # noqa: BLE001
            log.warning("[milvus] document ranking (%s) on %s failed: %s", kind, c, err)
            return []

    for i in range(0, len(ids), batch):
        flt = f"{base} and document_id in [{_in_list(ids[i:i + batch])}]"
        for c in _target_collections(collection, cfg):
            for kind, data in (("dense", dense), ("sparse", query)):
                jobs[kind].append(one(c, kind, data, flt))
    evidence: dict[str, dict] = {}
    fused: dict[str, float] = {}
    for kind in ("dense", "sparse"):
        best: dict[str, tuple[float, dict]] = {}
        for r in (x for lst in await asyncio.gather(*jobs[kind]) for x in lst):
            d = num_or(r.get("distance"), 0)
            did = r.get("document_id")
            if did not in best or d > best[did][0]:
                best[did] = (d, r)
        for i, (did, (_, r)) in enumerate(sorted(best.items(), key=lambda kv: -kv[1][0])):
            fused[did] = fused.get(did, 0) + 1 / (60 + i + 1)
            if did not in evidence or kind == "sparse":
                evidence[did] = r
    ranked = sorted(fused.items(), key=lambda kv: -kv[1])
    top = ranked[0][1] if ranked else 1
    for i, (did, sc) in enumerate(ranked):
        r = evidence.get(did) or {}
        out[did] = {"score": sc / top, "rank": i + 1,
                    "text": replace(str(r.get("text") or ""), r"\s+", " ", "g").strip()[:160],
                    "page": r.get("page")}
    return out


async def _hybrid_rrf(query: str, filters: list[str], *, collection=None, target=None, per_search: int = 200,
                      fields=("document_id", "chunk_id", "page")) -> list[dict]:
    """Dense + BM25 search of one query under each filter; rows fused by reciprocal rank (best first, one per chunk)."""
    cfg, client, embedder = _deps(target)
    dense = await embedder.embed_query(query)

    async def one(c, kind, data, flt):
        try:
            return await client.search({"collectionName": c, "data": [data], "annsField": kind, "limit": per_search,
                                        "filter": flt, "outputFields": list(fields)})
        except Exception as err:  # noqa: BLE001
            log.warning("[milvus] hybrid search (%s) on %s failed: %s", kind, c, err)
            return []

    runs = [one(c, kind, data, f) for f in filters for c in _target_collections(collection, cfg) for kind, data in (("dense", dense), ("sparse", query))]
    fused: dict[str, float] = {}
    rows: dict[str, dict] = {}
    for lst in await asyncio.gather(*runs):
        for i, r in enumerate(sorted(lst, key=lambda x: -num_or(x.get("distance"), 0))):
            k = r.get("chunk_id") or f"{r.get('document_id')}:{i}"
            fused[k] = fused.get(k, 0) + 1 / (60 + i + 1)
            rows.setdefault(k, r)
    return [{**rows[k], "rrf": s} for k, s in sorted(fused.items(), key=lambda kv: -kv[1])]


async def discover_documents_milvus(query: str = "", manufacturers: list | None = None, *, collection=None, target=None,
                                    max_page: int = 2, limit: int = 60) -> list[str]:
    """Datasheets whose opening pages (title, features, description, applications) match a free-text requirement:
    candidate discovery that does not depend on the catalogue's one-line description. Best first."""
    if not str(query or "").strip():
        return []
    flt = f"page <= {int(max_page)} and content_type not in [{_in_list(NON_EVIDENCE_CONTENT_TYPES)}]"
    mfrs = uniq(str(m) for m in (manufacturers or []) if m)
    if mfrs:
        flt += f" and manufacturer in [{_in_list(mfrs)}]"
    rows = await _hybrid_rrf(query, [flt], collection=collection, target=target, per_search=max(200, limit * 4))
    return uniq(r.get("document_id") for r in rows if r.get("document_id"))[:limit]


async def find_documents_with_text_milvus(phrases: list, *, collection=None, target=None,
                                          document_ids: list | None = None, limit: int = 2000) -> list[str]:
    ps = uniq(p for p in (str(x or "").strip() for x in phrases) if len(p) >= 2)
    if not ps:
        return []
    cfg, client, _ = _deps(target)
    ids = uniq(str(x) for x in (document_ids or []) if x)[:400]
    scope = f"document_id in [{_in_list(ids)}] and " if ids else ""
    flt = f"{scope}({' or '.join(f'text like {expr_string(chr(37) + p + chr(37))}' for p in ps)})"
    rows = await _query_all(client, _target_collections(collection, cfg), flt, ["chunk_id", "document_id"], limit)
    return uniq(r.get("document_id") for r in rows)


async def find_part_text_lines_milvus(part: str = "", *, collection=None, target=None, max_lines: int = 6) -> list[dict]:
    """Text lines (table rows) that contain the exact part number."""
    p = str(part or "").strip()
    if len(p) < 4 or not _PART_OK.search(p):
        return []
    cfg, client, _ = _deps(target)
    rows = await _text_like_rows(client, _target_collections(collection, cfg), p,
                                 ["chunk_id", "document_id", "page", "product_name", "text"], 400 if len(p) <= 5 else 80)
    rgx = rx(rf"(?<![A-Za-z0-9.]){escape_slash(p)}(?![A-Za-z0-9])", "i")
    out: list[dict] = []
    for r in rows:
        for line in str(r.get("text") or "").split("\n"):
            if rgx.search(line) and "|" in line and not any(o["line"] == line for o in out):
                out.append({"line": line, "page": r.get("page"), "product": r.get("product_name"), "documentId": r.get("document_id")})
            if len(out) >= max_lines:
                return out
    return out


def _split_cells(line: str) -> list[str]:
    return [c.strip() for c in str(line).split("|")]


_VALUE_CELL = rx(r"^[±+~<>≤≥-]?\s*\d+(?:[.,]\d+)?(?:\s*[-–/+]\s*\d+(?:[.,]\d+)?)*\s*(?:%|[a-zµμΩ°/ ()]{0,8})$", "i")


def _is_value_cell(c: str) -> bool:
    return bool(_VALUE_CELL.search(c))


def _is_identifier_cell(c: str) -> bool:
    return bool(test(r"^[A-Za-z0-9][A-Za-z0-9\-/#.+]{2,}$", c) and test(r"\d", c) and test(r"[A-Za-z]", c)
                and not _is_value_cell(c))


async def find_part_table_rows_milvus(part: str = "", *, collection=None, target=None, max_rows: int = 4) -> list[dict]:
    """The table row of a part plus its column labels (multi-line headers joined column-wise)."""
    p = str(part or "").strip()
    if len(p) < 4 or not _PART_OK.search(p):
        return []
    cfg, client, _ = _deps(target)
    rows = await _text_like_rows(client, _target_collections(collection, cfg), p,
                                 ["chunk_id", "document_id", "page", "product_name", "text"], 400 if len(p) <= 5 else 80)
    rgx = rx(rf"(?<![A-Za-z0-9.]){escape_slash(p)}(?![A-Za-z0-9])", "i")
    out: list[dict] = []
    for r in rows:
        lines = str(r.get("text") or "").split("\n")
        for i, line in enumerate(lines):
            if "|" not in line or not rgx.search(line) or test(r"^\s*\[", line):
                continue
            cells = _split_cells(line)
            if not any(rgx.search(c) and len(c) <= len(p) + 12 for c in cells):
                continue
            exact = any(c.lower() == p.lower() for c in cells)
            header: list[list[str]] = []
            j = i - 1
            while j >= 0 and "|" in lines[j] and any(_is_value_cell(c) for c in _split_cells(lines[j])) and any(
                    _is_identifier_cell(c) for c in _split_cells(lines[j])):
                j -= 1
            while j >= 0 and "|" in lines[j] and len(header) < 5:
                hc = _split_cells(lines[j])
                if sum(1 for c in hc if _is_value_cell(c)) > len(hc) / 2:
                    break
                header.insert(0, hc)
                j -= 1
            aligned = [h for h in header if len(h) == len(cells)]
            labels = [replace(" ".join(uniq(h[k] for h in aligned if h[k])), r"\s+", " ", "g").strip() for k in range(len(cells))]
            labelled = sum(1 for l in labels if test(r"catalog|order|marking|branding|part\s*(?:number|no)", l, "i")) * 10 + sum(1 for l in labels if l)
            out.append({"line": line, "cells": cells, "labels": labels, "page": r.get("page"), "product": r.get("product_name"),
                        "documentId": r.get("document_id"), "exact": exact, "labelled": labelled})
    out.sort(key=lambda o: (-int(o["exact"]), -o["labelled"]))
    return out[:max_rows]


async def find_document_lines_with_text_milvus(document_id: str = "", needle: str = "", *, collection=None,
                                               target=None, limit: int = 40) -> list[str]:
    if not document_id or len(str(needle).strip()) < 6:
        return []
    cfg, client, _ = _deps(target)
    rows = await _query_all(client, _target_collections(collection, cfg),
                            f"document_id == {expr_string(document_id)} and text like {expr_string('%' + needle + '%')}",
                            ["text", "page"], limit)
    out: list[str] = []
    for r in rows:
        for line in str(r.get("text") or "").split("\n"):
            if needle in line and line not in out:
                out.append(line)
    return out


def milvus_row_to_chunk_row(r: dict) -> dict:
    return {
        "chunk_id": r.get("chunk_id"),
        "text": r.get("text") or "",
        "metadata": {
            "documentId": r.get("document_id"),
            "productName": r.get("product_name") or None,
            "productGeneric": r.get("product_generic") or None,
            "series": r.get("product_generic") or None,
            "manufacturer": r.get("manufacturer") or None,
            "manufacturerKey": r.get("manufacturer_key") or None,
            "section": r.get("section") or None,
            "sectionPath": r.get("section_path") or None,
            "page": r.get("page"),
            "pageEnd": r.get("page_end"),
            "chunkIndex": r.get("chunk_index"),
            "isTable": bool(r.get("is_table")),
            "contentType": r.get("content_type") or None,
            "datasheetUrl": r.get("datasheet_url") or None,
            "documentParts": r.get("document_parts") or None,
        },
    }


async def _cli(argv: list[str]) -> None:
    target = None
    if "--target" in argv:
        i = argv.index("--target")
        target = argv[i + 1]
        del argv[i:i + 2]
    mpn = ""
    if "--mpn" in argv:
        i = argv.index("--mpn")
        mpn = argv[i + 1]
        del argv[i:i + 2]
    query = " ".join(a for a in argv if not a.startswith("--"))
    res = await search_datasheet_chunks(query=query, mpn=mpn, target=target)
    print(f'query="{query}" mpn={res["mpnKey"]} mpnFiltered={res["mpnFiltered"]}')
    for i, r in enumerate(res["results"]):
        print(f"\n#{i + 1} {r.get('product_name') or r.get('product_generic')} p{r.get('page')} "
              f"[{r.get('content_type')}{', table' if r.get('is_table') else ''}] {r.get('section_path')}")
        print(str(r.get("text") or "")[:600])
    await close_clients()


if __name__ == "__main__":
    asyncio.run(_cli(sys.argv[1:]))
