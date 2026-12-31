/**
 * Whose encryption keys may be in the memory of this tab. The auth store sets it, and it
 * outlives an expired session. A module of its own, because the auth store and useEncryption
 * both need it.
 */
let userId: string | null = null;

export const keyHolder = () => userId;

export function setKeyHolder(next: string): void {
  userId = next;
}
