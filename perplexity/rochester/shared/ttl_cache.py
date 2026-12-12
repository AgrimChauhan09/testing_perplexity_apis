"""Bounded in-process TTL cache (port of server/shared/ttlCache.js)."""
from __future__ import annotations

import asyncio
import os
import re
import time
from typing import Any, Awaitable, Callable


def is_api_cache_disabled() -> bool:
    v = os.environ.get("DISABLE_API_CACHE")
    if v is None:
        v = os.environ.get("ROCHESTER_DISABLE_CACHE", "")
    v = str(v).strip()
    return v == "1" or bool(re.fullmatch(r"true", v, re.I))


class _Backing:
    def __init__(self, ttl_ms: float, max_entries: int):
        self.ttl = ttl_ms / 1000
        self.max = max_entries
        self.store: dict[Any, tuple[Any, float]] = {}

    def get(self, key):
        e = self.store.get(key)
        if e is None:
            return None
        if e[1] <= time.time():
            del self.store[key]
            return None
        del self.store[key]
        self.store[key] = e
        return e[0]

    def set(self, key, value):
        now = time.time()
        if len(self.store) >= self.max:
            for k in [k for k, e in self.store.items() if e[1] <= now]:
                del self.store[k]
            while len(self.store) >= self.max and self.store:
                del self.store[next(iter(self.store))]
        self.store[key] = (value, now + self.ttl)
        return value

    async def resolve(self, key, loader: Callable[[], Awaitable]):
        cached = self.get(key)
        if cached is not None:
            return await cached if isinstance(cached, asyncio.Future) else cached
        fut = asyncio.ensure_future(loader())
        self.set(key, fut)
        try:
            value = await fut
        except BaseException:
            self.store.pop(key, None)
            raise
        self.set(key, value)
        return value

    def clear(self):
        self.store.clear()

    @property
    def size(self):
        return len(self.store)


class TtlCache:
    """createTtlCache({ttlMs, maxEntries}): re-checks DISABLE_API_CACHE on each call."""

    def __init__(self, ttl_ms: float = 300_000, max_entries: int = 200):
        self.ttl_ms, self.max_entries = ttl_ms, max_entries
        self._backing: _Backing | None = None

    def _active(self) -> _Backing | None:
        if is_api_cache_disabled() or self.ttl_ms <= 0:
            return None
        if self._backing is None:
            self._backing = _Backing(self.ttl_ms, self.max_entries)
        return self._backing

    def get(self, key):
        b = self._active()
        return b.get(key) if b else None

    def set(self, key, value):
        b = self._active()
        return b.set(key, value) if b else value

    async def resolve(self, key, loader):
        b = self._active()
        return await b.resolve(key, loader) if b else await loader()

    def clear(self):
        b = self._active()
        if b:
            b.clear()
        self._backing = None

    @property
    def size(self):
        b = self._active()
        return b.size if b else 0


def create_ttl_cache(ttl_ms: float = 300_000, max_entries: int = 200) -> TtlCache:
    return TtlCache(ttl_ms, max_entries)
