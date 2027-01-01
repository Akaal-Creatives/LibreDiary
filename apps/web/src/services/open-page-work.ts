/**
 * The encrypted pages that are open in this tab, for a lock or a sign-out that the member asks
 * for: their last edits are in this tab only, and the local data goes next. It stands alone,
 * so that the encryption and the sign-out do not load the code of the pages.
 */

/** How long a lock or a sign-out waits for the last edits. */
const FINISH_LIMIT_MS = 3_000;

interface PageWork {
  /** Take no more edits, seal the last ones, and wait until the server has them. */
  finish(limitMs: number): Promise<void>;
}

const open = new Set<PageWork>();

export const openPageWork = {
  add: (work: PageWork) => void open.add(work),
  remove: (work: PageWork) => void open.delete(work),
  any: () => open.size > 0,
  /** Never rejects and never takes longer than the limit: a lock must go on. */
  async finish(limitMs = FINISH_LIMIT_MS): Promise<void> {
    await Promise.all(
      [...open].map((work) =>
        work.finish(limitMs).catch((error: unknown) => {
          console.error('The last edits of an encrypted page were not sent:', error);
        })
      )
    );
  },
};
