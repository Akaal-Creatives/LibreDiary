/**
 * An app that is older than the stored keys: a cached copy from before an update. It must
 * update before it can use the keys, and must not tell the user "no access".
 */
import { ref } from 'vue';
import { E2EE_CLIENT_VERSION } from '@librediary/shared/utils';
import { isApiError } from './api';

/** How long an update may take before the app reloads without it */
const ACTIVATION_LIMIT_MS = 15_000;

export const updateRequired = ref(false);

/** The server names the lowest version that can use the stored keys. */
export function checkKeyFormats(minClientVersion: number | undefined): void {
  if (minClientVersion !== undefined && minClientVersion > E2EE_CLIENT_VERSION) {
    updateRequired.value = true;
  }
}

/** The server refused to hand out the keys to this version. */
export function noteRefusedClient(error: unknown): void {
  if (isApiError(error, 'CLIENT_TOO_OLD')) updateRequired.value = true;
}

/** Resolves when the worker took over, failed, or the time is up. */
function settled(worker: ServiceWorker): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ACTIVATION_LIMIT_MS);
    worker.addEventListener('statechange', () => {
      if (worker.state !== 'activated' && worker.state !== 'redundant') return;
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Get the new version of the app and load it. The service worker of the new version starts
 * at once (registerType autoUpdate): without the wait, the old one would answer the reload.
 */
export async function updateApp(): Promise<void> {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    await registration?.update();
    const next = registration?.installing ?? registration?.waiting;
    if (next) await settled(next);
  } catch (error) {
    console.error('Failed to update the app:', error);
  }
  window.location.reload();
}
