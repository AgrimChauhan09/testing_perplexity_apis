from __future__ import annotations

from pathlib import Path

from test_runner.excel_loader import load_test_cases


EXCEL_PATH = Path(__file__).resolve().parent.parent / "AE_POC_TestCases (1).xlsx"


class TestExcelLoader:
    def test_loads_all_segments(self) -> None:
        cases = load_test_cases(EXCEL_PATH)
        assert len(cases) == 30
        segments = {case.segment for case in cases}
        assert segments == {"Medical", "Industrial", "Defense"}

    def test_filters_segment(self) -> None:
        cases = load_test_cases(EXCEL_PATH, segments=["Medical"])
        assert len(cases) == 10
        assert all(case.segment == "Medical" for case in cases)

    def test_questions_are_non_empty(self) -> None:
        cases = load_test_cases(EXCEL_PATH, segments=["Defense"])
        assert cases
        assert all(case.question.strip() for case in cases)
        assert all(case.test_id for case in cases)
