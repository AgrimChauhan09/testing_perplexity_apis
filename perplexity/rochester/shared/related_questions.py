"""## Related questions parsing (port of server/shared/answerRelatedQuestions.js)."""
from __future__ import annotations

from ..util.jsre import replace, rx, search, split, test


def expand_related_question_chunks(text: str = "") -> list[str]:
    chunk = str(text or "").strip()
    if not chunk:
        return []
    chunk = replace(replace(chunk, r"^[-*•]\s+", ""), r"\*\*", "", "g").strip()
    if not chunk:
        return []
    pieces = [p.strip() for p in split(chunk, r"\s+-\s+(?=[A-Z\"'(])") if len(p.strip()) >= 5]
    return pieces if len(pieces) > 1 else [chunk]


def _parse_block(block: str = "") -> list[str]:
    questions = []
    for line in str(block or "").split("\n"):
        t = line.strip()
        if not t:
            continue
        if test(r"^#{1,6}\s", t):
            break
        b = search(r"^(?:[-*•]|\d+\.)\s+(.+)$", t)
        questions += expand_related_question_chunks(b.group(1) if b else t)
    if not questions and block.strip():
        questions += expand_related_question_chunks(block.strip())
    return questions


MATH_AND_OFFTOPIC_REGEX = rx(r"\b(lcm of|least common multiple|in math|stand for in math|math term|math\b|mathematics|arithmetic|prime factor|greatest common|gcd\b|gcf\b|hcf\b|algebra|calculus|geometry|polynomial|divisible by|divided by|fraction|subtraction|multiplication|square root|logarithm)\b", "i")


def sanitize_related_questions(questions=None) -> list[str]:
    if not isinstance(questions, list):
        return []
    valid, seen = [], set()
    for item in questions:
        for q in (expand_related_question_chunks(item) if isinstance(item, str) else []):
            if not q or len(q) < 5 or MATH_AND_OFFTOPIC_REGEX.search(q):
                continue
            n = q.lower()
            if n in seen:
                continue
            seen.add(n)
            valid.append(q)
            if len(valid) >= 6:
                return valid
    return valid


def split_embedded_related_questions(text: str = "") -> dict:
    source = str(text or "")
    m = search(r"\s*##\s*Related questions\b", source, "i")
    if not m:
        return {"answerText": source.strip(), "questions": []}
    answer = source[:m.start()].rstrip()
    block = replace(source[m.start():], r"^[\s\S]*?##\s*Related questions\s*\n?", "", "i")
    return {"answerText": answer, "questions": _parse_block(block)}
