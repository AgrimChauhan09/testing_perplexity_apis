"""Automatic check of the RAG writer's responsibilities on a gorilla run (no LLM calls).

  python rochester/scripts/eval/check_llm_resp.py <runDir> [--cases R01,G24] [--verbose]

Per turn:
  grounded   - every number+unit in the answer appears in the evidence or the question, or sits in a calculation line
  cited      - the answer carries [n] citations and every n points at a real result
  noise      - no other part number than the asked one(s) appears in the answer
  latest     - the answer does not repeat the previous turn's answer (answers the latest question)
  gap_claims - "not specified / does not state" sentences (for the human judge to verify against the datasheet)
  format     - follow-ups stay short (no section headings other than ## Datasheet)
"""
from __future__ import annotations

import argparse
import difflib
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from rochester.shared.part_numbers import extract_part_candidates, normalize_part_key  # noqa: E402

NUM_UNIT = re.compile(r"(?<![\w.])[-−+±]?\d+(?:[.,]\d+)?\s*(?:k|M|m|µ|μ|u|n|p)?(?:V|A|W|Ω|ohm|Hz|°C|ppm|%|dB|s|F|C|bits?)\b")
CALC_LINE = re.compile(r"[=×*/÷→≈]|\bx\b")
GAP_RE = re.compile(r"[^.\n]*\b(?:not (?:specified|stated|given|listed|provided)|does not (?:state|specify|provide|give|list)|no (?:value|data) (?:is )?(?:given|stated))\b[^.\n]*", re.I)


def _norm(s: str) -> str:
    return re.sub(r"\s+", "", str(s or "")).replace("−", "-").replace("μ", "µ").replace(",", "").lower()


def _strip(a: str) -> str:
    a = re.sub(r"\n## (?:Datasheet|Official sources)[\s\S]*$", "", a or "")
    return re.sub(r"\]\([^)]*\)", "]", a)


def check_turn(t: dict, prev_answer: str, asked_parts: set[str]) -> dict:
    a = _strip(t.get("answer") or "")
    ev = _norm(" ".join(e.get("snippet") or "" for e in t.get("evidence") or []) + " " + (t.get("q") or ""))
    unsupported = []
    computed: set[str] = set()
    for line in a.split("\n"):
        if CALC_LINE.search(line):  # a worked calculation: its results count as derived values for later lines
            computed |= {re.sub(r"[^\d.]", "", m.group(0)) for m in NUM_UNIT.finditer(line)}
            continue
        for m in NUM_UNIT.finditer(line):
            v = _norm(m.group(0))
            num = re.match(r"[-+±]?\d+(?:\.\d+)?", v.lstrip("-+±"))
            if v not in ev and (not num or num.group(0) not in ev) and re.sub(r"[^\d.]", "", m.group(0)) not in computed:
                unsupported.append(m.group(0))
    cites = [int(n) for n in re.findall(r"\[(\d+)\]", a)]
    n_ev = len(t.get("evidence") or [])
    bad_cites = [n for n in cites if n < 1 or n > n_ev]
    others = []
    titles = _norm(" ".join(e.get("title") or "" for e in t.get("evidence") or []))
    for p in extract_part_candidates(a, max=12):
        k = normalize_part_key(p)
        if re.search(r"/|^[01]+b$|e-\d", p, re.I) or any(k.startswith(x[:5]) or x.startswith(k[:5]) for x in asked_parts):
            continue
        # noise = another device's datasheet leaking in (its part is a result title) or a part no result mentions
        if _norm(p) in titles or _norm(p) not in ev:
            others.append(p)
    latest = True
    if prev_answer:
        r = difflib.SequenceMatcher(None, _strip(prev_answer)[:400], a[:400]).ratio()
        latest = r < 0.75
    heads = [h for h in re.findall(r"^##\s+(.+)$", a, re.M) if not re.match(r"Datasheet|Official", h)]
    return {"grounded": not unsupported, "unsupported": unsupported[:6], "cited": bool(cites) and not bad_cites,
            "bad_cites": bad_cites, "noise": others[:5], "latest": latest,
            "gap_claims": [g.strip()[:140] for g in GAP_RE.findall(a)][:3],
            "format_ok": t["i"] == 0 or not heads, "headings": heads[:3]}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("run")
    ap.add_argument("--cases", default="")
    ap.add_argument("--verbose", action="store_true")
    a = ap.parse_args()
    want = {c for c in a.cases.split(",") if c}
    tot = {"turns": 0, "grounded": 0, "cited": 0, "noise_free": 0, "latest": 0, "format_ok": 0}
    for f in sorted(Path(a.run).glob("*.json")):
        case = json.loads(f.read_text("utf-8"))
        if want and case["id"] not in want:
            continue
        asked = {normalize_part_key(case["part"])}
        prev = ""
        for t in case["turns"]:
            asked |= {normalize_part_key(p) for p in extract_part_candidates(t.get("q") or "", max=4)}
            r = check_turn(t, prev, asked)
            prev = t.get("answer") or ""
            tot["turns"] += 1
            for k, ok in (("grounded", r["grounded"]), ("cited", r["cited"]), ("noise_free", not r["noise"]),
                          ("latest", r["latest"]), ("format_ok", r["format_ok"])):
                tot[k] += bool(ok)
            flags = [k for k, ok in (("UNGROUNDED", r["grounded"]), ("NOCITE", r["cited"]), ("NOISE", not r["noise"]),
                                     ("STALE", r["latest"]), ("FORMAT", r["format_ok"])) if not ok]
            if flags or a.verbose:
                print(f"{case['id']} t{t['i']}: {' '.join(flags) or 'ok'}"
                      + (f" | unsupported={r['unsupported']}" if r["unsupported"] else "")
                      + (f" | noise={r['noise']}" if r["noise"] else "")
                      + (f" | bad_cites={r['bad_cites']}" if r["bad_cites"] else "")
                      + (f" | headings={r['headings']}" if r["headings"] else "")
                      + (f" | gaps={r['gap_claims']}" if a.verbose and r["gap_claims"] else ""))
    n = tot["turns"] or 1
    print("\nSUMMARY", {k: (f"{v}/{n} ({100 * v // n}%)" if k != "turns" else v) for k, v in tot.items()})


main()
