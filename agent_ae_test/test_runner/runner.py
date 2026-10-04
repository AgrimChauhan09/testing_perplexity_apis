from __future__ import annotations

import sys
import time
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

import pandas as pd

from answer_comparator import compare_answers
from answer_comparator.config import ComparisonConfig, load_config
from clients.ae_client import fetch_ae_answer
from clients.perplexity_client import fetch_perplexity_answer

from .excel_loader import TestCase, load_test_cases


@dataclass
class TestRunResult:
    segment: str
    test_id: str
    persona: str
    question: str
    expected_topic: str
    answer_a: str
    answer_b: str
    similarity_score: float | None
    result: str
    threshold: float
    scoring_method: str
    judge_reason: str
    perplexity_ms: int | None
    ae_ms: int | None
    judge_ms: int | None
    error: str

    def to_row(self) -> dict:
        return asdict(self)


def _score_from_comparison(comparison) -> float:
    if hasattr(comparison, "context_similarity_score"):
        return float(comparison.context_similarity_score)
    return float(comparison.similarity_score)


def _verdict_from_comparison(comparison) -> str:
    return comparison.verdict.value


def _method_from_comparison(comparison, config: ComparisonConfig) -> str:
    if hasattr(comparison, "scoring_method"):
        return str(comparison.scoring_method)
    if config.method == "embedding":
        return "embedding_semantic"
    return config.method


def _reason_from_comparison(comparison) -> str:
    return str(getattr(comparison, "reason", "") or "")


def _safe_console(text: str) -> str:
    """Avoid Windows cp1252 console crashes on smart punctuation from LLM output."""
    encoding = getattr(sys.stdout, "encoding", None) or "utf-8"
    return text.encode(encoding, errors="replace").decode(encoding)


def _judge_ms_from_comparison(comparison) -> int | None:
    if hasattr(comparison, "response_time_ms"):
        return int(comparison.response_time_ms)
    return None


ProgressCallback = Callable[[int, int, TestCase], None]


