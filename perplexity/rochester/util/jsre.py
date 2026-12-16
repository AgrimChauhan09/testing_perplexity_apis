"""JavaScript-compatible regular expressions for the JS → Python port.

The JS code base is regex-heavy and its behaviour depends on JS regex semantics, which differ
from Python's `re` in ways that silently change results:

  * \\b \\w \\d are ASCII-only in JS (no /u flag). In Python they are Unicode: "10µA" has a word
    boundary after "0" in JS but not in Python (µ is a word char there).
  * \\s in JS also matches NBSP, U+2000–U+200A, U+2028/9, U+202F, U+205F, U+3000, U+FEFF.
  * "." in JS excludes \\r, U+2028, U+2029 as well as \\n.
  * "$" without /m is end-of-input in JS; in Python it also matches before a final "\\n".
  * "[]" (never matches) and "[^]" (any char) exist in JS only.
  * JS allows variable-width lookbehind; the `regex` package does too, `re` does not.

`rx(pattern, flags)` takes the JS pattern source + JS flag letters and returns a compiled
`regex` pattern with those semantics. Write the pattern exactly as in the JS source
(use a raw string: r"\\bfoo\\b").
"""
from __future__ import annotations

from functools import lru_cache
from typing import Callable, Iterator, Union

import regex

# JS WhiteSpace + LineTerminator characters (ECMAScript \s).
_JS_WS = r"\t\n\v\f\r    -     　﻿"
_DOT = r"[^\n\r  ]"


def _transpile(src: str, dotall: bool, multiline: bool) -> str:
    out: list[str] = []
    i, n = 0, len(src)
    in_class = False
    while i < n:
        c = src[i]
        if c == "\\" and i + 1 < n:
            nxt = src[i + 1]
            if nxt == "s":
                out.append(_JS_WS if in_class else f"[{_JS_WS}]")
                i += 2
                continue
            if nxt == "S" and not in_class:
                out.append(f"[^{_JS_WS}]")
                i += 2
                continue
            if nxt == "u" and i + 2 < n and src[i + 2] == "{":
                end = src.index("}", i + 3)
                out.append(f"\\U{int(src[i + 3:end], 16):08x}")
                i = end + 1
                continue
            if nxt == "/":
                out.append("/")
                i += 2
                continue
            if nxt == "c" and i + 2 < n and src[i + 2].isalpha():
                out.append(f"\\x{ord(src[i + 2].upper()) - 64:02x}")
                i += 3
                continue
            out.append(src[i:i + 2])
            i += 2
            continue
        if in_class:
            if c == "]":
                in_class = False
                out.append(c)
            elif c in "[&~|":
                out.append("\\" + c)  # avoid set-operation syntax in the regex module
            else:
                out.append(c)
            i += 1
            continue
        if c == "[":
            if src.startswith("[]", i):
                out.append("(?!)")
                i += 2
                continue
            if src.startswith("[^]", i):
                out.append(r"[\s\S]")
                i += 3
                continue
            in_class = True
            out.append("[")
            i += 1
            if i < n and src[i] == "^":
                out.append("^")
                i += 1
            continue
        if c == "." and not dotall:
            out.append(_DOT)
        elif c == "$" and not multiline:
            out.append(r"\Z")
        elif c == "$" and multiline:
            # JS /m: before any line terminator or at end.
            out.append(r"(?=[\n\r  ]|\Z)")
        elif c == "^" and multiline:
            out.append(r"(?:(?<=[\n\r  ])|\A)")
        else:
            out.append(c)
        i += 1
    return "".join(out)


@lru_cache(maxsize=4096)
def rx(pattern: str, flags: str = "") -> regex.Pattern:
    """Compile a JS regex (source, flags such as "gi") with JS semantics."""
    f = regex.ASCII | regex.V0
    if "i" in flags:
        f |= regex.IGNORECASE
    dotall = "s" in flags
    multiline = "m" in flags
    if dotall:
        f |= regex.DOTALL
    return regex.compile(_transpile(pattern, dotall, multiline), f)


