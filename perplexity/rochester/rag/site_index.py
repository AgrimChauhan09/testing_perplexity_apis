"""Rochester website knowledge index: BM25 + MiniLM hybrid (port of server/rag/rochesterSiteIndex.js).
Index file: rochester/data/rochester_site_index.json.gz (built offline)."""
from __future__ import annotations

import base64
import functools
import gzip
import json
import logging
import math
import os
import time
from urllib.parse import urlparse

import numpy as np

from ..env import ROCHESTER_ROOT
from ..util.js import js_round, num_str, to_fixed
from ..util.jsre import replace, rx, split, test

log = logging.getLogger("rochester.site_index")
DEFAULT_FILE = ROCHESTER_ROOT / "data" / "rochester_site_index.json.gz"
_state: dict | None = None
_load_error: Exception | None = None

STOP = set("a an the and or of to in on for with by at from is are was were be been do does did can could will would should may might must shall what which who whom whose when where why how this that these those it its i you your we our us they them their me my about into over than then there here any all some such not no yes if as also please tell explain rochester rochester's electronics rocelec com www company".split(" "))


def is_rochester_site_index_enabled() -> bool:
    return not test(r"^(0|false|off|no)$", str(os.environ.get("ROCHESTER_SITE_INDEX") or "").strip(), "i")


def tokenize(s_) -> list[str]:
    out = []
    for w in split(replace(str(s_ or "").lower(), r"[’']", "", "g"), r"[^a-z0-9]+"):
        if not w or len(w) <= 1 or w in STOP:
            continue
        if len(w) > 4:
            w = replace(replace(w, r"(?:ies)$", "y"), r"(?<![su])s$", "")
        out.append(w)
    return out


def _load() -> dict | None:
    global _state, _load_error
    if _state is not None or _load_error is not None:
        return _state
    file = os.environ.get("ROCHESTER_SITE_INDEX_FILE") or str(DEFAULT_FILE)
    try:
        t0 = time.monotonic()
        with gzip.open(file, "rb") as f:
            data = json.loads(f.read().decode("utf-8"))
        chunks = data.get("chunks") or []
        dim = data.get("dim") or 384
        vectors = None
        if data.get("vectors"):
            vectors = np.frombuffer(base64.b64decode(data["vectors"]), dtype="<f4").reshape(-1, dim)
        doc_tf, df, total = [], {}, 0
        for c in chunks:
            toks = [*tokenize(c.get("title")), *tokenize(c.get("title")), *tokenize(c.get("section")), *tokenize(c.get("text"))]
            tf: dict[str, int] = {}
            for w in toks:
                tf[w] = tf.get(w, 0) + 1
            doc_tf.append((tf, len(toks)))
            total += len(toks)
            for w in tf:
                df[w] = df.get(w, 0) + 1
        _state = {"chunks": chunks, "vectors": vectors, "dim": dim, "docTf": doc_tf, "df": df,
                  "avgLen": total / max(1, len(chunks)), "builtAt": data.get("builtAt")}
        log.info("[Rochester site index] loaded %d chunks (%s) in %d ms", len(chunks), data.get("builtAt"), (time.monotonic() - t0) * 1000)
    except Exception as err:  # noqa: BLE001
        _load_error = err
        log.warning("[Rochester site index] not available: %s", err)
    return _state


def rochester_site_index_stats() -> dict | None:
    st = _load()
    return {"chunks": len(st["chunks"]), "builtAt": st["builtAt"], "urls": len({c.get("url") for c in st["chunks"]})} if st else None


def _bm25(st: dict, query: str) -> list[float]:
    n_docs = len(st["chunks"])
    k1, b = 1.2, 0.75
    scores = [0.0] * n_docs
    for w in dict.fromkeys(tokenize(query)):
        n = st["df"].get(w)
        if not n:
            continue
        idf = math.log(1 + (n_docs - n + 0.5) / (n + 0.5))
        for i, (tf, ln) in enumerate(st["docTf"]):
            f = tf.get(w)
            if f:
                scores[i] += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * ln) / st["avgLen"]))
    return scores


async def _vector_scores(st: dict, query: str):
    if st["vectors"] is None:
        return None
    try:
        from ..embeddings.onnx_embedder import get_embedding
        qv = np.asarray(await get_embedding(query), dtype=np.float64)
        return (st["vectors"].astype(np.float64) @ qv).tolist()
    except Exception as err:  # noqa: BLE001
        log.warning("[Rochester site index] query embedding failed, BM25 only: %s", err)
        return None


