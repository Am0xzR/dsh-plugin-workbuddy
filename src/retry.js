import { sleep } from './util.js';

/** Bounded exponential backoff with jitter; honors Retry-After up to the cap. */
export function computeDelay(attempt, { baseDelayMs, maxDelayMs }, random = Math.random, retryAfterMs) {
  const exponent = Math.max(0, attempt - 1);
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
  const jittered = Math.floor(ceiling * (0.5 + 0.5 * random()));
  return Math.min(maxDelayMs, Math.max(jittered, Number.isFinite(retryAfterMs) ? retryAfterMs : 0));
}

/**
 * Retry an idempotent operation. `retryIf` decides which failures are safe to
 * repeat; attempts counts retries after the first call.
 */
export async function withRetry(operation, options) {
  const {
    maxRetries, baseDelayMs, maxDelayMs, signal, retryIf,
    onRetry, sleepFn = sleep, random = Math.random,
  } = options;
  let retries = 0;
  for (;;) {
    try {
      return await operation(retries);
    } catch (error) {
      if (retries >= maxRetries || signal?.aborted || !retryIf(error, retries)) throw error;
      retries += 1;
      const delay = computeDelay(retries, { baseDelayMs, maxDelayMs }, random, error?.retryAfterMs);
      onRetry?.(error, retries, delay);
      await sleepFn(delay, signal);
    }
  }
}
