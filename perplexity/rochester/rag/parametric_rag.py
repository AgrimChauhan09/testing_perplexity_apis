"""Parametric product discovery in datasheet RAG mode (port of server/rag/rochesterParametricRag.js):
discover (indexed datasheets first) → gather evidence → validate → rank → live stock."""
from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import time

from ..answer.datasheet_url import sanitize_citation_url
from ..catalog.catalog import fetch_rochester_commerce_search_results
from ..catalog.catalog_filters import parse_query_constraints
from ..commerce.commerce_intent import extract_manufacturer_hint, plan_rochester_commerce_search
from ..intent.query_constraints import build_merged_parametric_user_query, merge_conversation_constraints
from ..rag_lib.category_evidence import (category_evidence, evidence_is_other_category, identity_is_inconclusive,
                                         identity_is_other_category as identity_text_is_other, is_measurement_or_doc_token)
from ..rag_lib.constrained_discovery import (discover_candidates_from_rag, gather_validated_evidence_for_part, rank_discovered_candidates,
                                             score_parametric_candidate)
from ..rag_lib.parametric_validation import format_validation_for_snippet, qualification_tier, validate_requirements_against_evidence
from ..rag_lib.part_rating import resolve_fixed_voltage_sku
from ..rag_lib.requirement_extraction import extract_structured_requirements, requirements_to_validation_payload
from ..shared.part_numbers import extract_part_candidates, is_part_like_token, sanitize_display_mpn
from ..shared.testpack_registry import lookup_testpack_datasheet_url, lookup_testpack_part_by_document_id
from ..util.js import js_json, num, num_str
from ..util.jsre import replace, split, test
from .datasheet_rag import build_spec_rich_snippet
from .rag_synthesis import rag_snippet_chars

log = logging.getLogger("rochester.parametric")


def _max_validate() -> int:
    return int(num(os.environ.get("RAG_PARAMETRIC_MAX_VALIDATE") or 6)) or 6


def _concurrency() -> int:
    n = num(os.environ.get("RAG_PARAMETRIC_VALIDATE_CONCURRENCY") or 2)
    return min(4, max(1, int(n))) if math.isfinite(n) else 2


def _catalog_timeout_s() -> float:
    return (num(os.environ.get("RAG_PARAMETRIC_CATALOG_MS") or 8000) or 8000) / 1000


def _pk(part="") -> str:
    return replace(str(part or ""), r"[^a-z0-9]", "", "gi").upper()


def is_parametric_noise_part(part, _structured=None) -> bool:
    raw = str(part or "").strip()
    return not raw or not is_part_like_token(raw) or is_measurement_or_doc_token(raw)


def _best_evidence_hit(hits=None, part=""):
    key = _pk(part)
    own = []
    for h in hits or []:
        md = h.get("metadata") or {}
        ids = [_pk(x or "") for x in [md.get("productName"), md.get("productGeneric"), *str(md.get("documentParts") or "").split(",")]]
        if any(k and (k == key or key.startswith(k) or k.startswith(key)) for k in ids):
            own.append(h)
    pool = own or list(hits or [])
    return next((h for h in pool if (h.get("metadata") or {}).get("isTable")), None) or (pool[0] if pool else None)


def _entry_url(part, rag_hits=None, catalog_row=None) -> str:
    own = _best_evidence_hit(rag_hits or [], part)
    own_url = (own or {}).get("datasheet") or ((own or {}).get("metadata") or {}).get("datasheetUrl")
    if own_url:
        return sanitize_citation_url(own_url)
    row = catalog_row or {}
    return sanitize_citation_url(row.get("datasheet") or lookup_testpack_datasheet_url(part) or row.get("url") or "")


def _filter_results(rows=None) -> list:
    out = []
    for r in rows or []:
        title = str(r.get("title") or "").strip()
        if test(r"parametric search note|parametric datasheet match", title, "i"):
            out.append(r)
            continue
        mpn = sanitize_display_mpn(title)
        if mpn and is_part_like_token(mpn):
            out.append(r)
    return out


def _skip_candidate(entry, structured) -> bool:
    if not _pk(entry.get("part")):
        return True
    text = "\n".join(h.get("text") or "" for h in entry.get("hits") or [])[:6000]
    return evidence_is_other_category(text, structured)


