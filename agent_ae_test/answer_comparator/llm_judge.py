from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass
from enum import Enum
from typing import Any

import httpx

from clients.groq_retry import groq_rate_limit_wait_seconds, is_groq_rate_limit_error

PERPLEXITY_API_URL = "https://api.perplexity.ai/chat/completions"
DEFAULT_GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions"

DEFAULT_JUDGE_PROVIDER = "perplexity"
DEFAULT_PERPLEXITY_JUDGE_MODEL = "sonar"
DEFAULT_GROQ_MODEL = "groq/compound"

DEFAULT_COMPOUND_ENABLED_TOOLS = (
    "web_search",
    "code_interpreter",
    "visit_website",
)

JUDGE_SYSTEM_PROMPT = (
    "You are an impartial answer-quality judge for Advanced Energy technical Q&A.\n"
    "Compare MEANING and factual context only — not token overlap, exact wording, or formatting.\n"
    "Return ONLY valid JSON with no markdown fences or extra text."
)

JUDGE_USER_TEMPLATE = """Compare these two answers to the same question.

QUESTION:
{question}

REFERENCE_ANSWER (Perplexity, advancedenergy.com):
{answer_a}

SYSTEM_ANSWER (Advanced Energy AI):
{answer_b}

Instructions:
- Score how similar the CONTEXT and MEANING are (0-100).
- Ignore exact words, markdown, tables vs prose, and answer length by itself.
- Reward: same topic, same key facts, overlapping product series/compliance claims when relevant.
- Penalize: wrong products, major missing facts, hallucinations, off-topic content.
- Paraphrasing with the same meaning should score high.

Return ONLY this JSON object:
{{
  "context_similarity_score": <number 0-100>,
  "verdict": "PASS" or "FAIL",
  "reason": "<2-3 sentences explaining the score>"
}}
"""


class Verdict(str, Enum):
    PASS = "PASS"
    FAIL = "FAIL"


@dataclass(frozen=True)
class JudgeResult:
    context_similarity_score: float
    verdict: Verdict
    reason: str
    threshold: float
    model: str
    scoring_method: str
    response_time_ms: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "context_similarity_score": round(self.context_similarity_score, 2),
            "similarity_score": round(self.context_similarity_score, 2),
            "result": self.verdict.value,
            "verdict": self.verdict.value,
            "reason": self.reason,
            "threshold": self.threshold,
            "model_name": self.model,
            "scoring_method": self.scoring_method,
            "judge_ms": self.response_time_ms,
        }

    @property
    def similarity_score(self) -> float:
        return self.context_similarity_score


def _resolve_provider(provider: str | None) -> str:
    selected = (provider or os.getenv("JUDGE_PROVIDER") or DEFAULT_JUDGE_PROVIDER).strip().lower()
    # Groq is no longer used anywhere: a "groq" setting falls back to Perplexity.
    return "perplexity" if selected == "groq" else selected


def _resolve_model(provider: str, model: str | None) -> str:
    if model:
        return model.strip()
    if provider == "groq":
        return (os.getenv("GROQ_JUDGE_MODEL") or DEFAULT_GROQ_MODEL).strip()
    return (os.getenv("PERPLEXITY_JUDGE_MODEL") or DEFAULT_PERPLEXITY_JUDGE_MODEL).strip()


def _resolve_perplexity_api_key() -> str:
    api_key = (
        os.getenv("PERPLEXITY_API_KEY")
        or os.getenv("VITE_PERPLEXITY_API_KEY")
        or ""
    ).strip()
    if not api_key:
        raise RuntimeError("Missing PERPLEXITY_API_KEY for LLM-as-judge comparison.")
    return api_key


def _resolve_groq_api_key() -> str:
    api_key = (os.getenv("GROQ_API_KEY") or "").strip()
    if not api_key:
        raise RuntimeError("Missing GROQ_API_KEY for LLM-as-judge comparison.")
    return api_key


def _resolve_groq_api_url() -> str:
    return (os.getenv("GROQ_API_URL") or DEFAULT_GROQ_API_URL).strip()


def _build_groq_payload(
    *,
    model: str,
    system_prompt: str,
    user_prompt: str,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "model": model,
        "temperature": 1,
        "max_completion_tokens": 2048,
        "top_p": 1,
        "stream": False,
        "stop": None,
    }
    if model.startswith("groq/compound"):
        payload["compound_custom"] = {
            "tools": {
                "enabled_tools": list(DEFAULT_COMPOUND_ENABLED_TOOLS),
            }
        }
    return payload


def _build_perplexity_judge_payload(
    *,
    model: str,
    system_prompt: str,
    user_prompt: str,
) -> dict[str, Any]:
    return {
        "model": model,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "temperature": 0,
        "max_tokens": int(os.getenv("PERPLEXITY_JUDGE_MAX_TOKENS", "1024")),
        "disable_search": True,
        "return_citations": False,
    }


def _truncate_for_judge(text: str, max_chars: int = 12000) -> str:
    cleaned = text.strip()
    if len(cleaned) <= max_chars:
        return cleaned
    return cleaned[:max_chars] + "\n\n[truncated for judge context limit]"


def _extract_json_payload(raw: str) -> dict[str, Any]:
    text = raw.strip()
    if not text:
        raise ValueError("Judge returned an empty response.")

    fence_match = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, flags=re.DOTALL)
    if fence_match:
        text = fence_match.group(1)

    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1 or end <= start:
        raise ValueError(f"Judge response did not contain JSON: {raw[:300]}")

    payload = json.loads(text[start : end + 1])
    if not isinstance(payload, dict):
        raise ValueError("Judge JSON must be an object.")
    return payload


