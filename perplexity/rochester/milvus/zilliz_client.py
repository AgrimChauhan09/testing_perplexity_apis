"""Minimal Zilliz Cloud / Milvus REST v2 client (port of pipeline/src/rag/milvus/zillizClient.js).

Every target (Rochester included) is one collection on the Advanced Energy serverless cluster:
  Public_Endpoint_Adavanced_Energy / Token_Adavanced_Energy (spelling as in perplexity/.env).
"""
from __future__ import annotations

import asyncio
import json
import os
import random
import re
from dataclasses import dataclass, field
from typing import Any, Mapping

import httpx

from ..env import load_env

load_env()

AE_DEFAULT_COLLECTION = "ae_datasheet_chunks_v2"
MILLER_DEFAULT_COLLECTION = "miller_datasheets_chunks"
SEI_DEFAULT_COLLECTION = "sei_datasheets_chunks"
LITTELFUSE_DEFAULT_COLLECTION = "littelfuse_datasheets_chunks"
ROCHESTER_DEFAULT_COLLECTION = "rochester_datasheet_chunks_extra_v2"
ROCHESTER_EXTRA_DEFAULT_COLLECTION = ROCHESTER_DEFAULT_COLLECTION


@dataclass
class MilvusConfig:
    target: str
    endpoint: str
    token: str
    collection: str
    collections: list[str] = field(default_factory=list)
    cluster_id: str | None = None
    region: str | None = None


def _s(env: Mapping[str, str], *keys: str) -> str:
    for k in keys:
        v = env.get(k)
        if v:
            return str(v)
    return ""


def _split_unique(raw: str) -> list[str]:
    out: list[str] = []
    for s in str(raw or "").split(","):
        s = s.strip()
        if s and s not in out:
            out.append(s)
    return out


def _ae_cluster_endpoint(env: Mapping[str, str], override_key: str = "") -> str:
    cluster_id = _s(env, "Cluster_ID_Adavanced_Energy").strip()
    region = _s(env, "Region_ID_Adavanced_Energy").strip()
    from_cluster = f"https://{cluster_id}.serverless.{region}.cloud.zilliz.com" if cluster_id and region else ""
    keys = [k for k in (override_key, "Public_Endpoint_Adavanced_Energy", "Public_Endpoint_Advanced_Energy") if k]
    return (_s(env, *keys) or from_cluster).strip().rstrip("/")


def load_ae_milvus_config(env: Mapping[str, str] | None = None) -> MilvusConfig:
    env = os.environ if env is None else env
    endpoint = _ae_cluster_endpoint(env, "AE_MILVUS_URI")
    token = _s(env, "AE_MILVUS_TOKEN", "Token_Adavanced_Energy", "Token_Advanced_Energy").strip()
    collection = (_s(env, "AE_MILVUS_COLLECTION") or AE_DEFAULT_COLLECTION).strip()
    collections = _split_unique(_s(env, "AE_MILVUS_SEARCH_COLLECTIONS") or collection)
    if not endpoint or not token:
        raise RuntimeError(
            "Advanced Energy Milvus credentials missing: set Public_Endpoint_Adavanced_Energy and "
            "Token_Adavanced_Energy (or AE_MILVUS_URI / AE_MILVUS_TOKEN)."
        )
    return MilvusConfig("ae", endpoint, token, collection, collections,
                        env.get("Cluster_ID_Adavanced_Energy") or None, env.get("Region_ID_Adavanced_Energy") or None)


def _load_ae_cluster_manufacturer_config(env: Mapping[str, str], *, target: str, prefix: str,
                                         default_collection: str, label: str) -> MilvusConfig:
    endpoint = _ae_cluster_endpoint(env, f"{prefix}_MILVUS_URI")
    token = _s(env, f"{prefix}_MILVUS_TOKEN", "Token_Adavanced_Energy", "Token_Advanced_Energy").strip()
    collection = (_s(env, f"{prefix}_MILVUS_COLLECTION") or default_collection).strip()
    collections = _split_unique(_s(env, f"{prefix}_MILVUS_SEARCH_COLLECTIONS") or collection)
    if not endpoint or not token:
        raise RuntimeError(
            f"{label} Milvus credentials missing: set Public_Endpoint_Adavanced_Energy and "
            f"Token_Adavanced_Energy (or {prefix}_MILVUS_URI / {prefix}_MILVUS_TOKEN)."
        )
    return MilvusConfig(target, endpoint, token, collection, collections,
                        _s(env, "Cluster_ID_Adavanced_Energy").strip() or None,
                        _s(env, "Region_ID_Adavanced_Energy").strip() or None)


def load_miller_milvus_config(env=None) -> MilvusConfig:
    return _load_ae_cluster_manufacturer_config(os.environ if env is None else env, target="miller", prefix="MILLER",
                                                default_collection=MILLER_DEFAULT_COLLECTION, label="Miller")


