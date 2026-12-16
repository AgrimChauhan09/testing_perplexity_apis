"""Whole-datasheet second pass + evidence coverage.

When the global top-K for a named part does not contain what the user asked ("supply voltage
range"), search ONLY inside that part's datasheet(s). Bounded by one document, so global top-K never
grows. Port of pipeline/src/rag/retrieval/documentScopedSearch.js and tokenize.js (the deployed
server has no local chunks.jsonl, so documents load through the Milvus store hooks).
"""
from __future__ import annotations

import math

from ..rag_lib.part_numbers import metadata_matches_part
from ..shared.part_numbers import normalize_part_key
from ..util.jsre import match_all, replace, test

K1, B = 1.2, 0.75
NON_NEED_TOKENS = set((
    "datasheet datasheets data sheet pdf the a an of for to in on and or is are what which how does do it its "
    "this that with from by per about tell me give show please part device chip mpn rochester "
    "come comes options available have has get use used cite official many much total number exact names").split(" "))
CONTEXT_HEADER_RE = r"^\[Datasheet: [^\]\n]*\]\n"


def tokenize_for_search(text: str = "") -> list[str]:
    """Part-number friendly tokenization for BM25 (AM27C512-150JC, +85°C, 3.3V)."""
    raw = str(text or "").lower()
    tokens = []
    for m in match_all(r"\b[a-z]{0,2}\d+[a-z0-9]*(?:[-/][a-z0-9]+)*\b|\b[a-z]{2,}[a-z0-9]*(?:[-/][a-z0-9]+)*\b", raw, "gi"):
        t = replace(m.group(0).lower(), r"[^\w\-/]", "", "g")
        if len(t) >= 2:
            tokens.append(t)
    for m in match_all(r"[+-]?\d+(?:\.\d+)?(?:\s*(?:mhz|khz|ghz|ma|ua|mv|v|°c|ns|ms|us))?", raw, "gi"):
        tokens.append(replace(m.group(0), r"\s+", "", "g"))
    return tokens


def _uniq(xs):
    return list(dict.fromkeys(xs))


def _document_parts_of(md) -> list[str]:
    return [s.strip() for s in str((md or {}).get("documentParts") or "").split(",") if s.strip()]


def document_covers_part(md=None, part: str = "") -> bool:
    req = normalize_part_key(part)
    if not req or len(req) < 4:
        return False
    if metadata_matches_part(md or {}, part):
        return True
    return any(normalize_part_key(p) == req for p in _document_parts_of(md))


def need_terms_from_query(query: str = "", part: str = "") -> list[str]:
    pk = normalize_part_key(part)
    out = []
    for t in tokenize_for_search(query):
        if t in NON_NEED_TOKENS:
            continue
        k = normalize_part_key(t)
        if pk and (k == pk or (len(k) >= 5 and (pk.startswith(k) or k.startswith(pk)))):
            continue
        if pk and len(k) >= 2 and test(r"\d", k) and k in pk:
            continue
        if len(t) >= 2:
            out.append(t)
    return _uniq(out)


def _singular(t: str = "") -> str:
    return t[:-1] if len(t) > 3 and test(r"[a-z]s$", t) and not test(r"ss$", t) else t


def _stem(t: str) -> str:
    return replace(t, r"(ies|es|s)$", "", "i")


def _term_in(body: str, t: str) -> bool:
    low = t.lower()
    return low in body or _stem(low) in body


def _body(h) -> str:
    return replace(str(h.get("text") or ""), CONTEXT_HEADER_RE, "", "").lower()


def evidence_coverage(hits=None, need_terms=None) -> dict:
    terms = [t for t in _uniq(need_terms or []) if t]
    if not terms:
        return {"needTerms": [], "matched": [], "missing": [], "ratio": 1, "covered": True}
    best: list[str] = []
    for h in hits or []:
        b = _body(h)
        inc = [t for t in terms if _term_in(b, t)]
        if len(inc) > len(best):
            best = inc
    missing = [t for t in terms if t not in best]
    ratio = len(best) / len(terms)
    needed = len(terms) if len(terms) <= 2 else math.ceil(len(terms) * 0.6)
    bodies = [_body(h) for h in hits or []]
    absent = [t for t in missing if not any(_term_in(b, t) for b in bodies)]
    return {"needTerms": terms, "matched": best, "missing": missing, "absent": absent, "ratio": ratio, "covered": len(best) >= needed}


