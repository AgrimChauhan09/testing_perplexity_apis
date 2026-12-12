"""LangChain retriever over the Rochester Milvus hybrid search (dense + BM25, RRF, verified-datasheet scoping)."""
from __future__ import annotations

import asyncio
from typing import Any

from langchain_core.callbacks import AsyncCallbackManagerForRetrieverRun, CallbackManagerForRetrieverRun
from langchain_core.documents import Document
from langchain_core.retrievers import BaseRetriever

from ..rag.milvus_rag import search_datasheet_rag_milvus


def hit_to_document(hit: dict) -> Document:
    meta = {k: v for k, v in (hit.get("metadata") or {}).items() if v is not None}
    meta.update({k: hit[k] for k in ("chunkId", "page", "section", "datasheet", "documentId", "product", "similarity") if hit.get(k) is not None})
    return Document(page_content=hit.get("text") or "", metadata=meta, id=str(hit.get("chunkId")) if hit.get("chunkId") is not None else None)


class RochesterDatasheetRetriever(BaseRetriever):
    """invoke(query) → Documents. Pass the part / history via `options` (same keys as searchDatasheetRagMilvus)."""

    top_k: int = 8
    options: dict[str, Any] = {}

    async def _aget_relevant_documents(self, query: str, *, run_manager: AsyncCallbackManagerForRetrieverRun) -> list[Document]:
        out = await search_datasheet_rag_milvus(query, self.top_k, dict(self.options))
        return [hit_to_document(h) for h in out["results"]]

    def _get_relevant_documents(self, query: str, *, run_manager: CallbackManagerForRetrieverRun) -> list[Document]:
        out = asyncio.run(search_datasheet_rag_milvus(query, self.top_k, dict(self.options)))
        return [hit_to_document(h) for h in out["results"]]
