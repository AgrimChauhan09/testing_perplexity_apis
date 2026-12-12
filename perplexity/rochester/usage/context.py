"""Per-turn usage context (port of server/usage/usageContext.js) on a contextvar: every upstream call made while a chat
turn runs is tagged with that turn's user, session, tier and route."""
from __future__ import annotations

import contextvars
import secrets
import time

CLIENT_ID = "rochester-electronics"
APP = "rochester"
_ctx: contextvars.ContextVar[dict | None] = contextvars.ContextVar("rochester_usage_ctx", default=None)


def get_usage_context() -> dict | None:
    return _ctx.get()


def new_turn_context(user: dict | None = None, **extra) -> dict:
    """`user` comes from the Node platform (x-usage-user header: userId, userEmail, sessionId, turnId) or is a guest."""
    u = user or {}
    ctx = {"turnId": u.get("turnId") or f"turn_{int(time.time() * 1000):x}_{secrets.token_hex(4)}", "startedAt": int(time.time() * 1000),
           "clientId": CLIENT_ID, "app": APP, "userId": u.get("userId") or "guest", "userEmail": u.get("userEmail") or "",
           "sessionId": u.get("sessionId") or "", "searchMode": "", "route": "", "query": "", "calls": 0, "errorSeen": False}
    ctx.update(extra)
    return ctx


def set_usage_context(ctx: dict | None):
    return _ctx.set(ctx)


def update_usage_context(**patch) -> None:
    ctx = _ctx.get()
    if ctx is not None:
        ctx.update({k: v for k, v in patch.items() if v is not None})
