"""LangChain Embeddings over the same ONNX bge-small model used at ingest (vectors must match Milvus)."""
from __future__ import annotations

from langchain_core.embeddings import Embeddings

from ..embeddings.onnx_embedder import OnnxEmbedder, milvus_embedder


class RochesterEmbeddings(Embeddings):
    def __init__(self, embedder: OnnxEmbedder | None = None):
        self._e = embedder or milvus_embedder()

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        return self._e.embed_documents_sync(texts)

    def embed_query(self, text: str) -> list[float]:
        return self._e.embed_query_sync(text)

    async def aembed_documents(self, texts: list[str]) -> list[list[float]]:
        return await self._e.embed_documents(texts)

    async def aembed_query(self, text: str) -> list[float]:
        return await self._e.embed_query(text)