def load_sei_milvus_config(env=None) -> MilvusConfig:
    return _load_ae_cluster_manufacturer_config(os.environ if env is None else env, target="sei", prefix="SEI",
                                                default_collection=SEI_DEFAULT_COLLECTION, label="SEI")


def load_littelfuse_milvus_config(env=None) -> MilvusConfig:
    return _load_ae_cluster_manufacturer_config(os.environ if env is None else env, target="littelfuse",
                                                prefix="LITTELFUSE", default_collection=LITTELFUSE_DEFAULT_COLLECTION,
                                                label="Littelfuse")


def load_rochester_milvus_config(env=None) -> MilvusConfig:
    env = dict(os.environ if env is None else env)
    # Older .env files name the overrides ROCHESTER_EXTRA_MILVUS_*; they still work.
    for k in ("URI", "TOKEN", "COLLECTION", "SEARCH_COLLECTIONS"):
        env[f"ROCHESTER_MILVUS_{k}"] = env.get(f"ROCHESTER_MILVUS_{k}") or env.get(f"ROCHESTER_EXTRA_MILVUS_{k}") or ""
    return _load_ae_cluster_manufacturer_config(env, target="rochester", prefix="ROCHESTER",
                                                default_collection=ROCHESTER_DEFAULT_COLLECTION, label="Rochester")


def load_rochester_legacy_milvus_config(env=None) -> MilvusConfig:
    env = os.environ if env is None else env
    endpoint = _s(env, "MILVUS_URI", "Public_Endpoint").strip().rstrip("/")
    token = _s(env, "MILVUS_TOKEN", "Token").strip()
    collection = (_s(env, "MILVUS_COLLECTION") or "datasheet_chunks_all_v2").strip()
    collections = _split_unique(_s(env, "MILVUS_SEARCH_COLLECTIONS") or f"{collection},datasheet_chunks_v2")
    if not endpoint or not token:
        raise RuntimeError("Legacy Rochester Milvus credentials missing: set Public_Endpoint and Token "
                           "(or MILVUS_URI / MILVUS_TOKEN).")
    return MilvusConfig("rochester_legacy", endpoint, token, collection, collections,
                        env.get("Cluster_ID") or None, env.get("Region_ID") or None)


def load_milvus_config(env=None, *, target: str | None = None) -> MilvusConfig:
    t = str(target or "").lower()
    if t == "ae":
        return load_ae_milvus_config(env)
    if t == "miller":
        return load_miller_milvus_config(env)
    if t == "sei":
        return load_sei_milvus_config(env)
    if t == "littelfuse":
        return load_littelfuse_milvus_config(env)
    if t == "rochester_legacy":
        return load_rochester_legacy_milvus_config(env)
    return load_rochester_milvus_config(env)


JSON_FIELDS = {"related_products"}


def normalize_milvus_row(row: Mapping[str, Any] | None) -> dict[str, Any]:
    """Zilliz REST returns Array fields in protobuf shape ({Data: {StringData: {data: [...]}}})
    and JSON fields as strings: normalise to plain lists / dicts."""
    out: dict[str, Any] = {}
    for k, v in (row or {}).items():
        if isinstance(v, dict) and isinstance(v.get("Data"), dict):
            inner = next(iter(v["Data"].values()), None)
            data = inner.get("data") if isinstance(inner, dict) else None
            out[k] = data if isinstance(data, list) else []
        elif k in JSON_FIELDS and isinstance(v, str):
            try:
                out[k] = json.loads(v)
            except ValueError:
                out[k] = v
        else:
            out[k] = v
    return out


_RETRY_MSG = re.compile(r"timeout|rate limit|too many|unavailable|busy|retry")
_TRANSIENT = re.compile(r"fetch failed|ECONNRESET|ETIMEDOUT|socket|connect", re.I)


def _retryable(status: int, body: Any) -> bool:
    if status == 429 or status >= 500:
        return True
    msg = str((body or {}).get("message") or "").lower() if isinstance(body, dict) else ""
    return bool(_RETRY_MSG.search(msg))


class MilvusError(RuntimeError):
    def __init__(self, message: str, body: Any = None, status: int = 0):
        super().__init__(message)
        self.body = body
        self.status = status


