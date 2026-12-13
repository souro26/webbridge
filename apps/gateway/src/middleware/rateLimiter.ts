export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export interface RateLimiter {
  consume(key: string): RateLimitResult;
}

interface BucketEntry {
  timestamps: number[];
}

/**
 * Sliding-window in-memory rate limiter for local/single-instance deployments.
 * Bounded by maxKeys to prevent unbounded memory growth under IP-spoof floods.
 */
export class SlidingWindowRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, BucketEntry>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
    private readonly now: () => number = () => Date.now(),
    private readonly maxKeys = 10_000,
  ) {}

  consume(key: string): RateLimitResult {
    const currentMs = this.now();
    const cutoff = currentMs - this.windowMs;

    let entry = this.buckets.get(key);
    if (!entry) {
      if (this.buckets.size >= this.maxKeys) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.buckets.delete(oldestKey);
        }
      }
      entry = { timestamps: [] };
      this.buckets.set(key, entry);
    }

    entry.timestamps = entry.timestamps.filter((ts) => ts > cutoff);

    if (entry.timestamps.length >= this.maxRequests) {
      const oldestInWindow = entry.timestamps[0] ?? currentMs;
      const retryAfterMs = Math.max(1000, oldestInWindow + this.windowMs - currentMs);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.ceil(retryAfterMs / 1000),
      };
    }

    entry.timestamps.push(currentMs);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - entry.timestamps.length),
      retryAfterSec: 0,
    };
  }
}
