/**
 * SPIKE (LD-19.1), never merged. One encrypted entry of the outer document.
 *
 * Layout: [version 1][kind 1][salt 16][iv 12][AES-256-GCM ciphertext + tag 16]
 * Key per entry: HKDF-SHA-256(workspaceKey, salt, info "librediary/e2ee/entry/v1").
 * A fresh random salt per entry means each derived key seals one message, so the
 * random-IV limit of AES-GCM (2^32 messages per key) does not apply to the
 * workspace key. Associated data binds the entry to the workspace and the format,
 * not to the page, so server-side copies between pages keep working.
 */
export const ENTRY_VERSION = 1;
export const KIND_UPDATE = 0;
export const KIND_SNAPSHOT = 1;
export type EntryKind = typeof KIND_UPDATE | typeof KIND_SNAPSHOT;

const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const HEADER_LENGTH = 2 + SALT_LENGTH + IV_LENGTH;
const TAG_LENGTH = 16;
const INFO = new TextEncoder().encode('librediary/e2ee/entry/v1');

export const CONTENT_FORMAT = 2;

function buf(data: Uint8Array): ArrayBuffer {
  return new Uint8Array(data).buffer as ArrayBuffer;
}

export function associatedData(orgId: string, kind: EntryKind): Uint8Array {
  return new TextEncoder().encode(
    `LDE2E|v${ENTRY_VERSION}|fmt${CONTENT_FORMAT}|org:${orgId}|kind:${kind}`
  );
}

export class WorkspaceKey {
  private constructor(
    readonly orgId: string,
    private readonly hkdfKey: CryptoKey
  ) {}

  static async import(orgId: string, raw: Uint8Array): Promise<WorkspaceKey> {
    if (raw.length !== 32) throw new Error(`workspace key must be 32 bytes, got ${raw.length}`);
    const hkdfKey = await crypto.subtle.importKey('raw', buf(raw), 'HKDF', false, ['deriveKey']);
    return new WorkspaceKey(orgId, hkdfKey);
  }

  async entryKey(salt: Uint8Array, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
    return crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: buf(salt), info: buf(INFO) },
      this.hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      [usage]
    );
  }
}

export async function sealEntry(
  key: WorkspaceKey,
  kind: EntryKind,
  plaintext: Uint8Array
): Promise<Uint8Array> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const aes = await key.entryKey(salt, 'encrypt');
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: buf(associatedData(key.orgId, kind)) },
      aes,
      buf(plaintext)
    )
  );
  const out = new Uint8Array(HEADER_LENGTH + ct.length);
  out[0] = ENTRY_VERSION;
  out[1] = kind;
  out.set(salt, 2);
  out.set(iv, 2 + SALT_LENGTH);
  out.set(ct, HEADER_LENGTH);
  return out;
}

export class EntryError extends Error {}

/** Reads the kind without the key (it is in the clear, and covered by the tag through the associated data). */
export function entryKind(entry: Uint8Array): EntryKind {
  if (entry.length < HEADER_LENGTH + TAG_LENGTH) throw new EntryError('entry too short');
  if (entry[0] !== ENTRY_VERSION) throw new EntryError(`unknown entry version ${entry[0]}`);
  const kind = entry[1];
  if (kind !== KIND_UPDATE && kind !== KIND_SNAPSHOT)
    throw new EntryError(`unknown entry kind ${kind}`);
  return kind;
}

export async function openEntry(key: WorkspaceKey, entry: Uint8Array): Promise<Uint8Array> {
  const kind = entryKind(entry);
  const salt = entry.subarray(2, 2 + SALT_LENGTH);
  const iv = entry.subarray(2 + SALT_LENGTH, HEADER_LENGTH);
  const aes = await key.entryKey(salt, 'decrypt');
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: buf(iv), additionalData: buf(associatedData(key.orgId, kind)) },
        aes,
        buf(entry.subarray(HEADER_LENGTH))
      )
    );
  } catch {
    throw new EntryError('entry does not decrypt (wrong key or damaged)');
  }
}

export const ENTRY_OVERHEAD = HEADER_LENGTH + TAG_LENGTH;
