"""Live Milvus smoke check for the Python client: stats + one MPN-filtered query.

    python rochester/scripts/milvus_smoke.py [mpn_key]
"""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from rochester.milvus.schema import expr_string  # noqa: E402
from rochester.milvus.zilliz_client import ZillizClient, load_milvus_config  # noqa: E402


async def main(mpn: str) -> None:
    client = ZillizClient(load_milvus_config(target="rochester"))
    try:
        for c in client.cfg.collections:
            print(c, await client.stats(c))
            rows = await client.query(c, f"array_contains(mpns, {expr_string(mpn)})",
                                      ["chunk_id", "document_id", "product_name", "page", "mpns", "datasheet_url"], 3)
            for r in rows:
                print(" ", r["chunk_id"], r.get("product_name"), "p", r.get("page"), r.get("datasheet_url"),
                      "mpns:", (r.get("mpns") or [])[:4])
    finally:
        await client.aclose()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "stm32l151vc"))
