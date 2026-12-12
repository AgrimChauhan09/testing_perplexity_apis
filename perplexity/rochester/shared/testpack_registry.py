"""Testpack / other_product_datasheets PDF URLs (port of server/shared/testpackDatasheetRegistry.js)."""
from __future__ import annotations

import json
import os
from pathlib import Path

from ..answer.datasheet_url import is_direct_datasheet_pdf_url, refine_datasheet_url_for_part, sanitize_citation_url
from ..env import ROCHESTER_ROOT
from ..util.jsre import test
from .part_numbers import normalize_part_key

DISCOVERY_MAPPING = ROCHESTER_ROOT / "pipeline" / "output" / "testpack-manufacturer" / "testpack_datasheet_mapping.json"
BUNDLED_MAPPING = ROCHESTER_ROOT / "data" / "rochester_datasheet_mapping.json"

_cache: dict | None = None


def _mapping_paths() -> list[Path]:
    from_env = [Path(p) if os.path.isabs(p) else Path.cwd() / p
                for p in (os.environ.get("TESTPACK_DATASHEET_MAPPING_PATH"), os.environ.get("OTHER_PRODUCT_DATASHEET_MAPPING_PATH")) if p]
    out, seen = [], set()
    for f in from_env + [DISCOVERY_MAPPING, BUNDLED_MAPPING]:
        k = os.path.normpath(str(f))
        if k not in seen:
            seen.add(k)
            out.append(f)
    return out


def _ingest(rows: list, reg: dict) -> None:
    for row in rows:
        part = str(row.get("productName") or "").strip()
        raw_url = str(row.get("datasheetUrl") or "").strip()
        url = refine_datasheet_url_for_part(part, raw_url) or sanitize_citation_url(raw_url)
        if not url or not is_direct_datasheet_pdf_url(url):
            continue
        doc_id = str(row.get("documentId") or row.get("localPdfStem") or "").strip()
        key = normalize_part_key(part)
        if part and key:
            existing = reg["byPart"].get(key)
            if not existing:
                reg["byPart"][key] = {"url": url, "part": part, "manufacturer": row.get("manufacturer"), "documentId": doc_id}
            else:
                better = refine_datasheet_url_for_part(part, url) or url
                existing_better = refine_datasheet_url_for_part(part, existing["url"]) or existing["url"]
                if better != existing_better:
                    prefer_new = test(r"\/resource\/en\/datasheet\/", better, "i") and test(r"\/content\/ccc\/", existing_better, "i")
                    if prefer_new or len(better) > len(existing_better):
                        reg["byPart"][key] = {**existing, "url": better, "part": part, "documentId": doc_id or existing.get("documentId")}
        if doc_id and doc_id.lower() not in reg["byDocumentId"]:
            reg["byDocumentId"][doc_id.lower()] = {"url": url, "part": part, "documentId": doc_id}


def _registry() -> dict:
    global _cache
    if _cache is not None:
        return _cache
    _cache = {"byPart": {}, "byDocumentId": {}}
    for f in _mapping_paths():
        try:
            parsed = json.loads(Path(f).read_text(encoding="utf-8"))
            _ingest(parsed.get("mapping") or parsed.get("products") or [], _cache)
        except Exception:  # noqa: BLE001 - optional file
            pass
    return _cache


def lookup_testpack_datasheet_url(part_or_hint: str = "") -> str:
    key = normalize_part_key(str(part_or_hint or "").strip())
    if not key:
        return ""
    reg = _registry()
    direct = reg["byPart"].get(key)
    if direct and direct.get("url"):
        return refine_datasheet_url_for_part(part_or_hint, direct["url"]) or direct["url"]
    best = None
    for k, hit in reg["byPart"].items():
        if len(k) < 8:
            continue
        if key.endswith(k) or k.endswith(key):
            if not best or len(k) > len(best[0]):
                best = (k, hit)
    url = best[1]["url"] if best else ""
    return refine_datasheet_url_for_part(part_or_hint, url) or url


def resolve_testpack_datasheet_for_part(*hints) -> dict | None:
    for raw in hints:
        hint = str(raw or "").strip()
        if not hint:
            continue
        url = lookup_testpack_datasheet_url(hint)
        if not url:
            continue
        key = normalize_part_key(hint)
        reg = _registry()
        if key in reg["byPart"]:
            row = reg["byPart"][key]
            return {"part": row["part"], "url": row["url"]}
        for k, hit in reg["byPart"].items():
            if len(k) < 8:
                continue
            if key.endswith(k) or k.endswith(key):
                return {"part": hit["part"], "url": hit["url"]}
        return {"part": hint, "url": url}
    return None


def lookup_testpack_datasheet_by_document_id(document_id: str = "") -> str:
    id_ = str(document_id or "").strip().lower()
    return (_registry()["byDocumentId"].get(id_) or {}).get("url", "") if id_ else ""


def lookup_testpack_part_by_document_id(document_id: str = "") -> str:
    id_ = str(document_id or "").strip().lower()
    return (_registry()["byDocumentId"].get(id_) or {}).get("part", "") if id_ else ""


def list_testpack_datasheet_entries() -> list[dict]:
    return list(_registry()["byPart"].values())