async def _attach_live_stock(entries, client_config):
    from ..commerce.commerce_record import load_rochester_commerce_record

    async def one(e):
        part = e.get("listProductMpn") or e.get("title")
        try:
            rec = await asyncio.wait_for(load_rochester_commerce_record(part, client_config), timeout=_catalog_timeout_s())
        except Exception:  # noqa: BLE001 — timeout / lookup failure = not confirmed
            rec = None
        exact = bool(rec) and _pk(rec["partNumber"]) == _pk(part)
        su = rec.get("sellableUnits") if rec else None
        e["liveStockUnits"] = su if exact and isinstance(su, (int, float)) and math.isfinite(su) else None
        if exact:
            price = f"; unit price ${num_str(rec['unitPriceUsd'])}" if rec.get("unitPriceUsd") is not None else ""
            line = f"Rochester stock (live): {rec['availability']}{price}"
        else:
            line = "Rochester stock (live): this orderable code was not found in the Rochester catalogue"
        e["snippet"] = f"{e['snippet']}\n{line}"

    await asyncio.gather(*(one(e) for e in entries))


def _doc_ids(entry) -> list:
    return list(dict.fromkeys(x for x in ((h or {}).get("documentId") or ((h or {}).get("metadata") or {}).get("documentId")
                                          for h in entry.get("hits") or []) if x))


async def _load_identity_text(entries) -> dict:
    ids = list(dict.fromkeys(i for e in entries for i in _doc_ids(e)))
    if not ids:
        return {}
    try:
        from ..rag_lib.search_milvus import load_document_identity_text_milvus
        m = await load_document_identity_text_milvus(ids)
        return dict(m) if m else {}
    except Exception as err:  # noqa: BLE001
        log.warning("[parametric_rag] identity text unavailable: %s", err)
        return {}


def _identity_other(entry, by_doc, structured) -> bool:
    texts = [t for t in (by_doc.get(i) for i in _doc_ids(entry)) if t]

    def hit_text():
        return " ".join(h.get("text") or "" for h in entry.get("hits") or [])[:6000]

    if not texts:
        ht = hit_text()
        return bool(category_evidence("", structured)["category"]) and len(ht.strip()) > 0 and category_evidence(ht, structured)["own"] == 0
    if all(identity_text_is_other(t, structured) for t in texts):
        return True
    if all(identity_is_inconclusive(t, structured) for t in texts):
        return category_evidence(hit_text(), structured)["own"] == 0
    return False


def _apply_conv_constraints(structured=None, c=None) -> dict:
    out = dict(structured or {})
    c = c or {}
    if c.get("minFlashKb") is not None:
        out["flash_kb"] = max(out["flash_kb"], c["minFlashKb"]) if out.get("flash_kb") is not None else c["minFlashKb"]
    if c.get("tempMinC") is not None:
        out["temperature_min_c"] = c["tempMinC"]
        out["tempMinC"] = c["tempMinC"]
    if out.get("product_category") == "general":
        for t in c.get("productTypes") or []:
            if test(r"\b(mcu|microcontroller)\b", t, "i"):
                out["product_category"] = "microcontroller"
                out["product_type"] = "microcontroller"
                break
    return out


def _nn(*vals):
    for v in vals:
        if v is not None:
            return v
    return None


def extract_parametric_requirements(query: str = "", conv_constraints=None) -> dict:
    structured = extract_structured_requirements(query)
    enriched = _apply_conv_constraints(structured, conv_constraints) if conv_constraints else structured
    plan = plan_rochester_commerce_search(query, max_results=8)
    cons = parse_query_constraints(query, plan)
    mosfet = enriched.get("product_category") == "discrete_mosfet"
    shared = {
        "productCategory": enriched.get("product_category"),
        "productType": enriched.get("product_type") or ("linear regulator / LDO" if enriched.get("require_ldo") else cons.get("productType") or None),
        "manufacturerHint": enriched.get("manufacturer_hint"),
        "requireLdo": bool(enriched.get("require_ldo") or (not mosfet and cons.get("requireLdo"))),
        "requireSwitching": cons.get("requireSwitching"),
        "tempMinC": _nn((conv_constraints or {}).get("tempMinC"), cons.get("tempMinC"), enriched.get("temperature_min_c")),
        "minFlashKb": _nn(enriched.get("flash_kb"), (conv_constraints or {}).get("minFlashKb")),
        "requireLogicLevel": enriched.get("require_logic_level"),
        "loadVoltageV": enriched.get("load_voltage_v"),
        "gateDriveV": enriched.get("gate_drive_v"),
        "minLoadCurrentMa": enriched.get("minimum_load_current_ma"),
    }
    if mosfet:
        return shared
    return {**shared, "outputVoltageV": _nn(structured.get("output_voltage_v"), cons.get("outputVoltageV")),
            "minOutputCurrentMa": structured.get("minimum_output_current_ma"), "inputVoltageV": structured.get("input_voltage_v")}


