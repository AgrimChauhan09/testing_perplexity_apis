from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Any

import numpy as np
from sentence_transformers import SentenceTransformer, util

from .config import ComparisonConfig, load_config
from .text_preprocessor import normalize_answer_text, split_into_chunks


class Verdict(str, Enum):
    PASS = "PASS"
    FAIL = "FAIL"


@dataclass(frozen=True)
class ComparisonResult:
    similarity_score: float
    verdict: Verdict
    threshold: float
    answer_a_chunks: int
    answer_b_chunks: int
    model_name: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "similarity_score": round(self.similarity_score, 2),
            "result": self.verdict.value,
            "threshold": self.threshold,
            "answer_a_chunks": self.answer_a_chunks,
            "answer_b_chunks": self.answer_b_chunks,
            "model_name": self.model_name,
        }


class SemanticComparator:
    """Compare two answers by embedding meaning, not exact text overlap."""

    def __init__(self, config: ComparisonConfig | None = None) -> None:
        self.config = config or load_config()
        self._model: SentenceTransformer | None = None
        if not self.config.lazy_load:
            self._ensure_model()

    def _ensure_model(self) -> SentenceTransformer:
        if self._model is None:
            self._model = SentenceTransformer(self.config.model_name)
        return self._model

    def compare(self, answer_a: str, answer_b: str, threshold: float | None = None) -> ComparisonResult:
        effective_threshold = self.config.threshold if threshold is None else threshold

        chunks_a = self._prepare_chunks(answer_a)
        chunks_b = self._prepare_chunks(answer_b)

        if not chunks_a and not chunks_b:
            score = 100.0
        elif not chunks_a or not chunks_b:
            score = 0.0
        else:
            score = self._semantic_similarity_percent(chunks_a, chunks_b)

        verdict = Verdict.PASS if score >= effective_threshold else Verdict.FAIL
        return ComparisonResult(
            similarity_score=score,
            verdict=verdict,
            threshold=effective_threshold,
            answer_a_chunks=len(chunks_a),
            answer_b_chunks=len(chunks_b),
            model_name=self.config.model_name,
        )

    def _prepare_chunks(self, answer: str) -> list[str]:
        if self.config.chunking_enabled:
            return split_into_chunks(
                answer,
                max_chunk_chars=self.config.max_chunk_chars,
                min_chunk_chars=self.config.min_chunk_chars,
                prefer_sentence_chunks=self.config.prefer_sentence_chunks,
            )
        normalized = normalize_answer_text(answer)
        return [normalized] if normalized else []

    def _semantic_similarity_percent(self, chunks_a: list[str], chunks_b: list[str]) -> float:
        model = self._ensure_model()
        embeddings_a = model.encode(chunks_a, convert_to_tensor=True, normalize_embeddings=True)
        embeddings_b = model.encode(chunks_b, convert_to_tensor=True, normalize_embeddings=True)

        similarity_matrix = util.cos_sim(embeddings_a, embeddings_b).cpu().numpy()
        # Reference coverage: how well Answer B reflects Answer A's meaning.
        reference_coverage = float(np.mean(np.max(similarity_matrix, axis=1)))
        # System coverage: how much of Answer B is supported by Answer A.
        system_coverage = float(np.mean(np.max(similarity_matrix, axis=0)))
        weighted = (0.75 * reference_coverage) + (0.25 * system_coverage)

        return max(0.0, min(100.0, weighted * 100.0))


def compare_answers(
    answer_a: str,
    answer_b: str,
    *,
    threshold: float | None = None,
    config: ComparisonConfig | None = None,
) -> ComparisonResult:
    """Compare Answer A (reference) with Answer B (system under test)."""
    comparator = SemanticComparator(config=config)
    return comparator.compare(answer_a, answer_b, threshold=threshold)
