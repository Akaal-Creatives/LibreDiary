// The life of one open encrypted page: what it does when it ends in each possible way.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { ENVELOPE_ARRAY } from '@librediary/shared/utils';
import { cipherOf, textOf, write } from '@/test/envelope-pages';
import {
  EnvelopeSession,
  NoWorkspaceKeyError,
  type EnvelopeSessionOptions,
} from '../envelope-session';
import { announceKeyClear } from '../key-lifecycle';
import type { LocalDocPersistence } from '../local-ydoc';

beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => undefined));
afterEach(() => {
  announceKeyClear();
  vi.restoreAllMocks();
});

const entries = (session: EnvelopeSession) => session.envelope.getArray(ENVELOPE_ARRAY).length;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A device that keeps the last state of the envelope document when it is closed. */
function disk() {
  const kept = { state: null as Uint8Array | null, stopped: 0 };
  const openLocal = async (doc: Y.Doc): Promise<LocalDocPersistence> => {
    if (kept.state) Y.applyUpdate(doc, kept.state);
    return {
      key: 'copy',
      stop: async () => void kept.stopped++,
      destroy: async () => {
        await wait(10);
        kept.state = Y.encodeStateAsUpdate(doc);
      },
      hasUnsaved: false,
      save: async () => undefined,
      unsent: false,
      setUnsent: () => undefined,
    };
  };
  return { kept, openLocal };
}

const open = (over: Partial<EnvelopeSessionOptions> = {}) =>
  EnvelopeSession.open({
    key: 'page',
    cipher: async () => cipherOf(),
    maxEntryBytes: 1e6,
    readOnly: false,
    openLocal: async () => null,
    settings: { batchMs: 20, maxWaitMs: 20 },
    ...over,
  });

describe('EnvelopeSession', () => {
  it('seals nothing after the keys went, although an edit waited', async () => {
    const seal = vi.fn(cipherOf().seal);
    const onEditsLost = vi.fn();
    const session = await open({ cipher: async () => ({ ...cipherOf(), seal }), onEditsLost });
    write(session.inner, 'waits');
    announceKeyClear();
    await wait(80);
    expect(seal).not.toHaveBeenCalled();
    expect(entries(session)).toBe(0);
    expect(onEditsLost).toHaveBeenCalledOnce();
  });

  it('loads the copy only after the last session of the page wrote it', async () => {
    const { openLocal } = disk();
    const first = await open({ openLocal });
    write(first.inner, 'the last edit');
    void first.close();
    const second = await open({ openLocal });
    expect(textOf(second.inner)).toContain('the last edit');
  });

  it('ends the provider only after the last edit was sealed', async () => {
    const session = await open({ openLocal: disk().openLocal });
    write(session.inner, 'the last edit');
    const sealed: number[] = [];
    await session.close(() => sealed.push(entries(session)));
    expect(sealed).toEqual([1]);
  });

  it('says that edits may be lost when it closes with no copy and no answer', async () => {
    vi.useFakeTimers();
    try {
      const onEditsLost = vi.fn();
      const session = await open({ onEditsLost });
      session.setProvider({ synced: false, unsynced: 1 });
      write(session.inner, 'nobody has this');
      const closed = session.close();
      await vi.advanceTimersByTimeAsync(11_000);
      await closed;
      expect(onEditsLost).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens nothing without a key, and does not call it a lock of an open page', async () => {
    const openLocal = vi.fn(async () => null);
    const onAborted = vi.fn();
    const opening = open({ cipher: async () => null, openLocal, onAborted });
    await expect(opening).rejects.toThrow(NoWorkspaceKeyError);
    expect(openLocal).not.toHaveBeenCalled();
    expect(onAborted).not.toHaveBeenCalled();
  });

  it('opens nothing with a key that was cleared while it was read', async () => {
    const openLocal = vi.fn(async () => null);
    const onAborted = vi.fn();
    const cipher = async () => {
      announceKeyClear();
      return cipherOf(new Uint8Array(32));
    };
    await expect(open({ cipher, openLocal, onAborted })).rejects.toThrow();
    expect(openLocal).not.toHaveBeenCalled();
    expect(onAborted).toHaveBeenCalledOnce();
  });

  it('refuses to open when the keys go meanwhile', async () => {
    const opening = open({
      openLocal: async () => {
        announceKeyClear();
        return null;
      },
    });
    await expect(opening).rejects.toThrow();
  });
});
