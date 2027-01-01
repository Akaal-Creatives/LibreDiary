/**
 * What must happen just before the encryption keys leave memory. It stands alone, so that
 * useEncryption does not load what listens.
 */
const listeners = new Set<() => void>();

/**
 * Run `listener`, synchronously, each time before the keys are zeroed. Work that seals with a
 * key stops here: after it, a seal would use zeroes. What is opened goes in onKeysCleared().
 */
export function beforeKeysCleared(listener: () => void): void {
  listeners.add(listener);
}

/** Called by clearKeys(). A listener that fails must not keep the keys in memory. */
export function announceKeyClear(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.error('Something did not stop before the keys were cleared:', error);
    }
  }
}
