"""Usage rows in the app-data Milvus cluster (port of server/usage/usageStore.js + the MilvusDocCollection write path of
server/milvusDocStore.js). Rochester rows go to rochester_usage_calls / rochester_usage_turns — the same collections the
Node admin "Usage & Cost" dashboard reads. Milvus down → rows are kept in memory for 5 minutes' worth of retries."""
from __future__ import annotations

import json
import logging
import os
import re
import time

import httpx

log = logging.getLogger("rochester.usage")
_MAX_META_BYTES = 60_000
_MEMORY_LIMIT = 20_000
_ensured: set[str] = set()
_disabled_until = 0.0
memory: dict[str, dict[str, list]] = {}


def app_milvus_config() -> dict | None:
    e = os.environ
    endpoint = str(e.get("APP_MILVUS_URI") or e.get("AE_MILVUS_URI") or e.get("Public_Endpoint_Adavanced_Energy")
                   or e.get("Public_Endpoint_Advanced_Energy") or "").strip().rstrip("/")
    token = str(e.get("APP_MILVUS_TOKEN") or e.get("AE_MILVUS_TOKEN") or e.get("Token_Adavanced_Energy") or e.get("Token_Advanced_Energy") or "").strip()
    return {"endpoint": endpoint, "token": token} if endpoint and token else None


def usage_app_key(app: str = "") -> str:
    return re.sub(r"^_+|_+$", "", re.sub(r"[^a-z0-9]+", "_", str(app or "").lower()))[:40] or "system"


def usage_collection_name(app: str, kind: str) -> str:
    return f"{usage_app_key(app)}_usage_{'turns' if kind == 'turns' else 'calls'}"


async def _post(client: httpx.AsyncClient, cfg: dict, path: str, body: dict, timeout: float = 30) -> dict:
    r = await client.post(cfg["endpoint"] + path, json=body, timeout=timeout,
                          headers={"Authorization": f"Bearer {cfg['token']}", "Content-Type": "application/json", "Accept": "application/json"})
    data = r.json()
    if r.status_code >= 400 or (data.get("code") not in (0, 200, None)):
        raise RuntimeError(f"Milvus {path} {r.status_code}: {str(data)[:200]}")
    return data


async def _ensure(client, cfg, name: str) -> None:
    if name in _ensured:
        return
    has = await _post(client, cfg, "/v2/vectordb/collections/has", {"collectionName": name})
    if not (has.get("data") or {}).get("has"):
        await _post(client, cfg, "/v2/vectordb/collections/create", {
            "collectionName": name,
            "schema": {"autoId": False, "enableDynamicField": False, "fields": [
                {"fieldName": "id", "dataType": "VarChar", "isPrimary": True, "elementTypeParams": {"max_length": 512}},
                {"fieldName": "vector", "dataType": "FloatVector", "elementTypeParams": {"dim": 2}},
                {"fieldName": "document", "dataType": "VarChar", "elementTypeParams": {"max_length": 65535}},
                {"fieldName": "meta", "dataType": "JSON"},
                {"fieldName": "ts", "dataType": "Int64"}]},
            "indexParams": [{"fieldName": "vector", "indexName": "vector", "metricType": "COSINE", "indexType": "AUTOINDEX"}],
            "params": {"consistencyLevel": "Strong"}}, timeout=120)
    try:
        await _post(client, cfg, "/v2/vectordb/collections/load", {"collectionName": name}, timeout=120)
    except Exception:  # noqa: BLE001
        pass
    _ensured.add(name)


def _fit_meta(meta: dict) -> dict:
    out = dict(meta)
    for _ in range(20):
        if len(json.dumps(out).encode()) <= _MAX_META_BYTES:
            break
        strings = sorted(((k, v) for k, v in out.items() if isinstance(v, str)), key=lambda kv: -len(kv[1]))
        if not strings:
            break
        k, v = strings[0]
        out[k] = v[: len(v) // 2]
    return out


async def _write_row(app: str, kind: str, row_id: str, doc: dict) -> bool:
    global _disabled_until
    cfg = app_milvus_config()
    if not cfg or time.time() < _disabled_until:
        return False
    name = usage_collection_name(app, kind)
    meta = _fit_meta(doc)
    ts = int(meta.get("ts") or time.time() * 1000)
    try:
        async with httpx.AsyncClient() as client:
            await _ensure(client, cfg, name)
            await _post(client, cfg, "/v2/vectordb/entities/upsert", {"collectionName": name, "data": [
                {"id": str(row_id)[:512], "vector": [1, 0], "document": "", "meta": meta, "ts": ts}]}, timeout=60)
        return True
    except Exception as err:  # noqa: BLE001
        log.warning("[usage] Milvus unavailable, usage kept in memory for 5 min: %s", err)
        _disabled_until = time.time() + 300
        return False


def _push_memory(app: str, kind: str, doc: dict) -> None:
    rows = memory.setdefault(usage_app_key(app), {"calls": [], "turns": []})[kind]
    rows.append(doc)
    del rows[:-_MEMORY_LIMIT]


async def save_usage_call(doc: dict) -> None:
    if not await _write_row(doc.get("app") or "system", "calls", doc["id"], doc):
        _push_memory(doc.get("app") or "system", "calls", doc)


async def save_usage_turn(doc: dict) -> None:
    if not await _write_row(doc.get("app") or "system", "turns", doc.get("turnId") or f"turn_{int(time.time() * 1000)}", doc):
        _push_memory(doc.get("app") or "system", "turns", doc)
