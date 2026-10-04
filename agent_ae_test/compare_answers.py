#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from dotenv import load_dotenv

from answer_comparator import compare_answers
from answer_comparator.config import load_config


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Compare Answer A (Perplexity reference) with Answer B (AE system)."
    )
    parser.add_argument("--question", help="Original question (required for LLM judge mode)")
    parser.add_argument("--answer-a", help="Reference answer text or path to a .txt file")
    parser.add_argument("--answer-b", help="System answer text or path to a .txt file")
    parser.add_argument("--threshold", type=float, help="Override PASS threshold (0-100)")
    parser.add_argument("--config", type=Path, help="Path to config.yaml")
    parser.add_argument(
        "--method",
        choices=["llm_judge", "embedding"],
        help="Override comparison method from config.yaml",
    )
    parser.add_argument("--json", action="store_true", help="Print machine-readable JSON output")
    return parser


def _load_text(value: str) -> str:
    path = Path(value)
    if path.exists() and path.is_file():
        return path.read_text(encoding="utf-8")
    return value


def main(argv: list[str] | None = None) -> int:
    load_dotenv()
    parser = build_parser()
    args = parser.parse_args(argv)

    if not args.answer_a or not args.answer_b:
        parser.error("Both --answer-a and --answer-b are required.")

    answer_a = _load_text(args.answer_a)
    answer_b = _load_text(args.answer_b)
    config = load_config(args.config) if args.config else load_config()

    if args.method:
        config = config.__class__(
            threshold=config.threshold,
            method=args.method,
            model_name=config.model_name,
            lazy_load=config.lazy_load,
            chunking_enabled=config.chunking_enabled,
            prefer_sentence_chunks=config.prefer_sentence_chunks,
            max_chunk_chars=config.max_chunk_chars,
            min_chunk_chars=config.min_chunk_chars,
            judge_model=config.judge_model,
            judge_provider=config.judge_provider,
        )

    if config.method == "llm_judge" and not args.question:
        parser.error("--question is required when using llm_judge comparison method.")

    result = compare_answers(
        answer_a,
        answer_b,
        question=args.question or "",
        threshold=args.threshold,
        config=config,
    )
    payload = result.to_dict()

    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(f"Scoring method:   {payload.get('scoring_method', config.method)}")
        print(f"Similarity score: {payload.get('similarity_score', payload.get('context_similarity_score')):.2f}%")
        print(f"Threshold:        {payload['threshold']:.2f}%")
        print(f"Result:           {payload['result']}")
        print(f"Model:            {payload['model_name']}")
        if payload.get("reason"):
            print(f"Reason:           {payload['reason']}")
        if "answer_a_chunks" in payload:
            print(f"Chunks (A / B):   {payload['answer_a_chunks']} / {payload['answer_b_chunks']}")

    return 0 if result.verdict.value == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
