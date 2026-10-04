from __future__ import annotations

from typing import Union

from .config import ComparisonConfig, load_config
from .llm_judge import JudgeResult, judge_answers
from .semantic_comparator import ComparisonResult, SemanticComparator, compare_answers as embedding_compare

ComparisonOutput = Union[JudgeResult, ComparisonResult]


def compare_answers(
    answer_a: str,
    answer_b: str,
    *,
    question: str = "",
    threshold: float | None = None,
    config: ComparisonConfig | None = None,
) -> ComparisonOutput:
    """Compare Answer A (reference) with Answer B (system under test)."""
    comparison_config = config or load_config()
    effective_threshold = comparison_config.threshold if threshold is None else threshold

    if comparison_config.method == "embedding":
        return embedding_compare(
            answer_a,
            answer_b,
            threshold=effective_threshold,
            config=comparison_config,
        )

    if not question.strip():
        raise ValueError("LLM judge comparison requires the original question.")

    return judge_answers(
        question,
        answer_a,
        answer_b,
        threshold=effective_threshold,
        model=comparison_config.judge_model,
        provider=comparison_config.judge_provider,
    )


__all__ = [
    "compare_answers",
    "SemanticComparator",
    "JudgeResult",
    "judge_answers",
    "ComparisonConfig",
    "load_config",
]
