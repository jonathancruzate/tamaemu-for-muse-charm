// Bounded retry with exponential backoff for the load path. A single
// transient failure (a dropped chunk fetch, a slow first action call on
// the Charm) must recover by itself instead of surfacing as "try again".

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Return false to stop retrying this error immediately. */
  shouldRetry?: (error: unknown) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 3);
  const base = options.baseDelayMs ?? 400;
  const cap = options.maxDelayMs ?? 4000;
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1) break;
      if (options.shouldRetry && !options.shouldRetry(error)) break;
      const delay = Math.min(cap, base * 2 ** attempt);
      // Small jitter so parallel chunk retries do not stampede together.
      await sleep(delay + Math.random() * delay * 0.25);
    }
  }
  throw lastError;
}

/** HTTP statuses worth another attempt; other 4xx will fail the same way. */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}
