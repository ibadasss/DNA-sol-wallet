/**
 * Async primitives: sleep, exponential backoff with jitter, and bounded
 * concurrent batching. Used to stay under RPC rate limits during deep scans.
 */
import { logger } from './logger';

/** Resolve after `ms` milliseconds. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Split an array into chunks of at most `size`. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (size <= 0) {
    throw new Error('chunk size must be > 0');
  }
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

export interface BackoffOptions {
  readonly maxRetries: number;
  readonly baseMs: number;
  readonly maxMs: number;
  /** Human label used in log lines. */
  readonly label?: string;
  /** Decide whether a thrown error is worth retrying. Defaults to `isRetryableError`. */
  readonly isRetryable?: (error: unknown) => boolean;
}

/**
 * Heuristic for transient errors worth retrying: HTTP 429/5xx, timeouts,
 * socket resets, and the common Solana RPC rate-limit phrasing.
 */
export function isRetryableError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (
    msg.includes('429') ||
    msg.includes('too many requests') ||
    msg.includes('rate limit') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('socket hang up') ||
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504') ||
    msg.includes('connection refused')
  ) {
    return true;
  }
  // Solana JSON-RPC sometimes surfaces a numeric code on the error object.
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'number' && (code === 429 || (code >= 500 && code < 600))) {
    return true;
  }
  return false;
}

/**
 * Execute `fn`, retrying transient failures with exponential backoff + jitter.
 * Re-throws the last error once retries are exhausted or the error is fatal.
 */
export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  options: BackoffOptions,
): Promise<T> {
  const { maxRetries, baseMs, maxMs, label = 'operation' } = options;
  const isRetryable = options.isRetryable ?? isRetryableError;

  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      return await fn();
    } catch (error) {
      attempt += 1;
      if (attempt > maxRetries || !isRetryable(error)) {
        throw error;
      }
      const exp = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
      const jitter = Math.random() * exp * 0.25;
      const delay = Math.round(exp + jitter);
      const reason = error instanceof Error ? error.message : String(error);
      logger.warn(
        `[backoff] ${label} failed (attempt ${attempt}/${maxRetries}). Retrying in ${delay}ms. Reason: ${reason}`,
      );
      await sleep(delay);
    }
  }
}

/**
 * Map over `items` in sequential batches of `batchSize`, running each batch's
 * items concurrently and pausing `delayMs` between batches. Order of results
 * matches the input order. This is the core RPC-friendly throughput control.
 */
export async function mapInBatches<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
  opts: { batchSize: number; delayMs: number; onProgress?: (done: number, total: number) => void },
): Promise<R[]> {
  const { batchSize, delayMs, onProgress } = opts;
  const results: R[] = new Array<R>(items.length);
  const batches = chunk(
    items.map((item, index) => ({ item, index })),
    batchSize,
  );

  let done = 0;
  for (let b = 0; b < batches.length; b += 1) {
    const batch = batches[b];
    if (batch === undefined) {
      continue;
    }
    await Promise.all(
      batch.map(async ({ item, index }) => {
        results[index] = await worker(item, index);
      }),
    );
    done += batch.length;
    onProgress?.(done, items.length);
    if (b < batches.length - 1 && delayMs > 0) {
      await sleep(delayMs);
    }
  }
  return results;
}
