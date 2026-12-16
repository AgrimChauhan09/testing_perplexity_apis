"""Platform FastAPI app (Python replacement of perplexity/server/index.js, in progress)."""
from __future__ import annotations

import json
import time
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from .companies import PERPLEXITY_ROOT, company_module_for

app = FastAPI(title="perplexity-backend")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
DIST = PERPLEXITY_ROOT / "dist"
COMPANY_SITES = PERPLEXITY_ROOT / "company-sites"


@app.get("/api/health")
async def health():
    return {"status": "ok", "backend": "python", "time": int(time.time() * 1000)}


@app.post("/api/perplexity/chat")
async def perplexity_chat(request: Request):
    try:
        payload = json.loads(await request.body() or b"{}")
    except ValueError:
        payload = {}
    client_id = payload.get("client_id") or payload.get("clientId") or ""
    company = company_module_for(client_id)
    if not company:
        return JSONResponse({"error": f"client {client_id!r} is not on the Python backend yet"}, status_code=501)

    async def stream():
        yield ": connected\n\n"
        async for chunk in company.handle_chat(payload):
            yield chunk

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache, no-transform", "Connection": "keep-alive", "X-Accel-Buffering": "no"})


if COMPANY_SITES.is_dir():
    app.mount("/company-sites", StaticFiles(directory=COMPANY_SITES, html=True), name="company-sites")
if (DIST / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")


@app.get("/{path:path}", include_in_schema=False)
async def spa(path: str):
    target = (DIST / path).resolve()
    if path and target.is_file() and DIST.resolve() in target.parents:
        return FileResponse(target)
    index = DIST / "index.html"
    return FileResponse(index) if index.is_file() else JSONResponse({"error": "frontend not built (npm run build)"}, status_code=404)
