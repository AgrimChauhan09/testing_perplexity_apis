"""Min / Typ / Max labels in an answer must match the labelled evidence row
(port of server/answer/rochesterMinTypMaxRepair.js)."""
from __future__ import annotations

import os

from ..util.js import is_finite, num, num_str
from ..util.jsre import find_all, match_all, replace, rx, search, test

LABEL_SET_RE = rx(r"\[([^[\]]*\b(?:Min|Typ|Max) [^[\]]*)\]", "g")
EMPTY_RE = rx(r"^(?:—|–|-|−|)$")


def _num_key(raw="") -> str:
    t = replace(replace(str(raw), r"[−–]", "-", "g"), r"^[±+]\s*", "").strip()
    n = num(t)
    return num_str(n) if is_finite(n) else ""


STOP = set("the and for with from over at of to in on is are its it this that per max min typ maximum minimum typical value values datasheet supply current voltage temperature full range".split(" "))


def _row_words(text="") -> set[str]:
    out: list[str] = []
    for w in find_all(r"[a-zµμ][a-z0-9µμ_()]*", str(text).lower(), "g"):
        t = replace(w, r"[()]", "", "g")
        if len(t) >= 2 and t not in STOP and not test(r"^(?:[munpkµμ]?[avwsω]|hz|khz|mhz|db|°c|ns|us|ms)$", t) and t not in out:
            out.append(t)
    return set(out)


def labelled_sets_from_evidence(evidence=None) -> list[dict]:
    sets, seen = [], set()
    for blob in evidence or []:
        text = str(blob or "")
        for m in LABEL_SET_RE.finditer(text):
            # lastIndexOf("\n", index): search up to and including index
            nl = text.rfind("\n", 0, m.start() + 1)
            row_line = text[nl + 1:m.start()]
            for part in m.group(1).split(";"):
                body = replace(part, r"^[^:]*:\s*", lambda g: g.group(0) if test(r"\b(?:Min|Typ|Max) ", g.group(0)) else "")
                st = {"min": "", "typ": "", "max": ""}
                ok = False
                for cell in body.split(","):
                    c = search(r"^(Min|Typ|Max)\s+(\S*)", cell.strip())
                    if not c:
                        continue
                    ok = True
                    st[c.group(1).lower()] = "" if EMPTY_RE.search(c.group(2)) else _num_key(c.group(2))
                values = [v for v in (st["min"], st["typ"], st["max"]) if v]
                if not ok or len(values) < 2:
                    continue
                key = f"{st['min']}|{st['typ']}|{st['max']}|{row_line}"
                if key in seen:
                    continue
                seen.add(key)
                sets.append({**st, "words": _row_words(row_line)})
    return sets


PAIR_RE = rx(r"\b(min(?:imum)?|typ(?:ical)?|max(?:imum)?)\b\.?(?:\s+(?:of|is|=))?\s*[:=]?\s*(\*{0,2})([±+]?\s?[−-]?\d+(?:\.\d+)?)(\*{0,2})(\s*(?:[µμunpmkM]?[AVWΩ]|[kM]?Hz|[µμunpm]?s|%|°C|dB|V\/[µμ]s|kV\/[µμ]s|mΩ)\b)?", "gi")
GAP_RE = rx(r"^\s*(?:,|;|\/|and|,\s*and|to)?\s*$", "i")


def _label_of(word="") -> str:
    return word.lower()[:3]


def _write_label(label, long, capital) -> str:
    word = ({"min": "minimum", "typ": "typical", "max": "maximum"} if long else {"min": "min", "typ": "typ", "max": "max"})[label]
    return word[0].upper() + word[1:] if capital else word


