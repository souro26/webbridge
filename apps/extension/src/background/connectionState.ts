export const RECONNECT_BASE_MS = 2_000;
export const RECONNECT_MAX_MS = 30_000;
export const RECONNECT_MIN_MS = 500;

/**
 * Computes bounded exponential backoff with +/- 20% jitter.
 * Never returns below RECONNECT_MIN_MS or above RECONNECT_MAX_MS * 1.2.
 */
export function calculateBackoffMs(attempt: number, randomValue = Math.random()): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const exponential = Math.min(RECONNECT_BASE_MS * 2 ** safeAttempt, RECONNECT_MAX_MS);
  const jitterFactor = 1 + (randomValue * 2 - 1) * 0.2;
  return Math.max(RECONNECT_MIN_MS, Math.round(exponential * jitterFactor));
}
