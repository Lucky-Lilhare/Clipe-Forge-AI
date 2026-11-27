/**
 * Swappable rate-limit store interface.
 * Default implementation uses an in-memory fixed/sliding window map that can be
 * replaced cleanly with Redis or another distributed store via `setRateLimitStore()`.
 */
export class MemoryRateLimitStore {
  constructor({ cleanupIntervalMs = 60000 } = {}) {
    this.buckets = new Map();
    if (cleanupIntervalMs > 0) {
      this.cleanupTimer = setInterval(() => this.pruneExpired(), cleanupIntervalMs);
      this.cleanupTimer.unref?.();
    }
  }

  async increment(key, windowMs) {
    const now = Date.now();
    const ttl = Math.max(100, Number(windowMs) || 60000);
    const existing = this.buckets.get(key);

    if (!existing || existing.resetAt <= now) {
      const fresh = { count: 1, resetAt: now + ttl };
      this.buckets.set(key, fresh);
      return fresh;
    }

    existing.count += 1;
    return existing;
  }

  async get(key) {
    const entry = this.buckets.get(key);
    if (!entry || entry.resetAt <= Date.now()) {
      this.buckets.delete(key);
      return null;
    }
    return entry;
  }

  async reset(key) {
    this.buckets.delete(key);
  }

  async clear() {
    this.buckets.clear();
  }

  pruneExpired() {
    const now = Date.now();
    for (const [k, entry] of this.buckets.entries()) {
      if (entry.resetAt <= now) {
        this.buckets.delete(k);
      }
    }
  }

  stopCleanup() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }
}

let activeStore = new MemoryRateLimitStore();

export function getRateLimitStore() {
  return activeStore;
}

export function setRateLimitStore(store) {
  if (!store || typeof store.increment !== 'function') {
    throw new Error('Rate limit store must implement increment(key, windowMs).');
  }
  activeStore = store;
  return activeStore;
}

export async function clearRateLimitStore() {
  if (typeof activeStore.clear === 'function') {
    await activeStore.clear();
  }
}
