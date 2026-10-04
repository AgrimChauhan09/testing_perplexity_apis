#!/usr/bin/env python3
"""Quick compare: Perplexity reference vs AE endpoint(s) using LLM-as-judge."""

from __future__ import annotations

import argparse
import os
import sys

from dotenv import load_dotenv

from answer_comparator import compare_answers
from answer_comparator.config import load_config
from clients.ae_client import fetch_ae_answer
from clients.perplexity_client import fetch_perplexity_answer


def main() -> int:
    load_dotenv()
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

    parser = argparse.ArgumentParser(description="Compare Perplexity reference vs AE endpoint(s).")
    parser.add_argument("--question", required=True, help="Test question")
    parser.add_argument(
        "--ae-url",
        action="append",
        default=[],
        help="AE base URL to test (repeatable). Example: http://localhost:3001",
    )
    parser.add_argument("--threshold", type=float, help="PASS threshold override")
    parser.add_argument(
        "--method",
        choices=["llm_judge", "embedding"],
        help="Comparison method override",
    )
    args = parser.parse_args()

    ae_urls = args.ae_url or [os.getenv("AE_BASE_URL", "https://perplexity-le1g.onrender.com")]
    if os.getenv("AE_LOCAL_URL"):
        ae_urls.append(os.getenv("AE_LOCAL_URL", ""))

    config = load_config()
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
    threshold = args.threshold if args.threshold is not None else config.threshold

    print("Fetching Perplexity reference (Answer A)...", flush=True)
    reference = fetch_perplexity_answer(args.question)
    print(f"Answer A: {len(reference.text)} chars ({reference.response_time_ms} ms)\n", flush=True)

    best_score = -1.0
    best_url = ""

    for base_url in ae_urls:
        base_url = base_url.strip().rstrip("/")
        if not base_url:
            continue
        os.environ["AE_BASE_URL"] = base_url
        label = "local" if "localhost" in base_url else base_url
        print(f"Testing AE @ {label}...", flush=True)
        try:
            ae = fetch_ae_answer(args.question)
            result = compare_answers(
                reference.text,
                ae.text,
                question=args.question,
                threshold=threshold,
                config=config,
            )
            score = float(
                result.context_similarity_score
                if hasattr(result, "context_similarity_score")
                else result.similarity_score
            )
            print(f"  Answer B: {len(ae.text)} chars ({ae.response_time_ms} ms)")
            print(f"  Context score: {score:.2f}% -> {result.verdict.value}")
            if getattr(result, "reason", ""):
                print(f"  Reason: {result.reason}")
            print()
            if score > best_score:
                best_score = score
                best_url = base_url
        except Exception as exc:  # noqa: BLE001
            print(f"  ERROR: {exc}\n")

    if best_url:
        print(f"Best score: {best_score:.2f}% @ {best_url}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
