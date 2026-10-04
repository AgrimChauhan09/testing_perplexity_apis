from __future__ import annotations

import re
import time


def groq_rate_limit_wait_seconds(detail: str, *, default: float = 25.0) -> float:
    match = re.search(r"try again in ([\d.]+)s", detail, flags=re.IGNORECASE)
    if match:
        return float(match.group(1)) + 1.0
    return default


def is_groq_rate_limit_error(message: str) -> bool:
    lowered = message.lower()
    return "rate limit" in lowered or "rate_limit_exceeded" in lowered
