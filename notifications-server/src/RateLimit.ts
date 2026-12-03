export interface BoundedRateLimiterOptions {
  windowMs?: number;
  maxBuckets?: number;
}

interface Bucket {
  attempts: number[];
  lastSeen: number;
}

/**
 * Fixed-window counter per key with bounded memory: expired buckets are pruned
 * lazily and the bucket count is capped by evicting the least recently seen key.
 */
export class BoundedRateLimiter {
  private readonly windowMs: number;
  private readonly maxBuckets: number;
  private readonly buckets = new Map<string, Bucket>();
  private lastPrune = 0;

  constructor(options: BoundedRateLimiterOptions = {}) {
    this.windowMs = options.windowMs ?? 60_000;
    this.maxBuckets = options.maxBuckets ?? 10_000;
  }

  public get size(): number {
    return this.buckets.size;
  }

  public tryConsume(key: string, limit: number, now: number = Date.now()): boolean {
    this.pruneExpired(now);
    let bucket = this.buckets.get(key);
    if (bucket) {
      bucket.attempts = bucket.attempts.filter(
        (timestamp) => now - timestamp < this.windowMs,
      );
      bucket.lastSeen = now;
      // Keep the Map in least-recently-seen order (move-to-end on touch) so
      // eviction below is O(1).
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
      if (bucket.attempts.length >= limit) {
        return false;
      }
    } else {
      if (this.buckets.size >= this.maxBuckets) {
        this.evictOldest();
      }
      bucket = { attempts: [], lastSeen: now };
      this.buckets.set(key, bucket);
    }
    bucket.attempts.push(now);
    return true;
  }

  private pruneExpired(now: number): void {
    if (now - this.lastPrune < this.windowMs) {
      return;
    }
    this.lastPrune = now;
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.lastSeen >= this.windowMs) {
        this.buckets.delete(key);
      }
    }
  }

  private evictOldest(): void {
    // The Map is kept in least-recently-seen order, so the first key is the
    // oldest and eviction does not need to scan every bucket.
    const oldest = this.buckets.keys().next();
    if (!oldest.done) {
      this.buckets.delete(oldest.value);
    }
  }
}