Pat = Union[str, regex.Pattern]


def _p(p: Pat, flags: str) -> regex.Pattern:
    return rx(p, flags) if isinstance(p, str) else p


def test(p: Pat, s: str, flags: str = "") -> bool:
    """JS re.test(s)."""
    return _p(p, flags).search(s or "") is not None


def search(p: Pat, s: str, flags: str = ""):
    """JS s.match(re) without /g, or re.exec(s): first match object or None."""
    return _p(p, flags).search(s or "")


def find_all(p: Pat, s: str, flags: str = "") -> list[str]:
    """JS s.match(re) WITH /g: list of whole matches ([] instead of null)."""
    return [m.group(0) for m in _p(p, flags).finditer(s or "")]


def match_all(p: Pat, s: str, flags: str = "") -> Iterator[regex.Match]:
    """JS s.matchAll(re)."""
    return _p(p, flags).finditer(s or "")


def _js_repl(repl: str) -> Callable[[regex.Match], str]:
    """JS replacement string → function ($&, $1.., $<name>, $$, $`, $')."""

    def f(m: regex.Match) -> str:
        out: list[str] = []
        i, n = 0, len(repl)
        while i < n:
            c = repl[i]
            if c == "$" and i + 1 < n:
                nxt = repl[i + 1]
                if nxt == "$":
                    out.append("$")
                    i += 2
                    continue
                if nxt == "&":
                    out.append(m.group(0))
                    i += 2
                    continue
                if nxt == "`":
                    out.append(m.string[:m.start()])
                    i += 2
                    continue
                if nxt == "'":
                    out.append(m.string[m.end():])
                    i += 2
                    continue
                if nxt.isdigit():
                    # two-digit group if it exists, else one digit
                    two = repl[i + 1:i + 3]
                    if len(two) == 2 and two.isdigit() and 0 < int(two) <= (m.re.groups or 0):
                        out.append(m.group(int(two)) or "")
                        i += 3
                        continue
                    if 0 < int(nxt) <= (m.re.groups or 0):
                        out.append(m.group(int(nxt)) or "")
                        i += 2
                        continue
                if nxt == "<":
                    end = repl.find(">", i + 2)
                    if end > 0 and m.re.groupindex:
                        out.append(m.group(repl[i + 2:end]) or "")
                        i = end + 1
                        continue
            out.append(c)
            i += 1
        return "".join(out)

    return f


def replace(s: str, p: Pat, repl: Union[str, Callable[[regex.Match], str]], flags: str = "") -> str:
    """JS s.replace(re, repl): all matches when flags has "g", else the first one.

    `repl` is a JS replacement string ("$1", "$&") or a function receiving the match object
    (JS callbacks get (match, p1, p2, ..., offset); use m.group(k) / m.start() instead).
    A group that did not participate gives "" in JS; callbacks must use `m.group(k) or ""`.
    """
    pat = _p(p, flags)
    count = 0 if ("g" in flags or (not isinstance(p, str) and getattr(p, "_js_global", False))) else 1
    fn = repl if callable(repl) else _js_repl(repl)
    return pat.sub(fn, s or "", count=count)


def split(s: str, p: Pat, flags: str = "") -> list[str]:
    """JS s.split(re): capture groups are spliced in (undefined → None is mapped to "")."""
    parts = _p(p, flags).split(s or "")
    return ["" if x is None else x for x in parts]


def escape(s: str) -> str:
    """JS s.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")."""
    return regex.sub(r"[.*+?^${}()|\[\]\\]", lambda m: "\\" + m.group(0), str(s))


def escape_slash(s: str) -> str:
    """JS s.replace(/[.*+?^${}()|[\\]\\\\/]/g, "\\\\$&") (also escapes "/")."""
    return regex.sub(r"[.*+?^${}()|\[\]\\/]", lambda m: "\\" + m.group(0), str(s))
