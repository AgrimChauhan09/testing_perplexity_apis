/**
 * L1 Cache — interface layer
 *
 * Auto-selects backend based on environment:
 *   REDIS_URL set  →  Redis (local Docker or AWS ElastiCache)
 *   REDIS_URL unset →  In-memory Map with TTL (Render / no-Docker mode)
 *
 * Interface is identical in both modes:
 *   cache.get(key)                    → string | null
 *   cache.set(key, value, ttlSeconds) → void
 *   cache.del(key)                    → void
 *   cache.has(key)                    → boolean
 *
 * AWS swap: set REDIS_URL=rediss://your-elasticache-endpoint:6379
 *           No other file needs to change.
 */

import { createClient } from "redis";

// ── In-memory fallback ────────────────────────────────────────────────────────

class InMemoryCache {
  constructor() {
    /** @type {Map<string, { value: string, expiresAt: number | null }>} */
    this._store = new Map();
    setInterval(() => this._evict(), 5 * 60 * 1000).unref();
  }

  async get(key) {
    const entry = this._store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
      this._store.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key, value, ttlSeconds = 0) {
    const expiresAt =
      ttlSeconds && ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : null;
    this._store.set(key, { value, expiresAt });
  }

  async del(key) {
    this._store.delete(key);
  }

  async has(key) {
    return (await this.get(key)) !== null;
  }

  _evict() {
    const now = Date.now();
    for (const [key, entry] of this._store) {
      if (entry.expiresAt !== null && now > entry.expiresAt) {
        this._store.delete(key);
      }
    }
  }

  get size() { return this._store.size; }
  clear()    { this._store.clear(); }
}

// ── Redis backend ─────────────────────────────────────────────────────────────

class RedisCache {
  constructor(redisUrl) {
    this._url    = redisUrl;
    this._client = null;
    this._ready  = false;
  }

  async _connect() {
    if (this._client) return;
    this._client = createClient({ url: this._url });
    this._client.on("error", (err) =>
      console.error("[Cache/Redis] connection error:", err.message)
    );
    await this._client.connect();
    this._ready = true;
    console.log(`[Cache/Redis] Connected → ${this._url}`);
  }

  async get(key) {
    try {
      await this._connect();
      return await this._client.get(key); // returns string | null
    } catch (err) {
      console.warn("[Cache/Redis] get() error:", err.message);
      return null;
    }
  }

  async set(key, value, ttlSeconds = 0) {
    try {
      await this._connect();
      if (ttlSeconds && ttlSeconds > 0) {
        await this._client.set(key, value, { EX: ttlSeconds });
      } else {
        await this._client.set(key, value);
      }
    } catch (err) {
      console.warn("[Cache/Redis] set() error:", err.message);
    }
  }

  async del(key) {
    try {
      await this._connect();
      await this._client.del(key);
    } catch (err) {
      console.warn("[Cache/Redis] del() error:", err.message);
    }
  }

  async has(key) {
    return (await this.get(key)) !== null;
  }

  get size() { return -1; } // Redis doesn't count in O(1) — use DBSIZE separately
}

// ── Lazy backend selection ────────────────────────────────────────────────────
// Env vars are read on FIRST call (after dotenv.config() has run in index.js),
// not at import time. This guarantees the correct backend is always used.

let _backend = null;

function getBackend() {
  if (_backend) return _backend;
  if (process.env.REDIS_URL) {
    _backend = new RedisCache(process.env.REDIS_URL);
    console.log(`[Cache] Using Redis → ${process.env.REDIS_URL}`);
  } else {
    _backend = new InMemoryCache();
    console.log("[Cache] Using in-memory Map (set REDIS_URL to use Redis)");
  }
  return _backend;
}

export const cache = {
  get:  (key)                     => getBackend().get(key),
  set:  (key, value, ttlSeconds)  => getBackend().set(key, value, ttlSeconds),
  del:  (key)                     => getBackend().del(key),
  has:  (key)                     => getBackend().has(key),
  get size()                      { return getBackend().size; },
  clear()                         { return getBackend().clear?.(); },
};