def validate_candidate_against_requirements(part, evidence_text: str = "", requirements=None) -> dict:
    r = requirements or {}
    structured = {**requirements_to_validation_payload({
        "product_category": r.get("productCategory"), "output_voltage_v": r.get("outputVoltageV"), "minimum_output_current_ma": r.get("minOutputCurrentMa"),
        "input_voltage_v": r.get("inputVoltageV"), "load_voltage_v": r.get("loadVoltageV"), "gate_drive_v": r.get("gateDriveV"),
        "minimum_load_current_ma": r.get("minLoadCurrentMa"), "require_ldo": r.get("requireLdo"), "require_logic_level": r.get("requireLogicLevel"),
        "product_type": r.get("productType"), "flash_kb": r.get("minFlashKb"), "temperature_min_c": r.get("tempMinC")}),
        "tempMinC": r.get("tempMinC"), "temperature_min_c": r.get("tempMinC"), "flash_kb": r.get("minFlashKb"), "minFlashKb": r.get("minFlashKb")}
    v = validate_requirements_against_evidence(structured, evidence_text, part)
    return {"part": v["part"], "match": v["match"], "tier": qualification_tier(v), "passes": v["passes"], "failures": v["failures"],
            "unknowns": v["unknowns"], "validationRows": v["rows"]}


def _expand_variants(part, requirements, hits) -> list:
    p = str(part or "").strip()
    if not p:
        return []
    if requirements.get("productCategory") == "discrete_mosfet":
        return [p]
    documented = list(dict.fromkeys(x.strip() for h in hits or [] for x in str((h.get("metadata") or {}).get("documentParts") or "").split(",") if x.strip()))
    return [v for v in dict.fromkeys([resolve_fixed_voltage_sku(p, requirements.get("outputVoltageV"), documented), p]) if v]


def _tier_rank(t) -> int:
    return {"verified": 4, "partial": 3, "unknown": 2}.get(t, 1)


async def _validate_part(part, user_query, requirements, hint, retrieve, hits):
    structured_req = extract_structured_requirements(user_query)
    best = None
    for variant in _expand_variants(part, requirements, hits):
        g = await gather_validated_evidence_for_part(variant, user_query, {"requirements": structured_req, "manufacturerHint": hint,
                                                                          "parametricDiscovery": True, "retrieve": retrieve})
        if not best or _tier_rank(g["tier"]) > _tier_rank(best["check"]["tier"]):
            v = g["validation"]
            best = {"part": variant, "snippet": g["evidenceText"], "check": {"part": g["part"], "match": v["match"], "tier": g["tier"], "passes": v["passes"],
                                                                         "failures": v["failures"], "unknowns": v["unknowns"], "validationRows": v["rows"]}}
        if best["check"]["tier"] == "verified":
            break
    return best or {"part": part, "snippet": "", "check": {"part": part, "tier": "unknown", "match": False, "passes": [], "failures": [], "unknowns": []}}


async def _catalog_with_timeout(user_query, client_config):
    try:
        return await asyncio.wait_for(fetch_rochester_commerce_search_results(user_query, client_config, max_results=6), timeout=_catalog_timeout_s())
    except Exception:  # noqa: BLE001
        return []


_RELEASE_MFR = [r"\b(?:include|add|allow|open (?:it )?up to|consider)\b[^.?!]{0,30}\b(?:other|all|any|more|different)\s+(?:manufacturers?|vendors?|brands?|suppliers?)\b",
                r"\b(?:remove|drop|lift|ignore|no)\b[^.?!]{0,30}\b(?:manufacturer|vendor|brand)\b", r"\bany\s+(?:manufacturer|vendor|brand)\b"]


def _req_val(v) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return num_str(v)
    return str(v)


