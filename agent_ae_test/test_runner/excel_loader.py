from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import pandas as pd

TEST_SHEETS = ("Medical", "Industrial", "Defense")
QUESTION_COLUMN = "Question"


@dataclass(frozen=True)
class TestCase:
    segment: str
    test_id: str
    persona: str
    question: str
    expected_topic: str


def _normalize_columns(columns: list[str]) -> list[str]:
    return [str(col).strip().replace("\n", " ") for col in columns]


def _load_sheet(path: Path, sheet_name: str) -> list[TestCase]:
    raw = pd.read_excel(path, sheet_name=sheet_name, header=None)
    header_row_idx = None
    for idx, row in raw.iterrows():
        values = _normalize_columns([str(v) for v in row.tolist() if pd.notna(v)])
        if QUESTION_COLUMN in values:
            header_row_idx = idx
            break

    if header_row_idx is None:
        return []

    header = _normalize_columns(raw.iloc[header_row_idx].tolist())
    df = raw.iloc[header_row_idx + 1 :].copy()
    df.columns = header
    df = df.dropna(how="all")

    persona_col = "Persona" if "Persona" in df.columns else "Sub-Persona"
    cases: list[TestCase] = []

    for _, row in df.iterrows():
        question = row.get(QUESTION_COLUMN)
        if pd.isna(question):
            continue

        question_text = str(question).strip()
        if not question_text or question_text.lower() == "question":
            continue

        test_id_raw = row.get("#")
        test_id = str(int(test_id_raw)) if pd.notna(test_id_raw) else ""
        persona = str(row.get(persona_col, "")).strip() if persona_col in df.columns else ""
        if persona.lower() == "nan":
            persona = ""

        expected = row.get("Expected Topic", "")
        expected_topic = str(expected).strip() if pd.notna(expected) else ""
        if expected_topic.lower() == "nan":
            expected_topic = ""

        cases.append(
            TestCase(
                segment=sheet_name,
                test_id=test_id,
                persona=persona,
                question=question_text,
                expected_topic=expected_topic,
            )
        )

    return cases


def load_test_cases(
    excel_path: str | Path,
    *,
    segments: list[str] | None = None,
) -> list[TestCase]:
    path = Path(excel_path)
    if not path.exists():
        raise FileNotFoundError(f"Excel file not found: {path}")

    selected = segments or list(TEST_SHEETS)
    cases: list[TestCase] = []
    for sheet in selected:
        if sheet not in TEST_SHEETS:
            raise ValueError(f"Unknown segment '{sheet}'. Expected one of: {', '.join(TEST_SHEETS)}")
        cases.extend(_load_sheet(path, sheet))
    return cases