def _rank_of(scores: list[float]) -> dict[int, int]:
    idx = sorted((i for i, v in enumerate(scores) if v > 0), key=lambda i: -scores[i])
    return {i: k for k, i in enumerate(idx)}


def _natural_cmp(a: str, b: str) -> int:
    """String(a).localeCompare(String(b), undefined, {numeric: true}) for ids."""
    def key(s_):
        return [(0, int(t), "") if t.isdigit() else (1, 0, t.lower()) for t in rx(r"(\d+)").split(s_) if t != ""]
    ka, kb = key(a), key(b)
    return (ka > kb) - (ka < kb)


async def search_rochester_site(query: str, top_k: int = 6, max_chunks_per_url: int = 3, max_snippet_chars: int = 2600, kinds=None) -> list[dict]:
    if not is_rochester_site_index_enabled():
        return []
    st = _load()
    q = str(query or "").strip()
    if not st or not q:
        return []
    t0 = time.monotonic()
    bm = _bm25(st, q)
    vec = await _vector_scores(st, q)
    bm_rank = _rank_of(bm)
    vec_rank = _rank_of([v if v > 0.2 else 0 for v in vec]) if vec else {}
    K = 60
    fused = []
    for i, c in enumerate(st["chunks"]):
        if kinds and c.get("kind") not in kinds:
            continue
        score = (1 / (K + bm_rank[i]) if i in bm_rank else 0) + (1 / (K + vec_rank[i]) if i in vec_rank else 0)
        if not score:
            continue
        kind = c.get("kind")
        if kind == "news":
            score *= 0.85
        elif kind in ("knowledge_base", "policy", "quality", "solutions"):
            score *= 1.1
        fused.append({"i": i, "score": score, "cos": vec[i] if vec else None, "bm": bm[i]})
    fused.sort(key=lambda f: -f["score"])
    by_url: dict[str, dict] = {}
    for f in fused[:80]:
        c = st["chunks"][f["i"]]
        if c["url"] not in by_url:
            if len(by_url) >= top_k:
                continue
            by_url[c["url"]] = {"c": c, "items": [], "score": f["score"], "cos": f["cos"]}
        g = by_url[c["url"]]
        if len(g["items"]) < max_chunks_per_url:
            g["items"].append(c)
    rows = []
    for g in by_url.values():
        c = g["c"]

        def cmp(a, b):
            d = (a.get("page") if a.get("page") is not None else 0) - (b.get("page") if b.get("page") is not None else 0)
            return (d > 0) - (d < 0) or _natural_cmp(str(a.get("id")), str(b.get("id")))

        ordered = sorted(g["items"], key=functools.cmp_to_key(cmp))
        parts = []
        for x in ordered:
            sec, kind, text = x.get("section"), x.get("kind"), x.get("text") or ""
            prefix = f"({sec}) " if sec and kind == "document" else (f"{sec}: " if sec and not text.startswith(sec) else "")
            parts.append(prefix + text)
        snippet = "\n…\n".join(parts)
        if len(snippet) > max_snippet_chars:
            snippet = snippet[:max_snippet_chars] + "…"
        try:
            host = urlparse(c["url"]).hostname or ""
        except ValueError:
            host = ""
        first_party = test(r"(?:^|\.)(?:rocelec\.com|widen\.net|widencdn\.net)$", host, "i")
        label = f"{c.get('title')} ({'Rochester document' if first_party else 'document linked from rocelec.com'})" if c.get("kind") == "document" else c.get("title")
        url = c["sourcePage"] if c.get("kind") == "document" and c.get("sourcePage") and test(r"widen\.net\/s\/", c["url"], "i") else c["url"]
        rows.append({
            "title": label, "url": url, "documentUrl": c["url"] if c.get("kind") == "document" else None, "snippet": snippet,
            "sourceType": "site_index", "siteIndexKind": c.get("kind"), "siteIndexScore": float(to_fixed(g["score"], 4)),
            "siteIndexCosine": None if g["cos"] is None else float(to_fixed(g["cos"], 3)),
        })
    log.info("[Rochester site index] %s", json.dumps({"query": q[:120], "ms": int((time.monotonic() - t0) * 1000),
                                                       "hits": [f"{r['siteIndexKind']}:{replace(r['url'], r'^https:\/\/(www\.)?', '')}" for r in rows]}))
    return rows


__all__ = ["is_rochester_site_index_enabled", "search_rochester_site", "rochester_site_index_stats", "tokenize", "js_round", "num_str"]
