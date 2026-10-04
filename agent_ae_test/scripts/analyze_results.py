from __future__ import annotations

import re
import sys
from pathlib import Path

import pandas as pd

path = Path(__file__).resolve().parent.parent / "reports" / "query_results.xlsx"


def product_tokens(text: str) -> set[str]:
    if pd.isna(text):
        return set()
    raw = re.findall(
        r"\b(?:MINT|MB|ME|NCF|LPP|LCM|NGB|SL|GE|VITA|MIL|LCC|eVerest|Paramount|CoolX|Excelsys|Trek|UltraVolt|Mikron|Luxtron|Artesyn|Navigator|Apex)\w*\b",
        str(text),
        re.I,
    )
    stop = {"medical", "meet", "meeting", "me", "slightly", "military", "mil", "artesyn"}
    return {t.upper() for t in raw if t.lower() not in stop and len(t) >= 3}


def get_col(row, *names: str) -> str:
    for name in names:
        if name in row.index and pd.notna(row[name]):
            return str(row[name])
    return ""


def classify_failure(question: str, topic: str, score: float, a: str, b: str, overlap_pct: float) -> list[str]:
    reasons: list[str] = []
    q = question.lower()
    if overlap_pct < 40:
        reasons.append("Different product/series cited (search picked different pages)")
    if "comparison" in q or "compare" in q or "better" in q or "tdk" in q or "vicor" in q:
        reasons.append("Competitive/comparison question — AE prompt restricts non-AE domains")
    if "mopp" in q or "moop" in q or "regulatory" in topic.lower() or "guidance" in topic.lower():
        reasons.append("Regulatory guidance — different framing (standards vs product list)")
    if "fda" in q or "documentation" in q or "custom" in q or "engineering" in q:
        reasons.append("Process/services question — not pure product specs")
    if "eol" in q or "replacement" in q or "form-fit" in q:
        reasons.append("EOL/replacement path — answer structure varies by retrieved sources")
    if len(a) > len(b) * 1.4 or len(b) > len(a) * 1.4:
        reasons.append("Answer length mismatch (one side much longer/shorter)")
    if score >= 65:
        reasons.append("Close fail — mostly aligned, minor wording/structure gap")
    if not reasons:
        reasons.append("Topic overlap OK but phrasing and section structure differ")
    return reasons


def analyze_sheet(sheet: str, summary_sheet: str) -> None:
    df = pd.read_excel(path, sheet_name=sheet)
    summary = pd.read_excel(path, sheet_name=summary_sheet)
    print("=" * 72)
    print(sheet.upper())
    print(summary.to_string(index=False))
    print()
    print(f"PASS: {(df['result'] == 'PASS').sum()} | FAIL: {(df['result'] == 'FAIL').sum()}")
    print(f"Avg score: {df['similarity_score'].mean():.1f}% | Min: {df['similarity_score'].min():.1f}% | Max: {df['similarity_score'].max():.1f}%")
    print()

    fails = df[df["result"] == "FAIL"].sort_values("similarity_score")
    if fails.empty:
        print("No failures.\n")
        return

    print("FAILED CASES:")
    for _, row in fails.iterrows():
        a = get_col(row, "perplexity", "Perplexity")
        b = get_col(row, "AE Model")
        pa, pb = product_tokens(a), product_tokens(b)
        union = pa | pb
        overlap_pct = (len(pa & pb) / len(union) * 100) if union else 0.0
        score = float(row["similarity_score"])
        reasons = classify_failure(str(row["question"]), str(row["expected_topic"]), score, a, b, overlap_pct)

        print(f"\n  #{row['test_id']} | {score:.1f}% | topic: {row['expected_topic']}")
        print(f"  Q: {row['question'][:120]}...")
        print(f"  Product overlap: {len(pa & pb)}/{len(union)} ({overlap_pct:.0f}%) | A:{len(a)} chars B:{len(b)} chars")
        print(f"  Likely reasons: {'; '.join(reasons)}")
        print(f"  A opener: {a[:200].replace(chr(10), ' ')}...")
        print(f"  B opener: {b[:200].replace(chr(10), ' ')}...")
    print()


def main() -> None:
    if not path.exists():
        print(f"Missing {path}", file=sys.stderr)
        sys.exit(1)
    analyze_sheet("Medical", "Medical Summary")
    analyze_sheet("Defence", "Defence summary")


if __name__ == "__main__":
    main()