async def search_parametric_datasheet_rag(user_query: str, client_config=None, messages=None, **_options) -> dict:
    """→ {searchResults, requirements, validationSummary}"""
    from .milvus_rag import milvus_retrieve_formatted
    t0 = time.monotonic()
    messages = messages or []
    merged = build_merged_parametric_user_query(messages, user_query) if messages else user_query
    rag_query = str(merged or user_query or "").strip()
    release = any(test(p, user_query, "i") for p in _RELEASE_MFR)
    if release:
        rag_query = replace(replace(rag_query, r"\b(?:only|just|from)\s+(?:the\s+)?[A-Z][\w.&-]*(?:\s+[A-Z][\w.&-]*){0,2}\s*(?:parts?|devices?)?\s*[.!]?",
                                    " ", "g"), r"\s+", " ", "g").strip()
    conv = merge_conversation_constraints(messages, user_query)
    requirements = extract_parametric_requirements(rag_query, conv)
    requirements["requireInStock"] = (test(r"\b(?:in[- ]stock|currently available|available (?:now|today|to ship)|on hand|ready to ship|ships? (?:now|today|immediately))\b",
                                           rag_query, "i") and not test(r"\b(?:out of stock|regardless of stock|stock doesn'?t matter)\b", user_query, "i"))
    structured = _apply_conv_constraints(extract_structured_requirements(rag_query), conv)
    hint = None if release else (extract_manufacturer_hint(rag_query) or ({"key": requirements["manufacturerHint"]} if requirements.get("manufacturerHint") else None))
    if release:
        requirements["manufacturerHint"] = None
        structured["manufacturer_hint"] = None
    retrieve = milvus_retrieve_formatted
    max_snip = max(rag_snippet_chars(), 3200)

    raw, catalog = await asyncio.gather(
        discover_candidates_from_rag(rag_query, {"requirements": structured, "manufacturerHint": hint, "discoveryTopK": 10, "parametricDiscovery": True,
                                                 "resolvePartFromDocumentId": lookup_testpack_part_by_document_id, "retrieve": retrieve}),
        _catalog_with_timeout(rag_query, client_config))
    discovered = rank_discovered_candidates(raw, structured)
    identity = await _load_identity_text(discovered[:20])

    seen, seen_docs, cands = set(), set(), []
    for e in discovered[:20]:
        k = _pk(e["part"])
        if not k or k in seen or _skip_candidate(e, structured) or _identity_other(e, identity, structured) or is_parametric_noise_part(e["part"], structured):
            continue
        own = _best_evidence_hit(e.get("hits") or [], e["part"])
        doc = (own or {}).get("documentId") or ((own or {}).get("metadata") or {}).get("documentId") or ""
        if doc and doc in seen_docs:
            continue
        if doc:
            seen_docs.add(doc)
        seen.add(k)
        cands.append({"part": e["part"], "ragHits": e.get("hits"), "source": "rag_discovery",
                      "score": e["parametricScore"] if e.get("parametricScore") is not None else score_parametric_candidate(e["part"], structured, "")})
    for row in catalog[:6]:
        part = (extract_part_candidates(str(row.get("title") or row.get("snippet") or ""), max=1) or [""])[0] or \
            split(str(row.get("title") or ""), r"[—–-]", "")[0].strip()
        k = _pk(part)
        if not k or k in seen or is_parametric_noise_part(part, structured):
            continue
        rt = f"{row.get('title') or ''}\n{row.get('snippet') or ''}"
        if evidence_is_other_category(rt, structured):
            continue
        ev = category_evidence(rt, structured)
        if ev["category"] and ev["own"] == 0:
            continue
        seen.add(k)
        cands.append({"part": part, "catalogRow": row, "source": "catalog", "score": score_parametric_candidate(part, structured, row.get("snippet") or "")})
    cands.sort(key=lambda c: -(c.get("score") or 0))
    log.info("[parametric_rag] discovery+catalog %sms ragCandidates=%s catalog=%s candidates=%s top=%s", int((time.monotonic() - t0) * 1000),
             len(discovered), len(catalog), len(cands), ",".join(c["part"] for c in cands[:3]))

    verified, partial, rejected = [], [], []
    want = 3 if requirements["requireInStock"] or test(r"\b(compare|options|alternatives|matches|closest|several|two|three|\d+\s+(?:parts|options|candidates))\b",
                                                        user_query, "i") else 1
    queue = cands[:_max_validate()]
    conc = _concurrency()
    for s in range(0, len(queue), conc):
        batch = queue[s:s + conc]
        done = await asyncio.gather(*(_validate_part(c["part"], rag_query, requirements, hint, retrieve, c.get("ragHits") or []) for c in batch))
        for cand, val in zip(batch, done):
            row = cand.get("catalogRow")
            snippet = build_spec_rich_snippet(val["snippet"] or (row or {}).get("snippet") or "", max_snip)
            check = val["check"]
            p = val["part"] or cand["part"]
            ev_hit = _best_evidence_hit(cand.get("ragHits") or [], p)
            md = (ev_hit or {}).get("metadata") or {}
            page = num((ev_hit or {}).get("page")) if (ev_hit or {}).get("page") else math.nan
            entry = {"title": sanitize_display_mpn(p) or p, "listProductMpn": sanitize_display_mpn(p) or p,
                     "documentParts": md.get("documentParts") or None, "documentId": (ev_hit or {}).get("documentId") or md.get("documentId") or None,
                     "pdfPage": int(page) if math.isfinite(page) and page else None, "pdfSection": (ev_hit or {}).get("section") or md.get("section") or None,
                     "url": _entry_url(p, cand.get("ragHits"), row), "snippet": f"{snippet}\n\n{format_validation_for_snippet(check)}",
                     "sourceType": "datasheet", "officialTechnicalPdf": True, "parametricValidation": check, "discoverySource": cand["source"],
                     "parametricScore": cand["score"]}
            {"verified": verified, "partial": partial, "rejected": rejected}.get(check["tier"], partial).append(entry)
        if len(verified) >= want:
            break

    if requirements["requireInStock"] and partial:
        await _attach_live_stock(partial[:6], client_config)
    if verified:
        await _attach_live_stock(verified, client_config)
        if requirements["requireInStock"]:
            for i in range(len(verified) - 1, -1, -1):
                u = verified[i].get("liveStockUnits")
                if u == 0:
                    out = verified.pop(i)
                    pv = out.get("parametricValidation") or {}
                    out["parametricValidation"] = {**pv, "tier": "rejected", "failures": [*(pv.get("failures") or []), "out of stock at Rochester (0 sellable units)"]}
                    rejected.append(out)
                elif u is None:
                    unk = verified.pop(i)
                    pv = unk.get("parametricValidation") or {}
                    unk["parametricValidation"] = {**pv, "tier": "partial", "unknowns": [*(pv.get("unknowns") or []), "Rochester stock not confirmed for this orderable code"]}
                    partial.append(unk)
    verified.sort(key=lambda r: -len((r.get("parametricValidation") or {}).get("passes") or []))
    vt = {v["title"] for v in verified}
    search_results = _filter_results([*verified, *(p for p in partial if p["title"] not in vt)][:8])
    summary = {"exactMatches": len(verified), "partialMatches": len(partial), "rejected": len(rejected), "ragDiscoveredCandidates": len(discovered),
               "catalogCandidates": len(catalog), "validatedParts": min(len(cands), _max_validate()), "requirements": requirements,
               "noExactMatch": not verified}
    if verified:
        lead = next((v for v in verified if v.get("title") and not test(r"note", v["title"], "i")), verified[0])
        req_line = ", ".join(f"{k}={_req_val(v)}" for k, v in requirements.items() if v is not None and v is not False and v != "")
        search_results.insert(0, {"title": "Parametric datasheet match (verified)", "url": lead.get("url") or "",
                                  "snippet": (f"Recommended orderable MPN from indexed datasheet evidence: **{lead['title']}**. Parsed requirements: {req_line}. "
                                              f"Validation: {'; '.join((lead.get('parametricValidation') or {}).get('passes') or [])}. "
                                              f"Verified candidates in rank order: {', '.join(v['title'] for v in verified)}."),
                                  "sourceType": "datasheet", "officialTechnicalPdf": bool(lead.get("url")), "parametricValidation": lead.get("parametricValidation")})
    elif search_results:
        search_results.insert(0, {"title": "Parametric search note", "url": "",
                                  "snippet": (f"Requirements parsed: {json.dumps(requirements, ensure_ascii=False, separators=(",", ":"))}. No candidate reached full VERIFIED status in indexed excerpts. "
                                              "Partial matches may still be useful — mark unverified constraints as \"not verified in indexed sources,\" not as proof the part does not exist."),
                                  "sourceType": "datasheet", "officialTechnicalPdf": False})
    else:
        search_results = [{"title": "Parametric search note", "url": "",
                           "snippet": ("Requirements were parsed but no candidates could be validated from indexed datasheets within the validation budget. "
                                       "State \"not verified in indexed sources\" — do not claim TI has no suitable LDO."),
                           "sourceType": "datasheet", "officialTechnicalPdf": False}]
    log.info("[parametric_rag] total %sms verified=%s partial=%s", int((time.monotonic() - t0) * 1000), len(verified), len(partial))
    return {"searchResults": search_results, "requirements": requirements, "validationSummary": summary}
