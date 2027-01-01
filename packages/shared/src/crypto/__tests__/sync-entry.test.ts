import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { generateKey, openFile, openSyncEntry, sealFile, sealSyncEntry } from '../index.js';
import {
  ENTRY_HEADER_BYTES,
  ENTRY_IV_BYTES,
  ENTRY_KIND_SNAPSHOT,
  ENTRY_KIND_UPDATE,
  ENTRY_OVERHEAD_BYTES,
  ENTRY_SALT_BYTES,
  ENTRY_TAG_BYTES,
  SyncEntryError,
  readEntryKind,
} from '../../utils/sync-entry.js';

interface FrozenEntries {
  organizationId: string;
  workspaceKey: string;
  entries: { kind: number; plaintext: string; entry: string }[];
}

// Made with node:crypto from the layout and the key derivation, not with sealSyncEntry()
const frozen = JSON.parse(
  readFileSync(new URL('./kat/sync-entry-v1.json', import.meta.url), 'utf8')
) as FrozenEntries;
const bytes = (base64: string) => new Uint8Array(Buffer.from(base64, 'base64'));

const ORG = 'org-1';
const TEXT = new TextEncoder().encode('the text of a page');
let key: Uint8Array;

beforeAll(async () => {
  key = await generateKey();
});

describe('sync entry', () => {
  it.each([ENTRY_KIND_UPDATE, ENTRY_KIND_SNAPSHOT] as const)(
    'gives the bytes and the kind %i back, and shows only the kind',
    async (kind) => {
      const entry = await sealSyncEntry(key, ORG, kind, TEXT);
      expect(readEntryKind(entry)).toBe(kind);
      expect(entry.length).toBe(TEXT.length + ENTRY_OVERHEAD_BYTES);
      expect(Buffer.from(entry).includes(Buffer.from(TEXT))).toBe(false);
      expect(await openSyncEntry(key, ORG, entry)).toEqual({ kind, bytes: TEXT });
    }
  );

  it('opens the frozen entries', async () => {
    expect(frozen.entries).toHaveLength(3);
    for (const { kind, plaintext, entry } of frozen.entries) {
      expect(
        await openSyncEntry(bytes(frozen.workspaceKey), frozen.organizationId, bytes(entry))
      ).toEqual({ kind, bytes: bytes(plaintext) });
    }
  });

  it('uses a new salt and a new IV for each entry', async () => {
    const a = await sealSyncEntry(key, ORG, ENTRY_KIND_UPDATE, TEXT);
    const b = await sealSyncEntry(key, ORG, ENTRY_KIND_UPDATE, TEXT);
    const ivAt = 2 + ENTRY_SALT_BYTES;
    expect(a.slice(2, ivAt)).not.toEqual(b.slice(2, ivAt));
    expect(a.slice(ivAt, ENTRY_HEADER_BYTES)).not.toEqual(b.slice(ivAt, ENTRY_HEADER_BYTES));
  });

  it('refuses another workspace and another key', async () => {
    const entry = await sealSyncEntry(key, ORG, ENTRY_KIND_UPDATE, TEXT);
    await expect(openSyncEntry(key, 'org-2', entry)).rejects.toThrow(SyncEntryError);
    await expect(openSyncEntry(await generateKey(), ORG, entry)).rejects.toThrow(SyncEntryError);
  });

  it.each([
    ['version', () => 0],
    ['kind', () => 1],
    ['salt', () => 2],
    ['last byte of the salt', () => 1 + ENTRY_SALT_BYTES],
    ['IV', () => 2 + ENTRY_SALT_BYTES],
    ['last byte of the IV', () => 1 + ENTRY_SALT_BYTES + ENTRY_IV_BYTES],
    ['ciphertext', () => ENTRY_HEADER_BYTES],
    ['tag', (length: number) => length - ENTRY_TAG_BYTES],
    ['last byte of the tag', (length: number) => length - 1],
  ])('refuses a flipped bit in the %s', async (_region, at) => {
    const entry = await sealSyncEntry(key, ORG, ENTRY_KIND_UPDATE, TEXT);
    entry[at(entry.length)]! ^= 1;
    await expect(openSyncEntry(key, ORG, entry)).rejects.toThrow(SyncEntryError);
  });

  it.each([
    [ENTRY_KIND_UPDATE, ENTRY_KIND_SNAPSHOT],
    [ENTRY_KIND_SNAPSHOT, ENTRY_KIND_UPDATE],
  ] as const)('does not open kind %i as kind %i', async (kind, other) => {
    const entry = await sealSyncEntry(key, ORG, kind, TEXT);
    entry[1] = other;
    expect(readEntryKind(entry)).toBe(other);
    await expect(openSyncEntry(key, ORG, entry)).rejects.toThrow(SyncEntryError);
  });

  it('refuses to seal a kind that no reader knows', async () => {
    await expect(sealSyncEntry(key, ORG, 2 as never, TEXT)).rejects.toThrow(SyncEntryError);
  });

  it('refuses a key that was cleared, and does not blame the entry for it', async () => {
    const entry = await sealSyncEntry(key, ORG, ENTRY_KIND_UPDATE, TEXT);
    const cleared = new Uint8Array(32);
    await expect(sealSyncEntry(cleared, ORG, ENTRY_KIND_UPDATE, TEXT)).rejects.toThrow('cleared');
    const refusal = await openSyncEntry(cleared, ORG, entry).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal).not.toBeInstanceOf(SyncEntryError);
  });

  it('copies the key before it waits', async () => {
    const own = key.slice();
    const sealing = sealSyncEntry(own, ORG, ENTRY_KIND_UPDATE, TEXT);
    own.fill(0);
    expect((await openSyncEntry(key, ORG, await sealing)).bytes).toEqual(TEXT);
  });

  it('does not share keys with sealed files', async () => {
    const entry = await sealSyncEntry(key, ORG, ENTRY_KIND_UPDATE, TEXT);
    const file = await sealFile(TEXT, key, ORG);
    await expect(openSyncEntry(key, ORG, file)).rejects.toThrow();
    await expect(openFile(entry, key, ORG)).rejects.toThrow();
  });
});
