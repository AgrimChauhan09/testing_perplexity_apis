/** Bounded in-process TTL cache for live search + crawl results. */

export function createTtlCache({ ttlMs = 300_000, maxEntries = 200 } = {}) {
  const store = new Map();

  const evictExpired = (now) => {
    for (const [key, entry] of store) {
      if (entry.expiresAt <= now) store.delete(key);
    }
  };

  return {
    get(key) {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        store.delete(key);
        return undefined;
      }
      // Refresh recency so the oldest key evicted below is the least used one.
      store.delete(key);
      store.set(key, entry);
      return entry.value;
    },
    set(key, value) {
      const now = Date.now();
      if (store.size >= maxEntries) {
        evictExpired(now);
        while (store.size >= maxEntries) {
          const oldest = store.keys().next();
          if (oldest.done) break;
          store.delete(oldest.value);
        }
      }
      store.set(key, { value, expiresAt: now + ttlMs });
      return value;
    },
    /** Share one in-flight promise between concurrent identical lookups. */
    async resolve(key, loader) {
      const cached = this.get(key);
      if (cached !== undefined) return cached;
      const pending = loader();
      this.set(key, pending);
      try {
        const value = await pending;
        this.set(key, Promise.resolve(value));
        return value;
      } catch (err) {
        store.delete(key);
        throw err;
      }
    },
    clear() {
      store.clear();
    },
    get size() {
      return store.size;
    },
  };
}