def repair_min_typ_max_labels(text: str = "", evidence=None) -> dict:
    if os.environ.get("ROCHESTER_MINTYPMAX_REPAIR") == "0":
        return {"text": text, "repaired": 0}
    sets = labelled_sets_from_evidence(evidence)
    if not sets or not test(r"\b(?:min|typ|max)", text, "i"):
        return {"text": text, "repaired": 0}
    repaired = 0
    out = []
    for line in str(text).split("\n"):
        pairs = []
        for m in PAIR_RE.finditer(line):
            end = m.end() + (2 if m.group(2) and not m.group(4) and line.startswith("**", m.end()) else 0)
            pairs.append({"start": m.start(), "end": end, "word": m.group(1), "label": _label_of(m.group(1)), "raw": m.group(3),
                          "value": _num_key(m.group(3)), "unit": (m.group(5) or "").strip(), "bold": bool(m.group(2))})
        if len(pairs) < 2:
            out.append(line)
            continue
        runs: list[list[dict]] = []
        for p in pairs:
            last = runs[-1] if runs else None
            prev = last[-1] if last else None
            if prev and GAP_RE.search(line[prev["end"]:p["start"]]) and not any(q["label"] == p["label"] for q in last):
                last.append(p)
            else:
                runs.append([p])
        result = line
        for run in reversed(runs):
            if len(run) < 2 or any(not p["value"] for p in run):
                continue
            nums = {p["value"] for p in run}
            line_words = _row_words(line[:run[0]["start"]])
            fits = [s_ for s_ in sets if all(n in {v for v in (s_["min"], s_["typ"], s_["max"]) if v} for n in nums)
                    and any(w in s_["words"] for w in line_words)]
            if len(fits) != 1:
                continue
            row = fits[0]
            if all(row[p["label"]] == p["value"] for p in run):
                continue
            long = len(run[0]["word"]) > 3 and not run[0]["word"].endswith(".")
            capital = test(r"^[A-Z]", run[0]["word"])
            unit = next((p["unit"] for p in run if p["unit"]), "")
            bold = any(p["bold"] for p in run)
            pm = "±" if any("±" in p["raw"] for p in run) else ""
            parts = []
            for i, l in enumerate(x for x in ("min", "typ", "max") if row[x]):
                body = f"{pm}{row[l]}{' ' + unit if unit else ''}"
                v = f"**{body}**" if bold else body
                parts.append(f"{_write_label(l, long, capital and i == 0)} {v}")
            result = result[:run[0]["start"]] + ", ".join(parts) + result[run[-1]["end"]:]
            repaired += 1
        out.append(result)
    return {"text": "\n".join(out), "repaired": repaired}


LEADING_LABEL_RE = rx(r"\b(min(?:imum)?|typ(?:ical)?|max(?:imum)?)\b\.?\s+([A-Za-z][^:\n|]{2,60}?)\s*:\s*\**\s*(\*{0,2})([±+]?\s?[−-]?\d+(?:\.\d+)?)", "gi")


def find_min_typ_max_contradictions(text: str = "", evidence=None) -> list[dict]:
    if os.environ.get("ROCHESTER_MINTYPMAX_CHECK") == "0":
        return []
    sets = labelled_sets_from_evidence(evidence)
    if not sets or not test(r"\b(?:min|typ|max)", text, "i"):
        return []
    out, seen = [], set()
    for line in str(text).split("\n"):
        found = [{"word": m.group(1), "raw": m.group(3), "words": _row_words(line[:m.start()])} for m in PAIR_RE.finditer(line)]
        found += [{"word": m.group(1), "raw": m.group(4), "words": _row_words(f"{line[:m.start()]} {m.group(2)}")} for m in LEADING_LABEL_RE.finditer(line)]
        for m in found:
            label = _label_of(m["word"])
            value = _num_key(m["raw"])
            if not value or not m["words"]:
                continue
            named = [s_ for s_ in sets if any(w in s_["words"] for w in m["words"])]
            holding = [s_ for s_ in named if value in (s_["min"], s_["typ"], s_["max"])]
            if not holding or any(s_[label] == value for s_ in holding):
                continue
            correct = list(dict.fromkeys(s_[label] for s_ in holding))
            if len(correct) != 1 or not correct[0]:
                continue
            fix = correct[0]
            key = f"{label}|{value}|{fix}|{','.join(sorted(m['words']))}"
            if key in seen:
                continue
            seen.add(key)
            out.append({"line": line.strip()[:240], "label": label, "value": value, "correct": fix, "row": holding[0]})
    return out[:6]


__all__ = ["labelled_sets_from_evidence", "repair_min_typ_max_labels", "find_min_typ_max_contradictions", "match_all"]
