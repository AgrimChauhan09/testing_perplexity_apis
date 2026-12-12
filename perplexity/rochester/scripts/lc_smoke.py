"""LangChain layer smoke: retriever (Milvus) + one full graph turn. python scripts/lc_smoke.py"""
import asyncio, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from rochester.env import load_env
load_env()
from rochester.lc.graph import build_chat_graph
from rochester.lc.retriever import RochesterDatasheetRetriever


async def main():
    docs = await RochesterDatasheetRetriever(top_k=4, options={"requestedPart": "LM358DR"}).ainvoke("LM358DR input offset voltage")
    print("retriever docs:", len(docs))
    for d in docs[:3]:
        print("  -", d.metadata.get("productName"), "| p.", d.metadata.get("page"), "|", d.page_content[:90].replace("\n", " "))
    graph = build_chat_graph()
    out = await graph.ainvoke({"question": "hi", "messages": [{"role": "user", "content": "hi"}]})
    print("greeting:", out.get("answer"))
    q = "What is the typical input offset voltage of LM358DR?"
    out = await graph.ainvoke({"question": q, "messages": [{"role": "user", "content": q}]})
    print("route:", out.get("route"), "part:", out.get("part"), "docs:", len(out.get("documents") or []))
    print(out.get("answer", "")[:900])

asyncio.run(main())