def run_test_suite(
    excel_path: str | Path,
    *,
    output_path: str | Path | None = None,
    segments: list[str] | None = None,
    limit: int | None = None,
    threshold: float | None = None,
    config: ComparisonConfig | None = None,
    delay_seconds: float = 1.0,
    dry_run: bool = False,
    on_progress: ProgressCallback | None = None,
) -> list[TestRunResult]:
    cases = load_test_cases(excel_path, segments=segments)
    if limit is not None:
        cases = cases[:limit]

    if dry_run:
        return [
            TestRunResult(
                segment=case.segment,
                test_id=case.test_id,
                persona=case.persona,
                question=case.question,
                expected_topic=case.expected_topic,
                answer_a="",
                answer_b="",
                similarity_score=None,
                result="DRY_RUN",
                threshold=threshold or (config or load_config()).threshold,
                scoring_method="",
                judge_reason="",
                perplexity_ms=None,
                ae_ms=None,
                judge_ms=None,
                error="",
            )
            for case in cases
        ]

    comparison_config = config or load_config()
    effective_threshold = threshold if threshold is not None else comparison_config.threshold
    results: list[TestRunResult] = []
    total = len(cases)

    for index, case in enumerate(cases, start=1):
        if on_progress:
            on_progress(index, total, case)

        answer_a = ""
        answer_b = ""
        perplexity_ms = None
        ae_ms = None
        similarity_score = None
        verdict = "ERROR"
        scoring_method = comparison_config.method
        judge_reason = ""
        judge_ms = None
        error = ""

        try:
            print("  -> Perplexity reference (Answer A)...", flush=True)
            perplexity = fetch_perplexity_answer(case.question)
            answer_a = perplexity.text
            perplexity_ms = perplexity.response_time_ms
            print(f"  -> Answer A ready ({len(answer_a)} chars, {perplexity_ms} ms)", flush=True)

            print("  -> AE model (Answer B)...", flush=True)
            ae = fetch_ae_answer(case.question)
            answer_b = ae.text
            ae_ms = ae.response_time_ms
            print(f"  -> Answer B ready ({len(answer_b)} chars, {ae_ms} ms)", flush=True)

            label = (
                f"LLM judge ({comparison_config.judge_provider})"
                if comparison_config.method == "llm_judge"
                else "Embedding semantic"
            )
            print(f"  -> {label} comparison...", flush=True)
            comparison = compare_answers(
                answer_a,
                answer_b,
                question=case.question,
                threshold=effective_threshold,
                config=comparison_config,
            )
            similarity_score = _score_from_comparison(comparison)
            verdict = _verdict_from_comparison(comparison)
            scoring_method = _method_from_comparison(comparison, comparison_config)
            judge_reason = _reason_from_comparison(comparison)
            judge_ms = _judge_ms_from_comparison(comparison)
            print(
                f"  -> Score: {similarity_score:.2f}% | {verdict} (threshold {effective_threshold}%)",
                flush=True,
            )
            if judge_reason:
                print(f"  -> Reason: {_safe_console(judge_reason)}", flush=True)
        except Exception as exc:  # noqa: BLE001 - collect per-row failures for report
            error = str(exc)
            print(f"  -> ERROR: {error}", flush=True)

        results.append(
            TestRunResult(
                segment=case.segment,
                test_id=case.test_id,
                persona=case.persona,
                question=case.question,
                expected_topic=case.expected_topic,
                answer_a=answer_a,
                answer_b=answer_b,
                similarity_score=similarity_score,
                result=verdict,
                threshold=effective_threshold,
                scoring_method=scoring_method,
                judge_reason=judge_reason,
                perplexity_ms=perplexity_ms,
                ae_ms=ae_ms,
                judge_ms=judge_ms,
                error=error,
            )
        )

        if index < total and delay_seconds > 0:
            time.sleep(delay_seconds)

    if output_path:
        try:
            write_report(results, output_path)
        except PermissionError:
            fallback = Path(output_path).with_name(
                f"{Path(output_path).stem}_{datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S')}.xlsx"
            )
            write_report(results, fallback)
            print(
                f"\nCould not write {output_path} (file may be open in Excel). "
                f"Saved to: {fallback}",
                flush=True,
            )

    return results


def write_report(results: list[TestRunResult], output_path: str | Path) -> Path:
    path = Path(output_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    df = pd.DataFrame([row.to_row() for row in results])

    if path.suffix.lower() == ".csv":
        df.to_csv(path, index=False, encoding="utf-8-sig")
    else:
        summary = _build_summary(results)
        with pd.ExcelWriter(path, engine="openpyxl") as writer:
            df.to_excel(writer, sheet_name="Results", index=False)
            summary.to_excel(writer, sheet_name="Summary", index=False)

    return path


def _build_summary(results: list[TestRunResult]) -> pd.DataFrame:
    total = len(results)
    passed = sum(1 for row in results if row.result == "PASS")
    failed = sum(1 for row in results if row.result == "FAIL")
    errors = sum(1 for row in results if row.result == "ERROR")
    dry_run = sum(1 for row in results if row.result == "DRY_RUN")

    scores = [row.similarity_score for row in results if row.similarity_score is not None]
    avg_score = round(sum(scores) / len(scores), 2) if scores else None

    return pd.DataFrame(
        [
            {"metric": "generated_at_utc", "value": datetime.now(timezone.utc).isoformat()},
            {"metric": "total_cases", "value": total},
            {"metric": "pass", "value": passed},
            {"metric": "fail", "value": failed},
            {"metric": "error", "value": errors},
            {"metric": "dry_run", "value": dry_run},
            {"metric": "avg_context_similarity_score", "value": avg_score},
            {"metric": "scoring_method", "value": results[0].scoring_method if results else ""},
        ]
    )
