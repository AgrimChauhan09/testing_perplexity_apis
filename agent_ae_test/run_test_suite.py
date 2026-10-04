#!/usr/bin/env python3
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from dotenv import load_dotenv

from answer_comparator.config import load_config
from test_runner.runner import run_test_suite

DEFAULT_EXCEL = Path(__file__).resolve().parent / "AE_POC_TestCases (1).xlsx"
DEFAULT_OUTPUT = Path(__file__).resolve().parent / "reports" / "test_results.xlsx"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Run AE POC test cases: Perplexity (Answer A) vs AE (Answer B), "
            "then LLM-as-judge context similarity (Perplexity or Groq)."
        )
    )
    parser.add_argument("--excel", type=Path, default=DEFAULT_EXCEL, help="Path to test cases Excel")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help="Report output (.xlsx or .csv)")
    parser.add_argument(
        "--segment",
        action="append",
        choices=["Medical", "Industrial", "Defense"],
        help="Run one segment only (repeatable)",
    )
    parser.add_argument("--limit", type=int, help="Run only first N questions")
    parser.add_argument("--threshold", type=float, help="Override PASS threshold (0-100)")
    parser.add_argument("--delay", type=float, default=1.0, help="Delay between test cases in seconds")
    parser.add_argument(
        "--method",
        choices=["llm_judge", "embedding"],
        help="Override comparison method (default: llm_judge from config)",
    )
    parser.add_argument("--dry-run", action="store_true", help="Load Excel only; do not call APIs")
    parser.add_argument(
        "--ae-url",
        help="Override AE base URL for this run (e.g. http://localhost:3001 for local prompt v2)",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    import os

    # Quieter Hugging Face / sentence-transformers startup in the terminal.
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

    load_dotenv()
    load_dotenv(Path(__file__).resolve().parent.parent / "perplexity-new" / "perplexity" / ".env")

    parser = build_parser()
    args = parser.parse_args(argv)

    if args.ae_url:
        os.environ["AE_BASE_URL"] = args.ae_url.strip().rstrip("/")
    if args.method:
        os.environ["ANSWER_COMPARE_METHOD"] = args.method

    config = load_config()

    def on_progress(index: int, total: int, case) -> None:
        print(f"\n[{index}/{total}] {case.segment} #{case.test_id}", flush=True)
        print(f"Q: {case.question[:120]}...", flush=True)

    results = run_test_suite(
        args.excel,
        output_path=None if args.dry_run else args.output,
        segments=args.segment,
        limit=args.limit,
        threshold=args.threshold,
        config=config,
        delay_seconds=args.delay,
        dry_run=args.dry_run,
        on_progress=on_progress,
    )

    if args.dry_run:
        print(f"Dry run loaded {len(results)} test case(s) from {args.excel}")
        for row in results:
            print(f"- {row.segment} #{row.test_id}: {row.question}")
        return 0

    passed = sum(1 for row in results if row.result == "PASS")
    failed = sum(1 for row in results if row.result == "FAIL")
    errors = sum(1 for row in results if row.result == "ERROR")

    print("")
    print(f"Finished {len(results)} case(s)")
    print(f"PASS: {passed} | FAIL: {failed} | ERROR: {errors}")
    print(f"Report: {args.output}")

    return 1 if failed or errors else 0


if __name__ == "__main__":
    sys.exit(main())
