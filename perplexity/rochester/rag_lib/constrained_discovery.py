"""Parametric discovery: decompose query → retrieve candidates → gather evidence with bounded retries
(port of pipeline/src/rag/retrieval/constrainedDiscovery.js). `retrieve(query, options) -> {results}` is the Milvus
backend (milvus_retrieve_formatted); the v1 multi-profile retriever is not used by the Python service."""
from __future__ import annotations

import asyncio
import os

from ..util.js import num, num_str
from ..util.jsre import escape, match_all, test
from .category_evidence import category_evidence, is_measurement_or_doc_token
from .part_numbers import extract_part_candidates
from .part_rating import (infer_rated_output_current_ma, is_ambiguous_family_token, normalize_part_key,
                          part_number_fails_min_output_current)
from .parametric_validation import qualification_tier, validate_requirements_against_evidence
from .requirement_extraction import (build_parametric_search_queries, build_targeted_evidence_queries, evidence_base_query,
                                     extract_structured_requirements, requirements_to_validation_payload)


def _default_retrieve():
    from ..rag.milvus_rag import milvus_retrieve_formatted
    return milvus_retrieve_formatted


def _parts_from_hit(hit, options):
    found = []
    md = hit.get("metadata") or {}

    def add(v):
        if v and v not in found:
            found.append(v)

    if md.get("productName"):
        add(str(md["productName"]).strip())
    if md.get("series"):
        add(str(md["series"]).strip())
    doc = hit.get("documentId") or md.get("documentId")
    resolver = options.get("resolvePartFromDocumentId")
    if doc and resolver:
        add(resolver(str(doc).strip()))
    for c in extract_part_candidates(hit.get("text") or "", max=4):
        add(c)
    return [p for p in found if len(p) >= 3]


async def discover_candidates_from_rag(query: str, options=None) -> list[dict]:
    options = options or {}
    req = options.get("requirements") or extract_structured_requirements(query)
    hint = {"key": req["manufacturer_hint"]} if req.get("manufacturer_hint") else options.get("manufacturerHint")
    top_k = min(options.get("discoveryTopK") or 10, 12)
    retrieve = options.get("retrieve") or _default_retrieve()
    payload = requirements_to_validation_payload(req)
    packs = await asyncio.gather(*(retrieve(sq, {**options, "topK": top_k, "forceRag": True, "extractedRequirements": payload,
                                                  "manufacturerFilter": {"key": hint["key"]} if hint else options.get("manufacturerFilter")})
                                   for sq in build_parametric_search_queries(query, req)))
    by_key: dict = {}
    for pack in packs:
        for h in pack.get("results") or []:
            for part in _parts_from_hit(h, options):
                k = normalize_part_key(part)
                if len(k) < 3:
                    continue
                by_key.setdefault(k, {"part": part, "key": k, "hits": [], "source": "rag_discovery"})["hits"].append(h)
    return sorted(by_key.values(), key=lambda e: -len(e["hits"]))


