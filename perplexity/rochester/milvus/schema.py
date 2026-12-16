"""Typed Milvus schema for datasheet chunks v2 (port of pipeline/src/rag/milvus/schema.js)."""
from __future__ import annotations

from typing import Any

SCHEMA_VERSION = 1

FIELD_LIMITS = {
    "text": 12000,
    "mpns": {"capacity": 256, "length": 64},
    "chunk_mpns": {"capacity": 64, "length": 64},
    "source_file_ids": {"capacity": 16, "length": 128},
}


def _varchar(name: str, max_length: int, **extra) -> dict:
    return {"fieldName": name, "dataType": "VarChar", "elementTypeParams": {"max_length": max_length, **extra}}


def _int32(name: str) -> dict:
    return {"fieldName": name, "dataType": "Int32"}


def _varchar_array(name: str, cap: int, length: int) -> dict:
    return {"fieldName": name, "dataType": "Array", "elementDataType": "VarChar",
            "elementTypeParams": {"max_capacity": cap, "max_length": length}}


def collection_schema(dim: int) -> dict:
    return {
        "autoId": False,
        "enableDynamicField": False,
        "fields": [
            {"fieldName": "chunk_id", "dataType": "VarChar", "isPrimary": True, "elementTypeParams": {"max_length": 64}},
            _varchar("document_id", 64),
            _varchar_array("source_file_ids", FIELD_LIMITS["source_file_ids"]["capacity"], FIELD_LIMITS["source_file_ids"]["length"]),
            _varchar("profile", 32),
            _varchar("manufacturer", 128),
            _varchar("manufacturer_key", 64),
            _varchar("product_name", 128),
            _varchar("product_generic", 128),
            {"fieldName": "related_products", "dataType": "JSON"},
            _varchar_array("mpns", FIELD_LIMITS["mpns"]["capacity"], FIELD_LIMITS["mpns"]["length"]),
            _varchar_array("chunk_mpns", FIELD_LIMITS["chunk_mpns"]["capacity"], FIELD_LIMITS["chunk_mpns"]["length"]),
            _varchar("document_parts", 4096),
            _varchar("section", 512),
            _varchar("section_path", 1024),
            _varchar("content_type", 32),
            _int32("page"),
            _int32("page_end"),
            _int32("chunk_index"),
            _int32("page_count"),
            {"fieldName": "is_table", "dataType": "Bool"},
            _varchar("extraction_method", 32),
            _varchar("datasheet_url", 2048),
            _varchar("product_url", 2048),
            _int32("token_count"),
            _varchar("content_hash", 64),
            _varchar("pipeline_version", 32),
            _varchar("embedding_model", 128),
            _varchar("text", FIELD_LIMITS["text"], enable_analyzer=True, enable_match=True),
            {"fieldName": "dense", "dataType": "FloatVector", "elementTypeParams": {"dim": dim}},
            {"fieldName": "sparse", "dataType": "SparseFloatVector"},
        ],
        "functions": [{"name": "text_bm25", "type": "BM25", "inputFieldNames": ["text"],
                       "outputFieldNames": ["sparse"], "params": {}}],
    }


def index_params() -> list[dict]:
    return [
        {"fieldName": "dense", "indexName": "dense_idx", "metricType": "COSINE", "params": {"index_type": "AUTOINDEX"}},
        {"fieldName": "sparse", "indexName": "sparse_idx", "metricType": "BM25", "params": {"index_type": "AUTOINDEX"}},
        {"fieldName": "document_id", "indexName": "document_id_idx", "params": {"index_type": "AUTOINDEX"}},
        {"fieldName": "mpns", "indexName": "mpns_idx", "params": {"index_type": "AUTOINDEX"}},
        {"fieldName": "manufacturer_key", "indexName": "manufacturer_key_idx", "params": {"index_type": "AUTOINDEX"}},
        {"fieldName": "content_type", "indexName": "content_type_idx", "params": {"index_type": "AUTOINDEX"}},
    ]


def clip(s: Any, n: int) -> str:
    """VarChar max_length is in UTF-8 bytes; shrink until it fits (same loop as JS)."""
    v = "" if s is None else str(s)
    out = v[:n] if len(v) > n else v
    while len(out.encode("utf-8")) > n:
        out = out[: int(len(out) * 0.95)]
    return out


def clip_array(arr, cap: int, length: int) -> list[str]:
    seen: list[str] = []
    for x in arr or []:
        c = clip(x, length)
        if c and c not in seen:
            seen.append(c)
    return seen[:cap]


def _i32(v: Any) -> int:
    """JS `x | 0`: truncate toward zero, 0 for non-numbers."""
    try:
        return int(float(v)) if v is not None else 0
    except (TypeError, ValueError):
        return 0


def chunk_to_row(c: dict, dense: list[float], embedding_model: str) -> dict:
    fl = FIELD_LIMITS
    rp = c.get("related_products")
    return {
        "chunk_id": c.get("chunk_id"),
        "document_id": c.get("document_id"),
        "source_file_ids": clip_array(c.get("source_file_ids"), fl["source_file_ids"]["capacity"], fl["source_file_ids"]["length"]),
        "profile": clip(c.get("profile"), 32),
        "manufacturer": clip(c.get("manufacturer"), 128),
        "manufacturer_key": clip(c.get("manufacturer_key"), 64),
        "product_name": clip(c.get("product_name"), 128),
        "product_generic": clip(c.get("product_generic"), 128),
        "related_products": rp[:200] if isinstance(rp, list) else [],
        "mpns": clip_array(c.get("mpns"), fl["mpns"]["capacity"], fl["mpns"]["length"]),
        "chunk_mpns": clip_array(c.get("chunk_mpns"), fl["chunk_mpns"]["capacity"], fl["chunk_mpns"]["length"]),
        "document_parts": clip(c.get("document_parts"), 4096),
        "section": clip(c.get("section"), 512),
        "section_path": clip(c.get("section_path"), 1024),
        "content_type": clip(c.get("content_type"), 32),
        "page": _i32(c.get("page")),
        "page_end": _i32(c.get("page_end")),
        "chunk_index": _i32(c.get("chunk_index")),
        "page_count": _i32(c.get("page_count")),
        "is_table": bool(c.get("is_table")),
        "extraction_method": clip(c.get("extraction_method"), 32),
        "datasheet_url": clip(c.get("datasheet_url"), 2048),
        "product_url": clip(c.get("product_url"), 2048),
        "token_count": _i32(c.get("token_count")),
        "content_hash": c.get("content_hash"),
        "pipeline_version": clip(c.get("pipeline_version"), 32),
        "embedding_model": clip(embedding_model, 128),
        "text": clip(c.get("text"), fl["text"]),
        "dense": dense,
    }


def expr_string(v: Any) -> str:
    """Escape a value for a Milvus boolean-expression string literal."""
    return '"' + str(v).replace("\\", "\\\\").replace('"', '\\"') + '"'
