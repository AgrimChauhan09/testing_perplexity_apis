"""
Add 'Actual response' column on Test Cases from result.txt.
Clear auto-filled Response transcript cells on Run Log.
"""
from __future__ import annotations

import re
import unicodedata
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parents[2]
XLSX_IN = ROOT / "docs" / "Rochester_Conversational_Search_Test_Plan (1).xlsx"
XLSX_OUT_PRIMARY = ROOT / "docs" / "Rochester_Conversational_Search_Test_Plan_filled.xlsx"
XLSX_OUT_FALLBACK = ROOT / "docs" / "Rochester_Conversational_Search_Test_Plan_actual_responses.xlsx"
RESULT = ROOT / "result.txt"

# Prefer the latest pasted run when the user re-tested these in result.txt
PREFER_LAST_OPENER = {"8.0", "9.0", "11.0"}

ACTUAL_COL = "Actual response"


def norm(s: str) -> str:
    s = unicodedata.normalize("NFKC", str(s or ""))
    s = s.replace("\u2019", "'").replace("\u2018", "'")
    return re.sub(r"\s+", " ", s.strip().lower())


def load_tests(wb: openpyxl.Workbook) -> list[dict]:
    ws = wb["Test Cases"]
    header = [c.value for c in next(ws.iter_rows(min_row=1, max_row=1))]
    idx = {name: header.index(name) for name in header}
    rows = []
    for row in ws.iter_rows(min_row=2):
        tid = str(row[idx["Test ID"]].value or "").strip()
        if not tid:
            continue
        rows.append(
            {
                "id": tid,
                "opening": str(row[idx["Opening question"]].value or ""),
                "f1": str(row[idx["Follow-up 1"]].value or ""),
                "f2": str(row[idx["Follow-up 2"]].value or ""),
            }
        )
    return rows


def opener_matches(line: str, opener: str) -> bool:
    if not opener.strip():
        return False
    a = norm(line)
    b = norm(opener)
    if not a or not b:
        return False
    n = min(42, len(a), len(b))
    return b[:n] in a or a[:n] in b


def find_opener_starts(lines: list[str], tests: list[dict]) -> dict[str, list[int]]:
    by_id: dict[str, list[int]] = {t["id"]: [] for t in tests}
    for i, line in enumerate(lines):
        stripped = line.strip()
        if not stripped or stripped.startswith("↳"):
            continue
        for t in tests:
            if opener_matches(stripped, t["opening"]):
                by_id[t["id"]].append(i)
    return by_id


def pick_start(positions: dict[str, list[int]], tid: str) -> int | None:
    hits = positions.get(tid) or []
    if not hits:
        return None
    return hits[-1] if tid in PREFER_LAST_OPENER else hits[0]


def is_user_question_line(lines: list[str], i: int) -> bool:
    if i >= len(lines):
        return False
    line = lines[i].strip()
    if not line or line.startswith("↳") or line in ("☺", "✦"):
        return False
    if re.match(r"^\d+\.\d+s$", line):
        return False
    if line.startswith("rocelec.com") or line.startswith("http"):
        return False
    j = i + 1
    while j < len(lines) and not lines[j].strip():
        j += 1
    return j < len(lines) and lines[j].strip() == "☺"


def extract_session(lines: list[str], start: int, tests: list[dict], tid: str) -> str:
    test = next(t for t in tests if t["id"] == tid)
    other_openers = [t for t in tests if t["id"] != tid and t["opening"].strip()]

    end = len(lines)
    for i in range(start + 1, len(lines)):
        stripped = lines[i].strip()
        if not stripped or stripped.startswith("↳"):
            continue
        if is_user_question_line(lines, i):
            for ot in other_openers:
                if opener_matches(stripped, ot["opening"]):
                    end = i
                    break
            if end != len(lines):
                break

    # Extend through follow-up 2 answer if present
    for key in ("f1", "f2"):
        q = test[key].strip()
        if not q:
            continue
        for i in range(start, min(end, len(lines))):
            if opener_matches(lines[i], q):
                for j in range(i + 1, end):
                    if is_user_question_line(lines, j):
                        for ot in other_openers:
                            if opener_matches(lines[j].strip(), ot["opening"]):
                                end = j
                                break
                        break
                break

    return "\n".join(lines[start:end]).strip()


def clear_run_log_transcripts(wb: openpyxl.Workbook) -> None:
    ws = wb["Run Log"]
    header = [c.value for c in next(ws.iter_rows(min_row=1, max_row=1))]
    col_transcript = header.index("Response transcript / evidence") + 1
    col_notes = header.index("Notes / defect reference") + 1
    for row in ws.iter_rows(min_row=2):
        cell = row[col_transcript - 1]
        notes = str(row[col_notes - 1].value or "")
        if cell.value and "Auto-filled from result.txt" in notes:
            cell.value = None
            row[col_notes - 1].value = notes.replace(
                " [Auto-filled from result.txt for Perplexity verification]", ""
            ).strip()


def main() -> None:
    raw = RESULT.read_text(encoding="utf-8")
    lines = raw.splitlines()
    wb = openpyxl.load_workbook(XLSX_IN)
    tests = load_tests(wb)
    positions = find_opener_starts(lines, tests)

    transcripts: dict[str, str] = {}
    for t in tests:
        start = pick_start(positions, t["id"])
        if start is None:
            continue
        block = extract_session(lines, start, tests, t["id"])
        if block:
            transcripts[t["id"]] = block[:32000]

    ws = wb["Test Cases"]
    header = [c.value for c in next(ws.iter_rows(min_row=1, max_row=1))]
    if ACTUAL_COL in header:
        col = header.index(ACTUAL_COL) + 1
    else:
        col = len(header) + 1
        ws.cell(row=1, column=col, value=ACTUAL_COL)

    id_col = header.index("Test ID") + 1
    for row in ws.iter_rows(min_row=2):
        tid = str(row[id_col - 1].value or "").strip()
        if tid:
            ws.cell(row=row[0].row, column=col, value=transcripts.get(tid, ""))

    clear_run_log_transcripts(wb)
    out_path = XLSX_OUT_PRIMARY
    try:
        wb.save(out_path)
    except PermissionError:
        out_path = XLSX_OUT_FALLBACK
        wb.save(out_path)

    missing = [t["id"] for t in tests if t["id"] not in transcripts]
    print(f"Wrote {out_path}")
    print(f"Filled {len(transcripts)} tests with Actual response")
    if missing:
        print("Missing from result.txt (no opening question match):", ", ".join(missing))


if __name__ == "__main__":
    main()
