/** The number of the first key of a workspace, and of all that names no number. */
export const FIRST_KEY_EPOCH = 1;

/**
 * A workspace key and its number, which are never apart. The server cannot see which key sealed
 * something: content of an old key that is sent with the new number could never be read again.
 * So the number comes only from the share that gave the key.
 */
export interface WorkspaceKey {
  readonly key: Uint8Array;
  readonly keyEpoch: number;
}

/** What a workspace key sealed, with the number of that key. */
export interface Sealed<T> {
  sealed: T;
  keyEpoch: number;
}