class ZillizClient:
    """Async REST v2 client. One shared httpx.AsyncClient per instance (connection pooling)."""

    def __init__(self, cfg: MilvusConfig | None = None):
        self.cfg = cfg or load_milvus_config()
        self.headers = {
            "Authorization": f"Bearer {self.cfg.token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        self._client: httpx.AsyncClient | None = None

    def _http(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(headers=self.headers, limits=httpx.Limits(max_connections=32))
        return self._client

    async def aclose(self) -> None:
        if self._client is not None:
            await self._client.aclose()

    async def _first_response(self, pathname: str, body: dict, timeout_s: float):
        """Reads (search / query) are hedged: serverless latency spikes hit single requests (one takes 30-60 s while the same
        request sent again returns in 0.3 s), so a read still open after ROCHESTER_MILVUS_HEDGE_S is sent once more and the
        first answer wins. Writes are never duplicated."""
        call = lambda: self._http().post(f"{self.cfg.endpoint}{pathname}", json=body, timeout=timeout_s)  # noqa: E731
        hedge_s = float(os.environ.get("ROCHESTER_MILVUS_HEDGE_S") or 3)
        if hedge_s <= 0 or not pathname.endswith(("/search", "/query", "/hybrid_search")):
            return await call()
        first = asyncio.ensure_future(call())
        done, _ = await asyncio.wait({first}, timeout=hedge_s)
        if done:
            return first.result()
        tasks = {first, asyncio.ensure_future(call())}
        while tasks:
            done, tasks = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for t in done:
                if not t.exception():
                    for other in tasks:
                        other.cancel()
                    return t.result()
                err = t.exception()
        raise err

    async def post(self, pathname: str, body: dict, *, retries: int = 5, timeout_s: float = 60.0) -> dict:
        last_err: Exception | None = None
        for attempt in range(retries + 1):
            try:
                res = await self._first_response(pathname, body, timeout_s)
                try:
                    data = res.json()
                except ValueError:
                    data = {}
                code = data.get("code") if isinstance(data, dict) else None
                if res.is_success and code in (0, 200, None):
                    return data
                last_err = MilvusError(
                    f"{pathname} → HTTP {res.status_code} code={code} {data.get('message', '') if isinstance(data, dict) else ''}".strip(),
                    body=data, status=res.status_code,
                )
                if not _retryable(res.status_code, data) or attempt == retries:
                    raise last_err
            except MilvusError:
                raise
            except (httpx.TimeoutException, httpx.TransportError) as err:
                last_err = err
                if attempt == retries:
                    raise
            except Exception as err:  # noqa: BLE001 — mirror JS: non-transient errors propagate
                if not _TRANSIENT.search(str(err)) or attempt == retries:
                    raise
                last_err = err
            await asyncio.sleep(min(30.0, 1.0 * 2 ** attempt) + random.random() * 0.5)
        raise last_err or MilvusError(f"{pathname} failed")

    async def list_collections(self) -> list:
        return (await self.post("/v2/vectordb/collections/list", {})).get("data") or []

    async def has_collection(self, name: str) -> bool:
        r = await self.post("/v2/vectordb/collections/has", {"collectionName": name})
        return bool((r.get("data") or {}).get("has"))

    async def describe_collection(self, name: str) -> dict:
        return (await self.post("/v2/vectordb/collections/describe", {"collectionName": name})).get("data")

    async def create_collection(self, body: dict) -> dict:
        return await self.post("/v2/vectordb/collections/create", body, timeout_s=120)

    async def drop_collection(self, name: str) -> dict:
        return await self.post("/v2/vectordb/collections/drop", {"collectionName": name}, timeout_s=120)

    async def load_collection(self, name: str) -> dict:
        return await self.post("/v2/vectordb/collections/load", {"collectionName": name}, timeout_s=120)

    async def get_load_state(self, name: str) -> dict:
        return (await self.post("/v2/vectordb/collections/get_load_state", {"collectionName": name})).get("data")

    async def insert(self, collection_name: str, data: list[dict]) -> dict:
        return await self.post("/v2/vectordb/entities/insert", {"collectionName": collection_name, "data": data},
                               timeout_s=120)

    async def delete_where(self, collection_name: str, filter_expr: str) -> dict:
        return await self.post("/v2/vectordb/entities/delete", {"collectionName": collection_name, "filter": filter_expr})

    async def query(self, collection_name: str, filter_expr: str, output_fields: list[str] | None = None,
                    limit: int = 100) -> list[dict]:
        r = await self.post("/v2/vectordb/entities/query", {
            "collectionName": collection_name,
            "filter": filter_expr,
            "outputFields": output_fields or ["chunk_id"],
            "limit": limit,
        })
        return [normalize_milvus_row(x) for x in (r.get("data") or [])]

    async def search(self, body: dict) -> list[dict]:
        r = await self.post("/v2/vectordb/entities/search", body)
        return [normalize_milvus_row(x) for x in (r.get("data") or [])]

    async def hybrid_search(self, body: dict) -> list[dict]:
        r = await self.post("/v2/vectordb/entities/hybrid_search", body)
        return [normalize_milvus_row(x) for x in (r.get("data") or [])]

    async def stats(self, name: str) -> dict:
        return (await self.post("/v2/vectordb/collections/get_stats", {"collectionName": name})).get("data")
