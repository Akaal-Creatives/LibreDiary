/**
 * Connection state of each open page, by document name. useCollaboration
 * writes it; the sync store reads it for the header status. It lives outside
 * both so that neither imports the other (the auth store imports
 * useCollaboration, and the sync store reads stores that import auth).
 */
import { shallowReactive } from 'vue';

/** Connection of one open page to the collaboration server. */
export interface DocSyncState {
  status: 'connecting' | 'connected' | 'disconnected';
  /** The page has edits the server has not confirmed yet. */
  unsynced: boolean;
}

export const docSyncStates = shallowReactive(new Map<string, DocSyncState>());

export function setDocSyncState(name: string, state: Partial<DocSyncState>): void {
  docSyncStates.set(name, {
    status: 'connecting',
    unsynced: false,
    ...docSyncStates.get(name),
    ...state,
  });
}

export function removeDocSyncState(name: string): void {
  docSyncStates.delete(name);
}
