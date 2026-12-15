"""Gorilla runner (Python service, Pro tier): plays each case's full thread through the production chat handler.

Run from perplexity/:
  python rochester/scripts/eval/run_gorilla.py --bank rochester/tests/eval/rochesterGorillaREITI100.json \
      --out rochester/tests/eval/results/<run> [--cases R01,G24] [--parallel 3] [--force]
  A case (or turn) with "toolMode": "product_recommendation" is sent with that tool mode, like the widget's feature pill.
  ONLY_TURNS='{"R01":[2,3]}' HISTORY_FROM=<old run dir> python … --cases R01 --force   # rerun some turns, reuse the rest
  --retrieval-only: first turn of every case with "expect" through resolver + part finder only (no writer); reports
  whether an expected family is in the shown top 8 (recall@8) → <out>/retrieval.json, with each case's resolver output.
  --reuse-resolution <dir>: take the resolver output from <dir>/retrieval.json instead of calling the LLM (free rerun).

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


async def ask(messages: list, turn_id: str, tool_mode: str = "") -> dict:
    ctx = new_turn_context({"turnId": turn_id, "userId": "gorilla-eval"}, searchMode="pro")
    set_usage_context(ctx)
    t = time.time()
    text, err, meta = "", "", {}
    try:
        body = {"client_id": "rochester-electronics", "search_mode": "pro", "messages": [dict(m) for m in messages]}
        if tool_mode:  # New Feature menu pill (product_recommendation / cross_reference / market_pricing)
            body["tool_mode"] = tool_mode
        async for frame in handle_rochester_chat(body,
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
            r = await ask(list(msgs), f"{case['id']}-t{i}-{int(time.time())}", t.get("toolMode", case.get("toolMode", "")))
            print(f"{case['id']} t{i} {r['ms'] / 1000:.1f}s route={r['route']} {'ERR ' + r['error'] if r['error'] else ''}", flush=True)
        r = {"i": i, "q": t["q"], **r}
        turns.append(r)
        msgs.append({"role": "assistant", "content": r.get("answer") or ""})
    path.write_text(json.dumps({"id": case["id"], "part": case["part"], "turns": turns}, ensure_ascii=False, indent=1), "utf-8")


async def retrieval_case(case: dict, saved: dict | None = None) -> dict:
    """Turn 0 through the resolver and part finder only: the 8 rows the table would show and the first expected-family hit."""
    from rochester.chat.tools import company_tool_query
    from rochester.intent.intent_classifier import classify_rochester_turn_with_llm
    from rochester.lc.llm import call_chat_adapter
    from rochester.rag.part_finder import part_finder_applies, run_rochester_part_finder
    cfg = get_client_config("rochester-electronics")
    q = case["turns"][0]["q"]
    mode = case["turns"][0].get("toolMode", case.get("toolMode", ""))
    if mode:
        q = company_tool_query(mode, q, cfg)
    t = time.time()
    intent = saved or await classify_rochester_turn_with_llm(q, [], call_chat_adapter())
    out = await run_rochester_part_finder(intent, q, cfg, []) if part_finder_applies(intent) else None
    cands = (out or {}).get("candidates", [])[:8]
    rows = [c["live"]["mpn"] for c in cands]
    fams = [str(e).upper() for e in case.get("expect") or []]
    rank = next((i + 1 for i, m in enumerate(rows) if any(str(m).upper().startswith(f) for f in fams)), 0)
    res = (intent or {}).get("resolution") or {}
    return {"id": case["id"], "rows": rows, "hitRank": rank, "expect": case.get("expect"), "ms": int((time.time() - t) * 1000),
            "verdicts": [(c.get("profile") or {}).get("_verdict") or "" for c in cands], "device": res.get("deviceType"),
            "groups": res.get("technologyGroups"), "intent": intent}


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--bank", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--cases", default="")
    ap.add_argument("--parallel", type=int, default=3)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--retrieval-only", action="store_true")
    ap.add_argument("--reuse-resolution", default="")
    a = ap.parse_args()
    bank = json.loads(Path(a.bank).read_text("utf-8"))
    want = {c.strip() for c in a.cases.split(",") if c.strip()}
    cases = [c for c in bank if not want or c["id"] in want]
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    only = json.loads(os.environ.get("ONLY_TURNS") or "{}")
    sem = asyncio.Semaphore(a.parallel)
    if a.retrieval_only:
        prior = {x["id"]: x.get("intent") for x in json.loads((Path(a.reuse_resolution) / "retrieval.json").read_text("utf-8"))["cases"]} \
            if a.reuse_resolution else {}

        async def ret(c):
            async with sem:
                try:
                    r = await retrieval_case(c, prior.get(c["id"]))
                except Exception as e:  # noqa: BLE001
                    r = {"id": c["id"], "rows": [], "hitRank": 0, "error": f"{type(e).__name__}: {e}"}
                full = sum(1 for v in r.get("verdicts") or [] if v == "full")
                print(f"{r['id']} hit@{r['hitRank'] or '-'} full={full} {' '.join(r['rows'][:4])} {r.get('error', '')}", flush=True)
                return r
        res = await asyncio.gather(*(ret(c) for c in cases if c.get("expect")))
        hits = sum(1 for r in res if r["hitRank"])
        print(f"recall@8 {hits}/{len(res)} = {hits / max(1, len(res)):.0%}")
        (out / "retrieval.json").write_text(json.dumps({"recallAt8": hits / max(1, len(res)), "cases": res}, ensure_ascii=False, indent=1), "utf-8")
        return

    async def one(c):
        async with sem:
            try:
                await run_case(c, out, a.force, only, os.environ.get("HISTORY_FROM"))
            except Exception as e:  # noqa: BLE001
                print(f"{c['id']} FAILED {type(e).__name__}: {e}", flush=True)

    await asyncio.gather(*(one(c) for c in cases))


asyncio.run(main())
