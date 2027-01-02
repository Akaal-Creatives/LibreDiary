/**
 * How the sync of an encrypted page (content format 2) reaches the workspace key: it can seal
 * and open entries, and never sees the key. useWorkspaceCipher makes the real one. This file
 * stands alone so that neither side loads the other, or Yjs, or libsodium.
 */
import type { EntryKind } from '@librediary/shared/utils';

export interface EntryCipher {
  /** The number of the one workspace key that this cipher uses: see envelopeDocumentName(). */
  readonly keyEpoch: number;
  seal(kind: EntryKind, bytes: Uint8Array): Promise<Uint8Array>;
  /**
   * @throws UnreadableEntryError when this entry can never open with the key of the workspace.
   * Any other error (locked, no answer from the server) says nothing about the entry: try again.
   */
  open(entry: Uint8Array): Promise<{ kind: EntryKind; bytes: Uint8Array }>;
}

/** The entry is damaged, of an unknown format, or sealed under another key. */
export class UnreadableEntryError extends Error {
  constructor(cause: unknown) {
    super('An entry of the encrypted page does not open', { cause });
    this.name = 'UnreadableEntryError';
  }
}
