import { ApiError } from './api';

/** First wait before a stopped replay tries again; it doubles up to the maximum. */
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;

/** The longest wait that a Retry-After header can ask for. */
const RETRY_AFTER_MAX_MS = 5 * 60_000;

/**
 * How long to wait after a refused or lost request: what the server asked for,
 * between one second and five minutes. Without that, a wait that grows with `tries`.
 */
export function retryDelayMs(error: unknown, tries = 0): number {
  const asked = error instanceof ApiError ? error.retryAfterMs : undefined;
  if (asked === undefined) return Math.min(RETRY_BASE_MS * 2 ** tries, RETRY_MAX_MS);
  return Math.min(Math.max(asked, 1_000), RETRY_AFTER_MAX_MS);
}

/** One pending retry at a time, with a growing wait. */
export function createRetryBackoff(retry: () => void) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delay = RETRY_BASE_MS;

  return {
    schedule(): void {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        retry();
      }, delay);
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    },
    cancel(): void {
      if (timer) clearTimeout(timer);
      timer = null;
      delay = RETRY_BASE_MS;
    },
  };
}
