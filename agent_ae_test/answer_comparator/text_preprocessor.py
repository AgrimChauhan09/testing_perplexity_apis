from __future__ import annotations

import re

_MARKDOWN_LINK = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_MARKDOWN_IMAGE = re.compile(r"!\[([^\]]*)\]\([^)]+\)")
_RAW_URL = re.compile(r"https?://\S+")
_HEADING = re.compile(r"^#{1,6}\s+", re.MULTILINE)
_BOLD_ITALIC = re.compile(r"(\*\*|__|\*|_)(.*?)\1")
_TABLE_ROW = re.compile(r"^\|.*\|$", re.MULTILINE)
_WHITESPACE = re.compile(r"\s+")
_CITATION_MARKER = re.compile(r"\[\d+\]")
_FOLLOW_UP = re.compile(
    r"(?:If you want,? I can narrow|Would you like|Do you want|Let me know if).*$",
    re.IGNORECASE | re.MULTILINE | re.DOTALL,
)
_OFFICIAL_SOURCES_SECTION = re.compile(
    r"#{1,6}\s*Official sources.*$",
    re.IGNORECASE | re.DOTALL,
)


def strip_comparison_boilerplate(text: str) -> str:
    """Remove formatting noise that should not drive pass/fail for AE vs Perplexity."""
    if not text:
        return ""
    cleaned = _OFFICIAL_SOURCES_SECTION.sub("", text)
    cleaned = _FOLLOW_UP.sub("", cleaned)
    cleaned = _CITATION_MARKER.sub("", cleaned)
    return cleaned.strip()


def normalize_answer_text(text: str) -> str:
    """Light cleanup that preserves meaning without keyword-style matching."""
    if not text:
        return ""

    cleaned = strip_comparison_boilerplate(text)
    cleaned = _MARKDOWN_IMAGE.sub(r"\1", cleaned)
    cleaned = _MARKDOWN_LINK.sub(r"\1", cleaned)
    cleaned = _RAW_URL.sub("", cleaned)
    cleaned = _HEADING.sub("", cleaned)
    cleaned = _BOLD_ITALIC.sub(r"\2", cleaned)
    cleaned = _TABLE_ROW.sub(lambda match: match.group(0).replace("|", " "), cleaned)
    cleaned = cleaned.replace("|", " ")
    cleaned = _WHITESPACE.sub(" ", cleaned)
    return cleaned.strip()


def _split_sentences(text: str) -> list[str]:
    sentence_pattern = re.compile(r"(?<=[.!?])\s+(?=[A-Z0-9\"'])")
    return [part.strip() for part in sentence_pattern.split(text) if part.strip()]


def split_into_chunks(
    text: str,
    *,
    max_chunk_chars: int = 500,
    min_chunk_chars: int = 40,
    prefer_sentence_chunks: bool = True,
) -> list[str]:
    """Split text into sentence-aware chunks for coverage-based semantic matching."""
    normalized = normalize_answer_text(text)
    if not normalized:
        return []

    paragraphs = [part.strip() for part in re.split(r"\n\s*\n+", text) if part.strip()]
    if not paragraphs:
        paragraphs = [normalized]

    chunks: list[str] = []
    for paragraph in paragraphs:
        paragraph = normalize_answer_text(paragraph)
        if not paragraph:
            continue

        sentences = _split_sentences(paragraph) or [paragraph]
        if prefer_sentence_chunks:
            for sentence in sentences:
                chunks.append(sentence[:max_chunk_chars] if len(sentence) > max_chunk_chars else sentence)
            continue

        buffer = ""
        for sentence in sentences:
            if len(sentence) > max_chunk_chars:
                if buffer:
                    chunks.append(buffer)
                    buffer = ""
                chunks.append(sentence)
                continue

            candidate = f"{buffer} {sentence}".strip() if buffer else sentence
            if len(candidate) <= max_chunk_chars:
                buffer = candidate
                continue

            if buffer:
                chunks.append(buffer)
            buffer = sentence

        if buffer:
            chunks.append(buffer)

    if not chunks and normalized:
        chunks = [normalized]

    merged: list[str] = []
    for chunk in chunks:
        if merged and len(chunk) < min_chunk_chars:
            merged[-1] = f"{merged[-1]} {chunk}".strip()
        else:
            merged.append(chunk)

    return merged