def row_to_hit(row, extra=None) -> dict:
    md = row.get("metadata") or {}
    return {"chunkId": row.get("chunk_id"), "text": row.get("text"), "product": md.get("productName") or None,
            "series": md.get("series") or md.get("productGeneric") or None, "section": md.get("section") or None,
            "page": md.get("page"), "datasheet": md.get("datasheetUrl") or None, "documentId": md.get("documentId") or None,
            "metadata": md, **(extra or {})}


async def search_within_documents(document_ids=None, query: str = "", need_terms=None, top_k: int = 4, load_rows=None) -> list[dict]:
    ids = _uniq(document_ids or [])
    if not ids or load_rows is None:
        return []
    rows = await load_rows(ids)
    if not rows:
        return []
    need_terms = need_terms or []
    q_tokens = [t for t in _uniq(_singular(t.lower()) for t in [*need_terms, *tokenize_for_search(query)]) if t not in NON_NEED_TOKENS]
    if not q_tokens:
        return []
    docs = []
    for r in rows:
        body = replace(str(r.get("text") or ""), CONTEXT_HEADER_RE, "", "")
        toks = [_singular(t) for t in tokenize_for_search(body)]
        tf: dict[str, int] = {}
        for t in toks:
            tf[t] = tf.get(t, 0) + 1
        docs.append({"row": r, "tf": tf, "len": len(toks), "lower": body.lower()})
    avg = (sum(d["len"] for d in docs) / len(docs)) or 1
    df = {t: sum(1 for d in docs if t in d["tf"]) for t in q_tokens}
    need_low = [t.lower() for t in need_terms]
    phrase = " ".join(need_low) if len(need_low) >= 2 else ""
    scored = []
    for d in docs:
        score = 0.0
        for t in q_tokens:
            f = d["tf"].get(t, 0)
            if not f:
                continue
            n = df.get(t, 0)
            idf = math.log(1 + (len(docs) - n + 0.5) / (n + 0.5))
            score += idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * d["len"]) / avg)))
        if phrase and phrase in d["lower"]:
            score *= 1.6
        if need_low:
            score *= 0.6 + 0.4 * (sum(1 for t in need_low if t in d["lower"]) / len(need_low))
        scored.append((d, score))
    scored = [s for s in scored if s[1] > 0]
    scored.sort(key=lambda s: -s[1])
    return [row_to_hit(d["row"], {"similarity": None, "retrievalStage": "document_scoped", "documentScore": sc}) for d, sc in scored[:top_k]]


def is_family_designation(token: str = "") -> bool:
    t = str(token or "").strip()
    return len(t) >= 5 and test(r"[A-Z]", t) and test(r"\d", t) and test(r"x", t) and test(r"^[A-Za-z0-9-]+$", t)


def _doc_id(h) -> str | None:
    return h.get("documentId") or (h.get("metadata") or {}).get("documentId")


async def _ensure_family_designation_evidence(hits, query, designation, need_terms, doc_top_k, load_rows, find_documents_mentioning):
    needle = designation.lower()
    report = {"triggered": True, "reason": "family_designation", "documentIds": [], "added": 0, "coverageBefore": evidence_coverage(hits, need_terms)}
    ids = [i for i in _uniq(_doc_id(h) for h in hits if needle in str(h.get("text") or "").lower()) if i]
    if not ids and find_documents_mentioning is not None:
        ids = list(await find_documents_mentioning(designation) or [])
    report["documentIds"] = ids
    scoped = [h for h in hits if _doc_id(h) in ids]
    if not ids:
        return {"hits": scoped, "coverage": evidence_coverage(scoped, need_terms), "documentScoped": report}
    doc_hits = await search_within_documents(ids, query, need_terms, doc_top_k, load_rows)
    seen = {h.get("chunkId") for h in scoped}
    fresh = [h for h in doc_hits if h.get("chunkId") not in seen]
    report["added"] = len(fresh)
    merged = [*fresh, *scoped]
    return {"hits": merged, "coverage": evidence_coverage(merged, need_terms), "documentScoped": report}


