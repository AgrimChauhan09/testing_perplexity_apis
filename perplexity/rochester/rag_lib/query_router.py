"""Theory / RAG / mixed / parametric query router (port of pipeline/src/rag/retrieval/queryRouter.js)."""
from __future__ import annotations

from ..util.jsre import test
from .part_numbers import extract_part_candidates

THEORY_PATTERNS = [
    r"\bwhat is an?\s+[a-z0-9][a-z0-9\s/-]{2,48}\??\s*$",
    r"\bwhat are\s+[a-z0-9][a-z0-9\s/-]{2,48}\??\s*$",
    r"\bexplain\s+(?:what\s+)?(?:an?\s+)?[a-z][a-z\s-]{3,40}\b",
    r"\bhow does an?\s+[a-z][a-z\s/-]{3,40}\s+work\b",
    r"\bhow do\s+[a-z][a-z\s/-]{3,40}\s+work\b",
    r"\bdifference between\s+.+\s+and\s+.+\b",
    r"\b(?:compared to|versus|vs\.?)\s+.+\s+(?:and|vs\.?)\s+.+\b",
]
PARAMETRIC_PRODUCT_RE = (r"\b(find|recommend|suggest|need|looking for|search for)\b[\s\S]{0,120}\b(regulator|ldo|linear|mosfet|memory|mcu|"
                         r"microcontroller|op[- ]?amp|diode|zener|transistor)\b")
DATASHEET_CUES = (r"\b(datasheet|part number|mpn|opn|rocelec|rochester|maximum|minimum|operating|supply voltage|package|access time|temperature|"
                  r"specification|AM\d|ADSP|MC\d|54LS|74ACT|1N\d|LM\d)")


def classify_retrieval_query(query: str = "") -> dict:
    q = str(query or "").strip()
    parts = extract_part_candidates(q, max=3)
    detected = parts[0] if parts else None
    theory = any(test(p, q, "i") for p in THEORY_PATTERNS)
    cue = test(DATASHEET_CUES, q, "i") or bool(parts)
    parametric = test(PARAMETRIC_PRODUCT_RE, q, "i") and (test(r"\b(\d+(?:\.\d+)?)\s*v\b", q, "i")
                                                           or test(r"\b(at least|minimum|>=|rated for)\s*\d+\s*(ma|a)\b", q, "i")
                                                           or test(r"\b\d+\s*mA\b", q, "i"))
    if parametric and not detected:
        return {"route": "parametric", "detectedPart": None, "theorySpan": None}
    if theory and detected:
        return {"route": "mixed", "detectedPart": detected, "theorySpan": q}
    if test(r"\bwhat is an?\s+.+\s+and\s+(?:which|what)\b", q, "i") or (
            theory and test(r"\brochester\b", q, "i") and test(r"\b(which|what)\s+(parts?|products?)\b", q, "i")):
        return {"route": "mixed", "detectedPart": detected, "theorySpan": q}
    if theory and not cue:
        return {"route": "theory", "detectedPart": None, "theorySpan": q}
    return {"route": "rag", "detectedPart": detected, "theorySpan": None}