def _normalize_verdict(raw_verdict: str, score: float, threshold: float) -> Verdict:
    normalized = str(raw_verdict or "").strip().upper()
    if normalized == "PASS":
        return Verdict.PASS if score >= threshold else Verdict.FAIL
    if normalized == "FAIL":
        return Verdict.FAIL
    return Verdict.PASS if score >= threshold else Verdict.FAIL


def _call_perplexity_judge(
    *,
    model: str,
    system_prompt: str,
    user_prompt: str,
    timeout_seconds: float,
) -> tuple[str, int]:
    api_key = _resolve_perplexity_api_key()
    payload = _build_perplexity_judge_payload(
        model=model,
        system_prompt=system_prompt,
        user_prompt=user_prompt,
    )

    started = time.perf_counter()
    with httpx.Client(timeout=timeout_seconds) as client:
        response = client.post(
            PERPLEXITY_API_URL,
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
            },
            json=payload,
        )
        if response.status_code >= 400:
            detail = response.text[:500]
            raise RuntimeError(
                f"Perplexity judge API error ({response.status_code}) for model '{model}': {detail}"
            )
        data = response.json()

    elapsed_ms = int((time.perf_counter() - started) * 1000)
    choices = data.get("choices") or []
    if not choices:
        raise RuntimeError("Perplexity judge returned no choices.")

    message = choices[0].get("message") or {}
    content = str(message.get("content") or "")
    if not content.strip():
        raise RuntimeError("Perplexity judge returned empty content.")
    return content, elapsed_ms


def _call_groq_judge(
    *,
    model: str,
    system_prompt: str,
    user_prompt: str,
    timeout_seconds: float,
) -> tuple[str, int]:
    api_key = _resolve_groq_api_key()
    api_url = _resolve_groq_api_url()
    payload = _build_groq_payload(
        model=model,
        system_prompt=system_prompt,
        user_prompt=user_prompt,
    )

    started = time.perf_counter()
    max_attempts = int(os.getenv("GROQ_JUDGE_MAX_RETRIES", "4"))
    data: dict[str, Any] = {}

    with httpx.Client(timeout=timeout_seconds) as client:
        for attempt in range(max_attempts):
            response = client.post(
                api_url,
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                },
                json=payload,
            )
            if response.status_code == 429 and attempt + 1 < max_attempts:
                detail = response.text[:500]
                if is_groq_rate_limit_error(detail):
                    time.sleep(groq_rate_limit_wait_seconds(detail))
                    continue
            if response.status_code >= 400:
                detail = response.text[:500]
                raise RuntimeError(
                    f"Groq judge API error ({response.status_code}) for model '{model}': {detail}"
                )
            data = response.json()
            break

    elapsed_ms = int((time.perf_counter() - started) * 1000)
    choices = data.get("choices") or []
    if not choices:
        raise RuntimeError("Groq judge returned no choices.")

    message = choices[0].get("message") or {}
    content = str(message.get("content") or "")
    if not content.strip():
        raise RuntimeError("Groq judge returned empty content.")
    return content, elapsed_ms


def judge_answers(
    question: str,
    answer_a: str,
    answer_b: str,
    *,
    threshold: float = 70.0,
    model: str | None = None,
    provider: str | None = None,
    timeout_seconds: float = 120.0,
) -> JudgeResult:
    """LLM-as-judge context similarity (semantic, not token-based)."""
    selected_provider = _resolve_provider(provider)
    selected_model = _resolve_model(selected_provider, model)

    user_prompt = JUDGE_USER_TEMPLATE.format(
        question=_truncate_for_judge(question, 4000),
        answer_a=_truncate_for_judge(answer_a),
        answer_b=_truncate_for_judge(answer_b),
    )

    if selected_provider == "groq":
        content, elapsed_ms = _call_groq_judge(
            model=selected_model,
            system_prompt=JUDGE_SYSTEM_PROMPT,
            user_prompt=user_prompt,
            timeout_seconds=timeout_seconds,
        )
        scoring_method = "llm_judge_groq_context_semantic"
    elif selected_provider == "perplexity":
        content, elapsed_ms = _call_perplexity_judge(
            model=selected_model,
            system_prompt=JUDGE_SYSTEM_PROMPT,
            user_prompt=user_prompt,
            timeout_seconds=timeout_seconds,
        )
        scoring_method = "llm_judge_perplexity_context_semantic"
    else:
        raise ValueError(
            f"Unsupported judge provider '{selected_provider}'. Use 'perplexity' or 'groq'."
        )

    parsed = _extract_json_payload(content)

    score_raw = parsed.get("context_similarity_score", parsed.get("similarity_score"))
    if score_raw is None:
        raise ValueError(f"Judge JSON missing context_similarity_score: {parsed}")

    score = max(0.0, min(100.0, float(score_raw)))
    reason = str(parsed.get("reason") or "").strip() or "No reason provided by judge."
    verdict = _normalize_verdict(str(parsed.get("verdict") or ""), score, threshold)

    return JudgeResult(
        context_similarity_score=score,
        verdict=verdict,
        reason=reason,
        threshold=threshold,
        model=selected_model,
        scoring_method=scoring_method,
        response_time_ms=elapsed_ms,
    )
