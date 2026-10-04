from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

DEFAULT_CONFIG_PATH = Path(__file__).resolve().parent.parent / "config.yaml"


@dataclass(frozen=True)
class ComparisonConfig:
    threshold: float
    method: str
    model_name: str
    lazy_load: bool
    chunking_enabled: bool
    prefer_sentence_chunks: bool
    max_chunk_chars: int
    min_chunk_chars: int
    judge_model: str
    judge_provider: str

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ComparisonConfig:
        model = data.get("model", {})
        comparison = data.get("comparison", {})
        judge = data.get("judge", {})
        return cls(
            threshold=float(data.get("threshold", 75.0)),
            method=str(comparison.get("method", "llm_judge")).strip().lower(),
            model_name=str(model.get("name", "sentence-transformers/all-MiniLM-L6-v2")),
            lazy_load=bool(model.get("lazy_load", True)),
            chunking_enabled=bool(comparison.get("chunking_enabled", True)),
            prefer_sentence_chunks=bool(comparison.get("prefer_sentence_chunks", True)),
            max_chunk_chars=int(comparison.get("max_chunk_chars", 500)),
            min_chunk_chars=int(comparison.get("min_chunk_chars", 40)),
            judge_model=str(judge.get("model", "sonar")),
            judge_provider=str(judge.get("provider", "perplexity")),
        )


def load_config(config_path: str | Path | None = None) -> ComparisonConfig:
    path = Path(config_path) if config_path else DEFAULT_CONFIG_PATH
    if not path.exists():
        return ComparisonConfig.from_dict({})

    with path.open("r", encoding="utf-8") as handle:
        raw = yaml.safe_load(handle) or {}

    config = ComparisonConfig.from_dict(raw)

    env_threshold = os.getenv("ANSWER_COMPARE_THRESHOLD")
    env_method = os.getenv("ANSWER_COMPARE_METHOD")
    env_judge_provider = os.getenv("JUDGE_PROVIDER")
    env_perplexity_judge_model = os.getenv("PERPLEXITY_JUDGE_MODEL")
    env_groq_judge_model = os.getenv("GROQ_JUDGE_MODEL")

    if (
        env_threshold is not None
        or env_method is not None
        or env_judge_provider is not None
        or env_perplexity_judge_model is not None
        or env_groq_judge_model is not None
    ):
        provider = (env_judge_provider or config.judge_provider).strip().lower()
        if provider == "groq":
            judge_model = (env_groq_judge_model or "").strip()
            if not judge_model:
                judge_model = (
                    config.judge_model
                    if config.judge_provider == "groq"
                    else "openai/gpt-oss-120b"
                )
        else:
            judge_model = (
                (env_perplexity_judge_model or "").strip()
                or config.judge_model
                or "sonar"
            )

        config = ComparisonConfig(
            threshold=float(env_threshold) if env_threshold is not None else config.threshold,
            method=(env_method or config.method).strip().lower(),
            model_name=config.model_name,
            lazy_load=config.lazy_load,
            chunking_enabled=config.chunking_enabled,
            prefer_sentence_chunks=config.prefer_sentence_chunks,
            max_chunk_chars=config.max_chunk_chars,
            min_chunk_chars=config.min_chunk_chars,
            judge_model=judge_model,
            judge_provider=provider,
        )

    return config
