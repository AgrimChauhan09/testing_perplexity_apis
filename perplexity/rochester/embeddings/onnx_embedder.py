"""ONNX feature-extraction embedder: Python port of the Transformers.js pipeline the JS code uses
(pipeline/src/rag/transformersShared.js + embeddings/xenova.js + server/rag/rochesterEmbedding.js).

It loads the SAME Xenova ONNX weights from the same .hf_cache folder, tokenizes with the same
tokenizer.json (padding + truncation at model_max_length) and pools the same way, so the query
vectors match the ones the Milvus collection was ingested with. Do not swap this for
sentence-transformers: other weights give other vectors and recall drops.

  Milvus (v2):     Xenova/bge-small-en-v1.5, dtype q8 → onnx/model_quantized.onnx, CLS pooling,
                   query prefix "Represent this sentence for searching relevant passages: "
  Site index etc.: Xenova/all-MiniLM-L6-v2, no dtype → onnx/model.onnx, mean pooling, no prefix
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Sequence

import httpx
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

from ..env import PERPLEXITY_ROOT, env_flag, load_env

load_env()
log = logging.getLogger("rochester.embeddings")

BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: "

# Transformers.js dtype → ONNX file suffix (onnx/model{suffix}.onnx).
_DTYPE_SUFFIX = {
    "": "",
    "fp32": "",
    "fp16": "_fp16",
    "q8": "_quantized",
    "int8": "_int8",
    "uint8": "_uint8",
    "q4": "_q4",
    "q4f16": "_q4f16",
    "bnb4": "_bnb4",
}


def resolve_hf_cache_dir() -> Path:
    """RAG_HF_CACHE_DIR, else perplexity/.hf_cache (same default as transformersShared.js)."""
    raw = os.environ.get("RAG_HF_CACHE_DIR", "").strip()
    if raw:
        p = Path(raw)
        return p if p.is_absolute() else (PERPLEXITY_ROOT / raw.removeprefix("./")).resolve()
    return PERPLEXITY_ROOT / ".hf_cache"


def embedding_model_profile(model: str) -> tuple[str, str]:
    """(pooling, query_prefix) per model family; RAG_EMBEDDING_POOLING / _QUERY_PREFIX override."""
    is_bge = bool(re.search(r"/bge-(?!m3)", model, re.I) or re.match(r"bge-(?!m3)", model, re.I))
    pooling = (os.environ.get("RAG_EMBEDDING_POOLING") or ("cls" if is_bge else "mean")).strip().lower()
    prefix_env = os.environ.get("RAG_EMBEDDING_QUERY_PREFIX")
    query_prefix = prefix_env if prefix_env is not None else (BGE_QUERY_PREFIX if is_bge else "")
    return pooling, query_prefix


def _low_mem() -> bool:
    return os.environ.get("RENDER") == "true" or env_flag("LOW_MEM_ORT")


def _download(model_id: str, rel: str, dest: Path) -> None:
    """Fetch a missing model file from the Hugging Face hub (Transformers.js does the same)."""
    host = os.environ.get("HF_ENDPOINT", "https://huggingface.co").rstrip("/")
    url = f"{host}/{model_id}/resolve/main/{rel}"
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    log.info("downloading %s", url)
    with httpx.stream("GET", url, follow_redirects=True, timeout=300) as r:
        r.raise_for_status()
        with open(tmp, "wb") as f:
            for chunk in r.iter_bytes(1 << 20):
                f.write(chunk)
    tmp.replace(dest)


@dataclass
class _Model:
    session: ort.InferenceSession
    tokenizer: Tokenizer
    input_names: set[str]
    max_length: int


class OnnxEmbedder:
    """Lazy, thread-safe, process-wide singleton per (model, dtype)."""

    def __init__(self, model: str, *, dtype: str | None = None, dimension: int = 384,
                 batch_size: int = 16, intra_threads: int | None = None):
        self.model = model
        self.dtype = (dtype or "").strip().lower() or None
        self.dimension = dimension
        self.batch_size = max(1, batch_size)
        self.pooling, self.query_prefix = embedding_model_profile(model)
        self._intra_threads = intra_threads
        self._lock = threading.Lock()
        self._m: _Model | None = None
        self._pad_id = 0

    # ---- loading ------------------------------------------------------------------------
    def _file(self, rel: str) -> Path:
        p = resolve_hf_cache_dir() / self.model / rel
        if not p.exists():
            _download(self.model, rel, p)
        return p

    def _load(self) -> _Model:
        if self._m is not None:
            return self._m
        with self._lock:
            if self._m is not None:
                return self._m
            suffix = _DTYPE_SUFFIX.get(self.dtype or "", None)
            if suffix is None:
                raise ValueError(f"unsupported embedding dtype {self.dtype!r}")
            onnx_path = self._file(f"onnx/model{suffix}.onnx")
            tok_path = self._file("tokenizer.json")
            cfg_path = self._file("tokenizer_config.json")

            so = ort.SessionOptions()
            if _low_mem():
                so.intra_op_num_threads = 1
                so.inter_op_num_threads = 1
                so.enable_cpu_mem_arena = False
                so.enable_mem_pattern = False
            elif self._intra_threads:
                so.intra_op_num_threads = self._intra_threads
            session = ort.InferenceSession(str(onnx_path), sess_options=so, providers=["CPUExecutionProvider"])

            tok = Tokenizer.from_file(str(tok_path))
            try:
                max_len = int(json.loads(cfg_path.read_text(encoding="utf-8")).get("model_max_length") or 512)
            except (ValueError, OSError):
                max_len = 512
            max_len = min(max_len, 512)
            # Transformers.js truncates AFTER adding special tokens with a plain cut (the final
            # [SEP] is dropped on long inputs), then pads. HF tokenizers' own truncation keeps [SEP]
            # and gives other vectors, so truncation and padding are done by hand in _run.
            tok.no_truncation()
            tok.no_padding()
            pad_id = tok.token_to_id("[PAD]")
            self._pad_id = 0 if pad_id is None else pad_id
            self._m = _Model(session, tok, {i.name for i in session.get_inputs()}, max_len)
            log.info("loaded %s (%s) pooling=%s", self.model, onnx_path.name, self.pooling)
            return self._m

    # ---- inference ----------------------------------------------------------------------
    def _run(self, texts: list[str]) -> np.ndarray:
        m = self._load()
        enc = m.tokenizer.encode_batch(texts)
        rows = [(e.ids[:m.max_length], e.type_ids[:m.max_length]) for e in enc]
        seq = max(len(r[0]) for r in rows)
        ids = np.full((len(rows), seq), self._pad_id, dtype=np.int64)
        types = np.zeros((len(rows), seq), dtype=np.int64)
        mask = np.zeros((len(rows), seq), dtype=np.int64)
        for i, (row_ids, row_types) in enumerate(rows):
            ids[i, :len(row_ids)] = row_ids
            types[i, :len(row_types)] = row_types
            mask[i, :len(row_ids)] = 1
        feeds = {"input_ids": ids, "attention_mask": mask}
        if "token_type_ids" in m.input_names:
            feeds["token_type_ids"] = types
        hidden = m.session.run(None, feeds)[0]  # [batch, seq, dim]
        if self.pooling == "cls":
            pooled = hidden[:, 0, :]
        elif self.pooling == "mean":
            w = mask[..., None].astype(hidden.dtype)
            pooled = (hidden * w).sum(axis=1) / np.clip(w.sum(axis=1), 1e-9, None)
        else:
            raise ValueError(f"unsupported pooling {self.pooling!r}")
        norms = np.linalg.norm(pooled, axis=1, keepdims=True)
        pooled = pooled / np.clip(norms, 1e-12, None)
        if self.dimension and pooled.shape[1] != self.dimension:
            raise RuntimeError(f"[embedder] expected {self.dimension} dims, got {pooled.shape[1]}")
        return pooled.astype(np.float32)

    def embed_documents_sync(self, texts: Sequence[str]) -> list[list[float]]:
        out: list[list[float]] = []
        clean = [str(t or "").strip() or "empty" for t in texts]
        for i in range(0, len(clean), self.batch_size):
            out.extend(self._run(clean[i:i + self.batch_size]).tolist())
        return out

    def embed_query_sync(self, text: str) -> list[float]:
        return self.embed_documents_sync([f"{self.query_prefix}{text or ''}"])[0]

    async def embed_documents(self, texts: Sequence[str]) -> list[list[float]]:
        return await asyncio.to_thread(self.embed_documents_sync, list(texts))

    async def embed_query(self, text: str) -> list[float]:
        return await asyncio.to_thread(self.embed_query_sync, text)

    def tokenizer(self) -> Tokenizer:
        return self._load().tokenizer


_SHARED: dict[tuple[str, str | None], OnnxEmbedder] = {}
_SHARED_LOCK = threading.Lock()


def get_embedder(model: str, dtype: str | None = None, dimension: int = 384) -> OnnxEmbedder:
    key = (model, (dtype or "").lower() or None)
    with _SHARED_LOCK:
        if key not in _SHARED:
            _SHARED[key] = OnnxEmbedder(model, dtype=dtype, dimension=dimension)
        return _SHARED[key]


# ---- v2 (Milvus) embedder: port of pipeline/src/rag/v2/config.js ----------------------
def v2_embedding_model() -> str:
    return (os.environ.get("MILVUS_EMBEDDING_MODEL") or "Xenova/bge-small-en-v1.5").strip()


def v2_embedding_dtype() -> str:
    return (os.environ.get("MILVUS_EMBEDDING_DTYPE") or "q8").strip().lower()


def v2_embedding_dimension() -> int:
    return int(float(os.environ.get("MILVUS_EMBEDDING_DIMENSION") or 384))


def v2_embedding_label() -> str:
    return f"{v2_embedding_model()}:{v2_embedding_dtype()}"


def milvus_embedder() -> OnnxEmbedder:
    """The embedder for Milvus queries AND ingest: identical model + dtype on both sides."""
    return get_embedder(v2_embedding_model(), v2_embedding_dtype(), v2_embedding_dimension())


# ---- Rochester MiniLM (server/rag/rochesterEmbedding.js) -------------------------------
def rochester_minilm() -> OnnxEmbedder:
    model = os.environ.get("RAG_EMBEDDING_MODEL") or "Xenova/all-MiniLM-L6-v2"
    emb = get_embedder(model, None, 384)
    # rochesterEmbedding.js calls the pipeline directly: mean pooling, no query prefix.
    emb.pooling, emb.query_prefix = "mean", ""
    return emb


async def get_embedding(text: str) -> list[float]:
    """Port of rochesterEmbedding.getEmbedding: MiniLM 384-d, mean-pooled, normalised."""
    safe = (text or "").strip() or "empty query"
    vec = (await rochester_minilm().embed_documents([safe]))[0]
    if len(vec) != 384:
        raise RuntimeError(f"[Rochester embedding] expected 384 dimensions, got {len(vec)}")
    return vec
