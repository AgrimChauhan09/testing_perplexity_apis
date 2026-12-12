"""Gorilla runner (Python service, Pro tier): plays each case's full thread through the production chat handler.

Run from perplexity/:
  python rochester/scripts/eval/run_gorilla.py --bank rochester/tests/eval/rochesterGorillaREITI100.json \
      --out rochester/tests/eval/results/<run> [--cases R01,G24] [--parallel 3] [--force]
  ONLY_TURNS='{"R01":[2,3]}' HISTORY_FROM=<old run dir> python … --cases R01 --force   # rerun some turns, reuse the rest

Per case → <out>/<id>.json: every turn's answer, ms, route, evidence the writer saw (title/page/snippet) and the
token usage of each LLM call (purpose, input/output tokens, cost).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
os.environ.setdefault("LOG_LEVEL", "WARNING")

from rochester.env import load_env  # noqa: E402

load_env()
import logging  # noqa: E402

logging.basicConfig(level=logging.WARNING)
from rochester.usage import tracker  # noqa: E402
from rochester.usage.context import new_turn_context, set_usage_context  # noqa: E402

tracker.install_llm_usage_tracker()
_calls: dict[str, list] = {}


async def _keep_call(doc: dict) -> None:  # usage rows stay local during evals (not the dashboard)
    _calls.setdefault(doc.get("turnId") or "", []).append(
        {k: doc.get(k) for k in ("purpose", "model", "inputTokens", "outputTokens", "totalCostUsd", "latencyMs")})


tracker.save_usage_call = _keep_call

from rochester.chat.handler import handle_rochester_chat  # noqa: E402
from rochester.lc import graph as graph_mod  # noqa: E402
from rochester.node_platform.client_config import get_client_config  # noqa: E402

_last_state: dict[str, dict] = {}
_orig_get = graph_mod.get_chat_graph


class _Spy:
    def __init__(self, g):
        self.g = g

    async def ainvoke(self, state, *a, **k):
        out = await self.g.ainvoke(state, *a, **k)
        from rochester.usage.context import get_usage_context
        ctx = get_usage_context() or {}
        _last_state[ctx.get("turnId", "")] = out
        return out


graph_mod.get_chat_graph = lambda: _Spy(_orig_get())


async def ask(messages: list, turn_id: str) -> dict:
    ctx = new_turn_context({"turnId": turn_id, "userId": "gorilla-eval"}, searchMode="pro")
    set_usage_context(ctx)
    t = time.time()
    text, err, meta = "", "", {}
    try:
        async for frame in handle_rochester_chat({"client_id": "rochester-electronics", "search_mode": "pro", "messages": messages},
                                                 get_client_config("rochester-electronics"), "pro"):
            if not frame.startswith("data: ") or frame[6:].strip() == "[DONE]":
                continue
            try:
                f = json.loads(frame[6:])
            except ValueError:
                continue
            if f.get("error"):
                err = f["error"]
            for ch in f.get("choices") or []:
                text += (ch.get("delta") or {}).get("content") or ""
            if "display_text" in f:
                meta = f
    except Exception as e:  # noqa: BLE001
        err = f"{type(e).__name__}: {e}"
    st = _last_state.pop(turn_id, {}) or {}
    ev = [{"title": r.get("title"), "page": (r.get("metadata") or {}).get("page") or r.get("page"), "url": r.get("url"),
           "snippet": str(r.get("snippet") or "")[:4000]} for r in (st.get("search_results") or [])]
    await asyncio.sleep(0.5)
    return {"answer": meta.get("display_text") or text, "error": err, "ms": int((time.time() - t) * 1000),
            "route": st.get("route"), "evidenceKind": st.get("evidence_kind"), "part": st.get("part"), "topic": st.get("topic_hint"),
            "evidence": ev, "llmCalls": _calls.pop(turn_id, [])}


async def run_case(case: dict, out_dir: Path, force: bool, only: dict, hist_dir: str | None) -> None:
    path = out_dir / f"{case['id']}.json"
    if path.exists() and not force:
        done = json.loads(path.read_text("utf-8"))
        if all(t.get("answer") and not t.get("error") for t in done.get("turns", [])):
            print(f"skip {case['id']} (complete)")
            return
    hist = json.loads((Path(hist_dir) / f"{case['id']}.json").read_text("utf-8")) if hist_dir else None
    msgs, turns = [], []
    for i, t in enumerate(case["turns"]):
        msgs.append({"role": "user", "content": t["q"]})
        if only.get(case["id"]) is not None and i not in only[case["id"]] and hist:
            r = hist["turns"][i]
        else:
            r = await ask(list(msgs), f"{case['id']}-t{i}-{int(time.time())}")
            print(f"{case['id']} t{i} {r['ms'] / 1000:.1f}s route={r['route']} {'ERR ' + r['error'] if r['error'] else ''}", flush=True)
        r = {"i": i, "q": t["q"], **r}
        turns.append(r)
        msgs.append({"role": "assistant", "content": r.get("answer") or ""})
    path.write_text(json.dumps({"id": case["id"], "part": case["part"], "turns": turns}, ensure_ascii=False, indent=1), "utf-8")


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--bank", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--cases", default="")
    ap.add_argument("--parallel", type=int, default=3)
    ap.add_argument("--force", action="store_true")
    a = ap.parse_args()
    bank = json.loads(Path(a.bank).read_text("utf-8"))
    want = {c.strip() for c in a.cases.split(",") if c.strip()}
    cases = [c for c in bank if not want or c["id"] in want]
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    only = json.loads(os.environ.get("ONLY_TURNS") or "{}")
    sem = asyncio.Semaphore(a.parallel)

    async def one(c):
        async with sem:
            try:
                await run_case(c, out, a.force, only, os.environ.get("HISTORY_FROM"))
            except Exception as e:  # noqa: BLE001
                print(f"{c['id']} FAILED {type(e).__name__}: {e}", flush=True)

    await asyncio.gather(*(one(c) for c in cases))


asyncio.run(main())
