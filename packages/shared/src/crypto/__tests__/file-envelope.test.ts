import { describe, it, expect } from 'vitest';
import {
  decrypt,
  deserialise,
  encrypt,
  generateKey,
  openFile,
  sealFile,
  serialise,
} from '../index.js';
import { FILE_ENVELOPE_OVERHEAD, isSealedFile } from '../../utils/file-envelope.js';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const ORG = 'org-1';

describe('file envelope', () => {
  it('gives the original bytes back and never shows the magic bytes of the file', async () => {
    const key = await generateKey();
    const sealed = await sealFile(PNG, key, ORG);

    expect(isSealedFile(sealed)).toBe(true);
    expect(sealed.slice(0, 4)).not.toEqual(PNG.slice(0, 4));
    expect(Buffer.from(sealed).includes(Buffer.from(PNG.slice(0, 8)))).toBe(false);
    expect(await openFile(sealed, key, ORG)).toEqual(PNG);
  });

  it('adds exactly the overhead that the size limits allow for', async () => {
    const sealed = await sealFile(PNG, await generateKey(), ORG);
    expect(sealed.length).toBe(PNG.length + FILE_ENVELOPE_OVERHEAD);
  });

  it('opens an empty file', async () => {
    const key = await generateKey();
    const sealed = await sealFile(new Uint8Array(), key, ORG);
    expect(isSealedFile(sealed)).toBe(true);
    expect(await openFile(sealed, key, ORG)).toEqual(new Uint8Array());
  });

  it('uses a new salt and IV for each file', async () => {
    const key = await generateKey();
    const a = await sealFile(PNG, key, ORG);
    const b = await sealFile(PNG, key, ORG);
    expect(a.slice(5, 33)).not.toEqual(b.slice(5, 33));
  });

  it('does not encrypt with the workspace key itself', async () => {
    const key = await generateKey();
    const sealed = await sealFile(PNG, key, ORG);
    const direct = { version: 1, iv: sealed.slice(21, 33), ciphertext: sealed.slice(33) };
    await expect(decrypt(direct, key)).rejects.toThrow();
  });

  it('refuses another key, another workspace and a changed byte', async () => {
    const key = await generateKey();
    const sealed = await sealFile(PNG, key, ORG);
    await expect(openFile(sealed, await generateKey(), ORG)).rejects.toThrow();
    await expect(openFile(sealed, key, 'org-2')).rejects.toThrow();
    for (const at of [6, 22, sealed.length - 1]) {
      const changed = sealed.slice();
      changed[at]! ^= 1;
      await expect(openFile(changed, key, ORG)).rejects.toThrow();
    }
  });

  it('refuses a key that was cleared or has the wrong length', async () => {
    await expect(sealFile(PNG, new Uint8Array(32), ORG)).rejects.toThrow('cleared');
    await expect(sealFile(PNG, new Uint8Array(16).fill(1), ORG)).rejects.toThrow('32 bytes');
  });

  it('does not take a readable file or an old envelope for a sealed file', async () => {
    const key = await generateKey();
    const old = serialise(await encrypt(PNG, key));
    expect(deserialise(old).version).toBe(1);
    expect(isSealedFile(old)).toBe(false);
    expect(isSealedFile(PNG)).toBe(false);
    expect(isSealedFile(new Uint8Array())).toBe(false);
    await expect(openFile(old, key, ORG)).rejects.toThrow('not a sealed file');
  });

  it('does not take a short or unknown header for a sealed file', async () => {
    const sealed = await sealFile(new Uint8Array(), await generateKey(), ORG);
    expect(isSealedFile(sealed.slice(0, -1))).toBe(false);
    const later = sealed.slice();
    later[4] = 2;
    expect(isSealedFile(later)).toBe(false);
  });
});
