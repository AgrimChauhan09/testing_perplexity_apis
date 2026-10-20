"""
Fill Run Log column K (Response transcript) from result.txt for tests 1-11.
Skips Test IDs 8, 9, 11 per user request (will re-run those).
"""
from __future__ import annotations

import re
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parents[1]
XLSX_IN = ROOT / "docs" / "Rochester_Conversational_Search_Test_Plan (1).xlsx"
XLSX_OUT = ROOT / "docs" / "Rochester_Conversational_Search_Test_Plan_filled.xlsx"
RESULT = ROOT / "result.txt"

SKIP_TEST_IDS = {"8.0", "9.0", "11.0"}

# Opening prompts from Test Cases sheet (first 11 tests)
TEST_OPENERS = {
    "1.0": "I’m looking for STM32L151VCT6TR",
    "2.0": "Can you find stm32l151vct6tr",
    "3.0": "Do you have NB6L295MMNTX",
    "4.0": "I need 5,000 pieces of STM806SM6F",
    "5.0": "Find P1010NSN5DFB from NXP",
    "6.0": "I need a low-power microcontroller",
    "7.0": "Find a 3.3 V linear regulator",
    "8.0": "I need an op amp for a precision sensor",
    "9.0": "Find a MOSFET for switching a 24 V load",
    "10.0": "I’m looking for a processor for an existing industrial control board",
    "11.0": "Our component manufacturer has discontinued",
}


def split_result_file(text: str) -> list[str]:
    """Split on user question lines followed by the widget answer marker."""
    parts = re.split(r"\n(?=[^\n☺✦↳].{8,}\n\n☺\n✦\n)", text.strip())
    return [p.strip() for p in parts if p.strip()]


def assign_blocks_to_tests(blocks: list[str]) -> dict[str, str]:
    assigned: dict[str, str] = {}
    for tid, opener in TEST_OPENERS.items():
        for block in blocks:
            first_line = block.split("\n", 1)[0].lower()
            if opener.lower()[:28] in first_line or first_line[:28] in opener.lower():
                if tid not in assigned:
                    assigned[tid] = block
                    break
    return assigned


def main() -> None:
    raw = RESULT.read_text(encoding="utf-8")
    blocks = split_result_file(raw)
    by_test = assign_blocks_to_tests(blocks)

    wb = openpyxl.load_workbook(XLSX_IN)
    ws = wb["Run Log"]
    header = [c.value for c in next(ws.iter_rows(min_row=1, max_row=1))]
    col_transcript = header.index("Response transcript / evidence") + 1
    col_test_id = header.index("Test ID") + 1
    col_notes = header.index("Notes / defect reference") + 1

    for row in ws.iter_rows(min_row=2):
        test_cell = row[col_test_id - 1]
        tid = str(test_cell.value or "").strip()
        if not tid or tid not in TEST_OPENERS:
            continue
        if tid in SKIP_TEST_IDS:
            row[col_transcript - 1].value = ""
            row[col_notes - 1].value = (
                (row[col_notes - 1].value or "")
                + " [Bot run: user will re-test and paste transcript]"
            ).strip()
            continue
        transcript = by_test.get(tid, "")
        if transcript:
            row[col_transcript - 1].value = transcript[:32000]
            row[col_notes - 1].value = (
                (row[col_notes - 1].value or "")
                + " [Auto-filled from result.txt for Perplexity verification]"
            ).strip()

    wb.save(XLSX_OUT)
    print(f"Wrote {XLSX_OUT}")
    print("Assigned tests:", sorted(by_test.keys()))
    missing = set(TEST_OPENERS) - set(by_test) - SKIP_TEST_IDS
    if missing:
        print("Could not map from result.txt:", missing)


if __name__ == "__main__":
    main()
