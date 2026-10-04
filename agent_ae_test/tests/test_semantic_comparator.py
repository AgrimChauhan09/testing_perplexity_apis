from __future__ import annotations

import pytest

from answer_comparator import compare_answers
from answer_comparator.config import ComparisonConfig
from answer_comparator.semantic_comparator import Verdict
from answer_comparator.text_preprocessor import normalize_answer_text, split_into_chunks

from .fixtures import (
    LCM300_INCOMPLETE,
    LCM300_REFERENCE,
    LCM300_SYSTEM_PARAPHRASE,
    MARKDOWN_REFERENCE,
    MARKDOWN_SYSTEM,
    UNRELATED_ANSWER,
)


@pytest.fixture(scope="module")
def config() -> ComparisonConfig:
    return ComparisonConfig.from_dict(
        {
            "threshold": 75.0,
            "model": {"name": "sentence-transformers/all-MiniLM-L6-v2", "lazy_load": True},
            "comparison": {
                "method": "embedding",
                "chunking_enabled": True,
                "prefer_sentence_chunks": True,
                "max_chunk_chars": 500,
                "min_chunk_chars": 40,
            },
            "judge": {"provider": "groq", "model": "llama-3.3-70b-versatile"},
        }
    )


class TestTextPreprocessor:
    def test_normalize_strips_markdown_but_keeps_meaning(self) -> None:
        text = "## Title\nThe **LCM300** is [great](https://example.com)."
        normalized = normalize_answer_text(text)
        assert "LCM300" in normalized
        assert "https://" not in normalized
        assert "**" not in normalized

    def test_split_into_chunks_respects_paragraphs(self) -> None:
        text = "First paragraph about power supplies.\n\nSecond paragraph about medical compliance."
        chunks = split_into_chunks(text, max_chunk_chars=200, min_chunk_chars=10)
        assert len(chunks) >= 1
        assert "power supplies" in chunks[0]


class TestSemanticComparator:
    def test_paraphrased_answers_pass(self, config: ComparisonConfig) -> None:
        result = compare_answers(LCM300_REFERENCE, LCM300_SYSTEM_PARAPHRASE, config=config)
        assert result.similarity_score >= 75.0
        assert result.verdict == Verdict.PASS

    def test_unrelated_answers_fail(self, config: ComparisonConfig) -> None:
        result = compare_answers(LCM300_REFERENCE, UNRELATED_ANSWER, config=config)
        assert result.similarity_score < 75.0
        assert result.verdict == Verdict.FAIL

    def test_incomplete_answer_fails_at_default_threshold(self, config: ComparisonConfig) -> None:
        result = compare_answers(LCM300_REFERENCE, LCM300_INCOMPLETE, config=config)
        assert result.verdict == Verdict.FAIL

    def test_markdown_vs_plain_text_still_aligns(self, config: ComparisonConfig) -> None:
        result = compare_answers(MARKDOWN_REFERENCE, MARKDOWN_SYSTEM, config=config)
        assert result.similarity_score >= 70.0

    def test_identical_normalized_answers_score_near_100(self, config: ComparisonConfig) -> None:
        result = compare_answers(LCM300_REFERENCE, LCM300_REFERENCE, config=config)
        assert result.similarity_score >= 95.0
        assert result.verdict == Verdict.PASS

    def test_custom_threshold_overrides_config(self, config: ComparisonConfig) -> None:
        result = compare_answers(
            LCM300_REFERENCE,
            LCM300_SYSTEM_PARAPHRASE,
            threshold=95.0,
            config=config,
        )
        assert result.threshold == 95.0

    def test_result_serializes_to_dict(self, config: ComparisonConfig) -> None:
        result = compare_answers(LCM300_REFERENCE, LCM300_SYSTEM_PARAPHRASE, config=config)
        payload = result.to_dict()
        assert payload["result"] in {"PASS", "FAIL"}
        assert 0.0 <= payload["similarity_score"] <= 100.0
        assert "threshold" in payload
