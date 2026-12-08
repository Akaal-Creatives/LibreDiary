// The throwaway read of a live page: an expired session must end it with its own error.
import { describe, it, expect, vi } from 'vitest';
import * as Y from 'yjs';

const hocuspocus = vi.hoisted(() => ({ destroyed: 0 }));
vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: class {
    constructor(options: { token: () => Promise<string> }) {
      void options.token().catch(() => {});
    }
    destroy() {
      hocuspocus.destroyed += 1;
    }
  },
}));
const tokens = vi.hoisted(() => ({ getWsToken: vi.fn() }));
vi.mock('@/composables/useCollaboration', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getWebSocketUrl: () => 'ws://test',
  getWsToken: tokens.getWsToken,
}));

import { SessionExpiredError } from '@/composables/useCollaboration';
import { readServerState, syncFromServer } from '../server-sync';

describe('a read when the session has expired', () => {
  it('rejects at once with the session error, not a time-out', async () => {
    tokens.getWsToken.mockRejectedValue(new SessionExpiredError());
    await expect(readServerState('org/page/line')).rejects.toBeInstanceOf(SessionExpiredError);
    expect(hocuspocus.destroyed).toBe(1);
  });

  it('keeps other token errors as errors', async () => {
    tokens.getWsToken.mockRejectedValue(new Error('network'));
    await expect(syncFromServer(new Y.Doc(), 'org/page/line')).rejects.toThrow('network');
  });
});
