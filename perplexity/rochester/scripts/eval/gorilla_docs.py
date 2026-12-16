"""Gorilla-bank helper: list indexed datasheets and dump a document's text from Milvus (read-only).

Run from perplexity/:
  python rochester/scripts/eval/gorilla_docs.py list  <out.json>                  # one row per document
  python rochester/scripts/eval/gorilla_docs.py dump  <documentId> <out.txt>       # whole document, page order
  python rochester/scripts/eval/gorilla_docs.py grep  <documentId> <regex> [ctx]   # matching lines (+context chars)
"""
from __future__ import annotations

import asyncio
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from rochester.env import load_env  # noqa: E402

load_env()
from rochester.rag_lib import search_milvus as sm  # noqa: E402


async def list_docs(out: str) -> None:
    cfg, client, _ = sm._deps(None)
    rows = await sm._query_all_sharded(client, sm._target_collections(None, cfg), "chunk_index == 0",
                                       ["document_id", "datasheet_url", "product_name", "manufacturer", "document_parts", "page_end"])
    seen, docs = set(), []
    for r in rows:
        if r.get("document_id") in seen:
            continue
        seen.add(r.get("document_id"))
        dp = r.get("document_parts")
        docs.append({"documentId": r.get("document_id"), "manufacturer": r.get("manufacturer") or "", "product": r.get("product_name") or "",
                     "url": r.get("datasheet_url") or "", "parts": (dp if isinstance(dp, list) else str(dp or "").split(","))[:12]})
    Path(out).write_text(json.dumps(docs, ensure_ascii=False), "utf-8")
    print(f"{len(docs)} documents → {out}")


async def _text(doc_id: str) -> str:
    rows = await sm.load_document_rows_milvus([doc_id])
    rows.sort(key=lambda r: (int(r.get("chunkIndex") or (r.get("metadata") or {}).get("chunkIndex") or 0)))
    out = []
    for r in rows:
        md = r.get("metadata") or {}
        out.append(f"\n--- p{md.get('page') or r.get('page')} {md.get('section') or ''}\n{r.get('text') or ''}")
    return "".join(out)


async def main() -> None:
    cmd = sys.argv[1]
    if cmd == "list":
        await list_docs(sys.argv[2])
    elif cmd == "dump":
        t = await _text(sys.argv[2])
        Path(sys.argv[3]).write_text(t, "utf-8")
        print(f"{len(t)} chars → {sys.argv[3]}")
    elif cmd == "grep":
        t = await _text(sys.argv[2])
        ctx = int(sys.argv[4]) if len(sys.argv) > 4 else 160
        for m in re.finditer(sys.argv[3], t, re.I):
            print("…" + t[max(0, m.start() - ctx): m.end() + ctx].replace("\n", " ⏎ ") + "…\n")
    await sm.close_clients()


asyncio.run(main())