def score_parametric_candidate(part, requirements=None, hit_preview: str = "") -> float:
    r = requirements or {}
    score = 0
    p = normalize_part_key(part)
    blob = f"{part} {hit_preview}"
    lower = blob.lower()
    out_v = r.get("output_voltage_v") if r.get("output_voltage_v") is not None else r.get("outputVoltageV")
    need = r.get("minimum_output_current_ma") if r.get("minimum_output_current_ma") is not None else r.get("minOutputCurrentMa")
    min_flash = r.get("flash_kb") if r.get("flash_kb") is not None else r.get("minFlashKb")
    ev = category_evidence(blob, r)
    if ev["category"]:
        score += min(ev["own"], 6) * 12
        score -= min(ev["other"], 6) * 8
        if ev["own"] == 0:
            score -= 120 if ev["other"] >= 2 else 40
    if out_v is not None:
        v = num_str(out_v)
        if test(f"\\b{v.replace('.', chr(92) + '.', 1)}\\s*v\\b", blob, "i"):
            score += 18
        if v.replace(".", "", 1) in p:
            score += 8
    if need is not None:
        if part_number_fails_min_output_current(part, need):
            score -= 100
        if need >= 400 and is_ambiguous_family_token(part):
            score -= 70
        rated = infer_rated_output_current_ma(part)
        if rated is not None and rated >= need:
            score += 40
        for m in match_all(r"\b(\d+(?:\.\d+)?)\s*(ma|a)\b", lower, "g"):
            ma = float(m.group(1)) * 1000 if m.group(2) == "a" else float(m.group(1))
            if need <= ma <= need * 20:
                score += 12
                break
    if min_flash is not None:
        for m in match_all(r"\b(\d+)\s*k(?:b|bytes?)\b[^.\n]{0,30}flash|flash[^.\n]{0,30}?\b(\d+)\s*k(?:b|bytes?)\b", lower, "g"):
            if int(m.group(1) or m.group(2)) >= min_flash:
                score += 20
                break
    return score


def _identity_keys(hits) -> set:
    keys = set()
    for h in hits:
        md = h.get("metadata") or {}
        for v in (md.get("productName"), md.get("productGeneric"), md.get("series"), h.get("product")):
            if v:
                keys.add(normalize_part_key(v))
        for v in str(md.get("documentParts") or "").split(","):
            if v.strip():
                keys.add(normalize_part_key(v.strip()))
    return keys


def rank_discovered_candidates(discovered=None, requirements=None) -> list[dict]:
    r = requirements or {}
    need = r.get("minimum_output_current_ma") if r.get("minimum_output_current_ma") is not None else r.get("minOutputCurrentMa")
    out = []
    for e in discovered or []:
        if is_measurement_or_doc_token(e["part"]):
            continue
        if need is not None and (part_number_fails_min_output_current(e["part"], need) or (need >= 400 and is_ambiguous_family_token(e["part"]))):
            continue
        hits = e.get("hits") or []
        preview = " ".join(h.get("text") or "" for h in hits)[:4000]
        sc = score_parametric_candidate(e["part"], r, preview)
        sc += 25 if normalize_part_key(e["part"]) in _identity_keys(hits) else -15
        sc += min(len(hits), 5) * 3
        if sc > -40:
            out.append({**e, "parametricScore": sc})
    return sorted(out, key=lambda e: -(e.get("parametricScore") or 0))


def _max_rounds() -> int:
    n = num(os.environ.get("RAG_PARAMETRIC_EVIDENCE_ROUNDS") or 2)
    return int(n) if n == n else 2


async def gather_validated_evidence_for_part(part, query, options=None) -> dict:
    options = options or {}
    req = options.get("requirements") or extract_structured_requirements(query)
    payload = requirements_to_validation_payload(req)
    retrieve = options.get("retrieve") or _default_retrieve()
    evidence: list[str] = []

    async def run(q):
        pack = await retrieve(q, {**options, "topK": 8, "forceRag": True, "requestedPart": part, "extractedRequirements": payload})
        return [r.get("text") for r in pack.get("results") or [] if r.get("text")]

    evidence += await run(evidence_base_query(part, req))
    for rnd in range(_max_rounds()):
        v = validate_requirements_against_evidence(payload, "\n\n".join(evidence), part)
        if not v["failures"] and not v["unknowns"]:
            break
        if v["failures"]:
            break
        missing = [r["requirement"] for r in v["rows"] if r["status"] == "UNKNOWN"]
        targeted = build_targeted_evidence_queries(part, req, missing)
        if not targeted:
            break
        evidence += await run(targeted[rnd % len(targeted)])
    v = validate_requirements_against_evidence(payload, "\n\n".join(evidence), part)
    return {"part": part, "evidenceText": "\n\n".join(evidence), "validation": v, "tier": qualification_tier(v), "requirements": payload}
