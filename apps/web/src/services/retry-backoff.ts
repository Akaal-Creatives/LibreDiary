/** First wait before a stopped replay tries again; it doubles up to the maximum. */
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 60_000;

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