async def ensure_part_document_evidence(hits=None, query: str = "", requested_part: str = "", doc_top_k: int = 4,
                                        load_rows=None, find_documents_mentioning=None) -> dict:
    """Also search inside the part's own datasheet(s): 2 extra chunks when the global hits look
    sufficient, up to `doc_top_k` when the asked terms are missing."""
    hits = hits or []
    part = str(requested_part or "").strip()
    need = need_terms_from_query(query, part)
    if part and is_family_designation(part):
        return await _ensure_family_designation_evidence(hits, query, part, need, doc_top_k, load_rows, find_documents_mentioning)
    before = evidence_coverage(hits, need)
    report = {"triggered": False, "reason": "", "documentIds": [], "added": 0, "coverageBefore": before}
    if not part:
        return {"hits": hits, "coverage": before, "documentScoped": report}
    pk = normalize_part_key(part)
    ids = [i for i in _uniq(_doc_id(h) for h in hits
                            if document_covers_part(h.get("metadata") or {}, part) or metadata_matches_part(h.get("metadata") or {}, part)
                            or pk in normalize_part_key(str(h.get("text") or ""))) if i]
    report.update(triggered=True, reason="supplement" if before["covered"] else "coverage_gap", documentIds=ids)
    if not ids:
        return {"hits": hits, "coverage": before, "documentScoped": report}
    # Store loading costs seconds on a cold cache: only when the hits actually miss the ask.
    doc_hits = await search_within_documents(ids, query, need, min(2, doc_top_k) if before["covered"] else doc_top_k,
                                             None if before["covered"] else load_rows)
    seen = {h.get("chunkId") for h in hits}
    fresh = [h for h in doc_hits if h.get("chunkId") not in seen]
    report["added"] = len(fresh)
    merged = [*fresh, *hits]
    return {"hits": merged, "coverage": evidence_coverage(merged, need), "documentScoped": report}


async def with_part_document_evidence(out: dict, query: str, top_k: int, options=None) -> dict:
    """searchDatasheetRag's named-part step (rochesterDatasheetRag.js withPartDocumentEvidence)."""
    options = options or {}
    part = (out or {}).get("requestedPart") or options.get("requestedPart") or ""
    if not part or options.get("comparisonParts") or len((out or {}).get("comparisonParts") or []) >= 2:
        return out
    try:
        from ..intent.information_need import PART_PROFILE_RAG_TERMS
        from .milvus_rag import milvus_document_store_hooks
        hooks = milvus_document_store_hooks()
        ensured = await ensure_part_document_evidence(out.get("results") or [], query, part, min(4, max(2, math.ceil(top_k / 2))),
                                                      hooks["loadRows"], hooks["findDocumentsMentioning"])
        cov = ensured["coverage"]
        if PART_PROFILE_RAG_TERMS in query:
            cov = {**cov, "covered": True, "missing": [], "profileQuery": True}
        keys = ("chunkId", "text", "product", "series", "section", "page", "datasheet", "documentId", "metadata")
        results = [{**{k: h.get(k) for k in keys}, "similarity": h.get("similarity") if h.get("similarity") is not None else h.get("hybridScore"),
                    "distance": h.get("distance")} for h in ensured["hits"]]
        return {**out, "results": results, "topK": len(results), "evidenceCoverage": cov, "documentScopedSearch": ensured["documentScoped"]}
    except Exception as err:  # noqa: BLE001  (same as Node: the pass is best-effort)
        print("[Rochester RAG] whole-datasheet pass skipped:", err)
        return out
