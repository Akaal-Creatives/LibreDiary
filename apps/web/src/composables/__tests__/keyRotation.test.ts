// The workspace gets a new key while a tab still has the old one. The server refuses what has
// the number of the old key and stores nothing. Real keys and real sealing: only the requests
// are replaced, by a server that keeps what it gets and checks the number as the real one does.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import * as Y from 'yjs';
import type { Page } from '@librediary/shared';
import {
  decrypt,
  deserialise,
  encrypt,
  generateKey,
  openFile,
  sealFile,
  serialise,
} from '@librediary/shared/crypto';
import { WaitingForKeyError, WorkspaceLockedError, workspaceCipher } from '../useWorkspaceCipher';
import { useDerivedSave } from '../useDerivedSave';
import { useOfflineQueue } from '../useOfflineQueue';
import { useEncryption } from '../useEncryption';
import { encryptionService } from '@/services/encryption.service';
import { pagesService, type DeviceCopyRequest } from '@/services/pages.service';
import { versionsService } from '@/services/versions.service';
import { templatesService } from '@/services/templates.service';
import { restoreVersion, readVersionContent } from '@/services/version-content';
import { readSavedCopy } from '@/services/saved-copy';
import { keepCopyOnServer, keyedHash } from '@/services/held-copy';
import { openWorkspaceFile, uploadWorkspaceFile } from '@/services/secure-files';
import { ApiError } from '@/services/api';
import { closeLocalDb, openLocalDb } from '@/services/local-db';
import { openLocalDoc, readLocalCopy } from '@/services/local-ydoc';
import { listPageDrafts, writePageDraft } from '@/services/page-body';
import { readBase, readHeldOffline, writeBase, writeHeldOffline } from '@/services/offline-base';
import { listUploads } from '@/services/upload-offline';
import { openEnvelopeState } from '@/services/e2ee-doc';
import { usePagesStore } from '@/stores/pages';
import { useTemplatesStore } from '@/stores/templates';
import { useUploadsStore } from '@/stores/uploads';
import { useAuthStore } from '@/stores/auth';
import {
  ORG,
  PNG,
  USER,
  checkKeyEpoch,
  fakeFileServer,
  fileOf,
  grantKey,
  lockWorkspace,
  ownPublicKey,
  rotateKey,
  signIn,
  unlockWith,
} from '@/test/encrypted-workspace';
import { cipherOf, textOf, write } from '@/test/envelope-pages';

const TEXT = '<p>a text that must not be lost</p>';
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const sealText = async (text: string, key: Uint8Array) =>
  toBase64(serialise(await encrypt(new TextEncoder().encode(text), key)));
const openText = async (sealed: string, key: Uint8Array) =>
  new TextDecoder().decode(await decrypt(deserialise(fromBase64(sealed)), key));

let first: Uint8Array;
let bodies: { htmlContent?: string | null; keyEpoch?: number }[];
const pageOf = (over: Partial<Page> = {}) =>
  ({ id: 'page-1', organizationId: ORG, title: 'Page', contentRevision: 1, ...over }) as Page;

/** Requests that arrived, also the refused ones. */
let requests: number;

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  setActivePinia(createPinia());
  signIn();
  first = await unlockWith();
  // The tab has the first key in memory from here on
  await useEncryption().getWorkspaceKey(ORG);
  bodies = [];
  requests = 0;
  vi.spyOn(pagesService, 'updatePage').mockImplementation(async (_org, _page, input) => {
    requests += 1;
    if (input.htmlContent !== undefined) checkKeyEpoch(input.keyEpoch);
    bodies.push(input);
    return {
      page: pageOf({ htmlContent: input.htmlContent ?? null, htmlKeyEpoch: input.keyEpoch }),
    };
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeLocalDb();
  vi.unstubAllGlobals();
});

const save = (htmlContent = TEXT) => usePagesStore().updatePageData('page-1', { htmlContent });
const reads = () => vi.mocked(encryptionService.getWorkspaceKeyShare);

describe('a save with the old key', () => {
  it('is refused, sealed again with the new key, and stored one time', async () => {
    const second = await rotateKey();
    const page = await save();
    expect(requests).toBe(2);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.keyEpoch).toBe(2);
    expect(await openText(bodies[0]!.htmlContent!, second)).toBe(TEXT);
    expect(page.htmlContent).toBe(TEXT);
    // The next one has the new key from the start
    await save();
    expect(requests).toBe(3);
  });

  it('empties a page under the new number', async () => {
    await rotateKey();
    await save('');
    expect(bodies).toEqual([{ htmlContent: '', keyEpoch: 2 }]);
  });

  it('stores nothing when this member has no share of the new key yet', async () => {
    await rotateKey({ hasShare: false });
    await expect(save()).rejects.toBeInstanceOf(WaitingForKeyError);
    expect(bodies).toEqual([]);
    expect(requests).toBe(1);
  });

  it('stores nothing, and does not go on, when the share is still that of the old key', async () => {
    const stale = await encryptionService.getWorkspaceKeyShare(ORG);
    await rotateKey();
    reads().mockResolvedValue(stale);
    await expect(save()).rejects.toBeInstanceOf(WaitingForKeyError);
    expect(bodies).toEqual([]);
    expect(requests).toBe(1);
  });

  it('tries one more time only, when the key changes again meanwhile', async () => {
    await rotateKey();
    const updatePage = vi.mocked(pagesService.updatePage).getMockImplementation()!;
    vi.mocked(pagesService.updatePage).mockImplementation(async (...args) => {
      if (args[2].keyEpoch === 2) await rotateKey();
      return updatePage(...args);
    });
    await expect(save()).rejects.toBeInstanceOf(WaitingForKeyError);
    expect(requests).toBe(2);
    expect(bodies).toEqual([]);
  });

  it('gives the error of the request when the share cannot be read', async () => {
    await rotateKey();
    reads().mockRejectedValue(new ApiError('NETWORK_ERROR', 'down'));
    await expect(save()).rejects.toMatchObject({ code: 'KEY_EPOCH_OUTDATED' });
    expect(bodies).toEqual([]);
  });

  it('sends nothing after a lock that came while the share was read', async () => {
    await rotateKey();
    const read = reads().getMockImplementation()!;
    reads().mockImplementation(async (...args) => {
      const share = await read(...args);
      lockWorkspace();
      return share;
    });
    await expect(save()).rejects.toBeInstanceOf(WorkspaceLockedError);
    expect(requests).toBe(1);
  });

  it.each([1, 2])('sends nothing when a lock comes during seal number %i', async (seal) => {
    await rotateKey();
    const real = crypto.subtle.encrypt.bind(crypto.subtle);
    let count = 0;
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args) => {
      const sealed = await real(...args);
      if (++count === seal) lockWorkspace();
      return sealed;
    });
    await expect(save()).rejects.toThrow();
    expect(requests).toBe(seal - 1);
    expect(bodies).toEqual([]);
  });

  it('two at the same time read the new share and are both stored', async () => {
    const second = await rotateKey();
    await Promise.all([save('<p>a</p>'), save('<p>b</p>')]);
    const texts = await Promise.all(bodies.map((body) => openText(body.htmlContent!, second)));
    expect(texts.sort()).toEqual(['<p>a</p>', '<p>b</p>']);
  });
});

describe('text that could not be saved while this member waits for the new key', () => {
  it('stays in the saved copy of a live page, and goes with the next flush', async () => {
    const derived = useDerivedSave({ readOnly: vi.fn(), notSynced: vi.fn() });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const second = await rotateKey({ hasShare: false });
    derived.queue('page-1', 'L1', TEXT, false);
    derived.allowSend();
    await derived.flush();
    expect(bodies).toEqual([]);

    grantKey();
    await derived.flush();
    expect(bodies).toHaveLength(1);
    expect(await openText(bodies[0]!.htmlContent!, second)).toBe(TEXT);
    derived.drop();
  });

  it('stays in the queue of captures, and goes when the share is there', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(encryptionService, 'getStatus').mockResolvedValue({
      isSetUp: true,
      publicKey: ownPublicKey(),
    } as never);
    const empty = pageOf({ htmlContent: '' });
    vi.spyOn(pagesService, 'getPage').mockResolvedValue({ page: empty });
    vi.spyOn(pagesService, 'createPage').mockResolvedValue({ page: empty });
    let queue!: ReturnType<typeof useOfflineQueue>;
    const wrapper = mount(
      defineComponent({
        setup() {
          queue = useOfflineQueue();
          return () => h('div');
        },
      })
    );
    await queue.enqueue({ title: 'Note', body: 'a captured line', parentId: null, orgId: ORG });
    const second = await rotateKey({ hasShare: false });
    expect(await queue.processQueue()).toBe(0);
    expect(bodies).toEqual([]);
    expect(queue.pending.value).toHaveLength(1);

    grantKey();
    expect(await queue.processQueue()).toBe(1);
    expect(queue.pending.value).toEqual([]);
    expect(bodies.at(-1)!.keyEpoch).toBe(2);
    expect(await openText(bodies.at(-1)!.htmlContent!, second)).toBe('<p>a captured line</p>');
    wrapper.unmount();
    localStorage.clear();
  });
});

describe('at number 1, with a server that names no number', () => {
  it('adds only keyEpoch 1 to the request of 1.34.0', async () => {
    const share = { ...(await encryptionService.getWorkspaceKeyShare(ORG)) } as Record<
      string,
      unknown
    >;
    delete share.keyEpoch;
    vi.restoreAllMocks();
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      urls.push(url);
      if (url.endsWith('/key-share')) return Response.json({ success: true, data: share });
      bodies.push(JSON.parse(String(init.body)));
      const page = pageOf({ htmlContent: bodies[0]!.htmlContent ?? null });
      return Response.json({ success: true, data: { page } });
    });
    await useEncryption().readWorkspaceKey(ORG, { fresh: true });
    const page = await save();
    expect(page.htmlContent).toBe(TEXT);
    expect(bodies).toEqual([{ htmlContent: expect.any(String), keyEpoch: 1 }]);
    expect(await openText(bodies[0]!.htmlContent!, first)).toBe(TEXT);
    expect(urls.filter((url) => url.includes('key-share'))).toEqual([
      expect.stringMatching(/\/key-share$/),
    ]);
  });
});

describe('an item is opened with the key that sealed it', () => {
  it('a page of the old key, and then the present key still seals', async () => {
    const second = await rotateKey();
    await save();
    const old = pageOf({ htmlContent: await sealText('old', first), htmlKeyEpoch: 1 });
    vi.spyOn(pagesService, 'getPage').mockResolvedValue({ page: old });
    expect((await usePagesStore().fetchPage('page-1', { fresh: true })).htmlContent).toBe('old');
    await save();
    expect(await openText(bodies.at(-1)!.htmlContent!, second)).toBe(TEXT);
  });

  it('the old key comes from the server in a tab that never had it, with one request', async () => {
    const second = await rotateKey();
    await useEncryption().readWorkspaceKey(ORG, { fresh: true });
    // As after a reload: only the present key is in memory
    const { privateKey, isUnlocked } = useEncryption();
    const own = privateKey.value!.slice();
    useEncryption().clearKeys();
    privateKey.value = own;
    isUnlocked.value = true;
    reads().mockClear();
    const { readWorkspaceKeyOf } = useEncryption();
    const found = await Promise.all([1, 1, 1].map((n) => readWorkspaceKeyOf(ORG, n)));
    for (const result of found) expect(result).toMatchObject({ kind: 'key', key: first });
    expect(reads().mock.calls.filter(([, number]) => number === 1)).toHaveLength(1);
    expect(await readWorkspaceKeyOf(ORG, 2)).toMatchObject({ key: second, keyEpoch: 2 });
  });

  it('a page of a newer key makes the tab read the share', async () => {
    const second = await rotateKey();
    const page = pageOf({ htmlContent: await sealText('new', second), htmlKeyEpoch: 2 });
    vi.spyOn(pagesService, 'getPage').mockResolvedValue({ page });
    expect((await usePagesStore().fetchPage('page-1', { fresh: true })).htmlContent).toBe('new');
  });

  it('a page of a key that this member has no share of shows as locked', async () => {
    const second = await rotateKey({ hasShare: false });
    const sealed = await sealText('new', second);
    const page = pageOf({ htmlContent: sealed, htmlKeyEpoch: 2 });
    vi.spyOn(pagesService, 'getPage').mockResolvedValue({ page });
    const store = usePagesStore();
    expect((await store.fetchPage('page-1', { fresh: true })).htmlContent).toBe(sealed);
    expect(store.isCiphertext('page-1')).toBe(true);
    // What the older key sealed is still readable
    expect(await useEncryption().readWorkspaceKeyOf(ORG, 1)).toMatchObject({ key: first });
  });

  it('never takes a share with another number than the one asked for', async () => {
    await rotateKey();
    await useEncryption().readWorkspaceKey(ORG, { fresh: true });
    await rotateKey();
    await useEncryption().readWorkspaceKey(ORG, { fresh: true });
    const { privateKey, isUnlocked } = useEncryption();
    const own = privateKey.value!.slice();
    useEncryption().clearKeys();
    privateKey.value = own;
    isUnlocked.value = true;
    const read = reads().getMockImplementation()!;
    reads().mockImplementation((org, number) => read(org, number === 1 ? 2 : number));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await useEncryption().readWorkspaceKeyOf(ORG, 1)).toEqual({ kind: 'notOpened' });
  });

  it('a lock zeroes the older keys too', async () => {
    await rotateKey();
    await useEncryption().readWorkspaceKey(ORG, { fresh: true });
    const old = await useEncryption().readWorkspaceKeyOf(ORG, 1);
    if (old.kind !== 'key') throw new Error('no key');
    lockWorkspace();
    expect(old.key.every((byte) => byte === 0)).toBe(true);
  });

  it('a file, by its path and by its id', async () => {
    const server = fakeFileServer();
    const second = await rotateKey();
    const old = server.put(await sealFile(PNG, first, ORG), 'a.png', 'image/png', true);
    const young = server.put(await sealFile(PNG, second, ORG), 'b.png', 'image/png', true, ORG, 2);
    for (const { info } of [old, young]) {
      for (const source of [{ path: info.url! }, { fileId: info.id }]) {
        const blob = await openWorkspaceFile(ORG, source);
        expect(new Uint8Array(await blob.arrayBuffer())).toEqual(PNG);
      }
    }
  });

  it('a saved copy and a version', async () => {
    await rotateKey();
    await useEncryption().readWorkspaceKey(ORG, { fresh: true });
    const htmlContent = await sealText('<p>old words</p>', first);
    const payload = toBase64(new TextEncoder().encode(htmlContent));
    const copy = vi.spyOn(pagesService, 'readSavedCopy');
    copy.mockResolvedValue({ format: 'HTML_ENVELOPE', payload, keyEpoch: 1 });
    const words = { kind: 'text', text: expect.stringContaining('old words') };
    expect(await readSavedCopy(ORG, 'page-1', { id: 'c' } as never, null)).toMatchObject(words);
    const version = { id: 'v', hasSavedText: true, htmlContent, htmlKeyEpoch: 1 } as never;
    vi.spyOn(versionsService, 'getVersion').mockResolvedValue(version);
    expect(await readVersionContent(ORG, 'page-1', version, null)).toMatchObject(words);
  });
});

describe('every other way to the server', () => {
  it('a restore of a version with text from the browser', async () => {
    const second = await rotateKey();
    const sent: { htmlContent?: string; keyEpoch?: number }[] = [];
    vi.spyOn(versionsService, 'restoreVersion').mockImplementation(async (_o, _p, _v, input) => {
      checkKeyEpoch(input.keyEpoch);
      sent.push(input);
      return { id: 'page-1', title: 'Page' };
    });
    await restoreVersion(ORG, 'page-1', 'v1', { expectedRevision: 1, restoreHtml: TEXT });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.keyEpoch).toBe(2);
    expect(await openText(sent[0]!.htmlContent!, second)).toBe(TEXT);
  });

  it('an upload: one file, which opens with the new key', async () => {
    const server = fakeFileServer();
    const second = await rotateKey();
    await uploadWorkspaceFile(ORG, fileOf(PNG));
    expect(server.stored).toHaveLength(1);
    expect(server.stored[0]!.info.keyEpoch).toBe(2);
    expect(await openFile(server.stored[0]!.bytes, second, ORG)).toEqual(PNG);
  });

  it('a device copy: its hash is made with the new key too', async () => {
    const second = await rotateKey();
    const sent: DeviceCopyRequest[] = [];
    vi.spyOn(pagesService, 'storeDeviceCopy').mockImplementation(async (_o, _p, input) => {
      checkKeyEpoch('keyEpoch' in input ? input.keyEpoch : undefined);
      sent.push(input);
      return { stored: true };
    });
    const html = TEXT;
    await keepCopyOnServer({ orgId: ORG, pageId: 'page-1' }, { kind: 'draft', id: 'd', html });
    expect(sent).toEqual([
      expect.objectContaining({
        format: 'HTML_ENVELOPE',
        keyEpoch: 2,
        contentHash: await keyedHash(second, new TextEncoder().encode(TEXT)),
      }),
    ]);
    expect(await openText(atob(sent[0]!.payload), second)).toBe(TEXT);
  });

  it('a page from a built-in template', async () => {
    useAuthStore().organizations[0]!.contentFormat = 2;
    const second = await rotateKey();
    const source = new Y.Doc();
    write(source, 'template text');
    vi.spyOn(templatesService, 'getBuiltInState').mockResolvedValue({
      state: toBase64(Y.encodeStateAsUpdate(source)),
    });
    const sent: { sealedState?: string; keyEpoch?: number }[] = [];
    vi.spyOn(templatesService, 'createPageFromTemplate').mockImplementation(
      async (_o, _t, input = {}) => {
        checkKeyEpoch(input.keyEpoch);
        sent.push(input);
        return { page: pageOf() };
      }
    );
    const store = useTemplatesStore();
    store.templates = [{ id: 't', isBuiltIn: true }] as never;
    await store.createPageFromTemplate('t');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.keyEpoch).toBe(2);
    const { doc } = await openEnvelopeState(fromBase64(sent[0]!.sealedState!), cipherOf(second));
    expect(textOf(doc)).toContain('template text');
  });
});

describe('an image that waited in the queue', () => {
  async function queued() {
    vi.stubGlobal('navigator', { onLine: false });
    const store = useUploadsStore();
    const id = await store.queueImage(fileOf(PNG), ORG, null);
    vi.stubGlobal('navigator', { onLine: true });
    return { store, id };
  }

  it('is one file after the key changed, and opens with the new key', async () => {
    const server = fakeFileServer();
    const { store } = await queued();
    expect((await listUploads(USER))[0]!.keyEpoch).toBe(1);
    const second = await rotateKey();
    expect((await store.sync())!.uploaded).toHaveLength(1);
    expect(server.stored).toHaveLength(1);
    expect(server.stored[0]!.info.keyEpoch).toBe(2);
    expect(await openFile(server.stored[0]!.bytes, second, ORG)).toEqual(PNG);
    // Other bytes, so another Idempotency-Key
    const keys = server.uploadFile.mock.calls.map((call) => call[4]);
    expect(new Set(keys).size).toBe(2);
  });

  it('is one file when it was stored before the change, and only the answer was lost', async () => {
    const server = fakeFileServer();
    const { store } = await queued();
    const upload = server.uploadFile.getMockImplementation()!;
    server.uploadFile.mockImplementationOnce(async (...args) => {
      await upload(...args);
      throw new ApiError('NETWORK_ERROR', 'down');
    });
    expect((await store.sync())!.stopped).toBe(true);
    await rotateKey();
    await useEncryption().readWorkspaceKey(ORG, { fresh: true });
    const result = (await store.sync())!;
    expect(server.stored).toHaveLength(1);
    expect(result.uploaded[0]!.url).toBe(server.stored[0]!.info.url);
    const blob = await openWorkspaceFile(ORG, { path: server.stored[0]!.info.url! });
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(PNG);
  });

  it('sends the same new bytes again when the answer after the change is lost', async () => {
    const server = fakeFileServer();
    const { store } = await queued();
    await rotateKey();
    const upload = server.uploadFile.getMockImplementation()!;
    server.uploadFile.mockImplementation(async (...args) => {
      const answer = await upload(...args);
      if (server.uploadFile.mock.calls.length === 2) throw new ApiError('NETWORK_ERROR', 'down');
      return answer;
    });
    expect((await store.sync())!.stopped).toBe(true);
    expect((await listUploads(USER))[0]!.keyEpoch).toBe(2);
    expect((await store.sync())!.uploaded).toHaveLength(1);
    expect(server.stored).toHaveLength(1);
  });

  it('stays in the queue while this member has no share of the new key', async () => {
    const server = fakeFileServer();
    const { store } = await queued();
    await rotateKey({ hasShare: false });
    const result = (await store.sync())!;
    expect(result).toMatchObject({ stopped: true, dropped: [], uploaded: [] });
    expect(server.stored).toHaveLength(0);
    expect(await listUploads(USER)).toHaveLength(1);
  });
});

describe('what this device kept under the old key', () => {
  const at = { userId: USER, orgId: ORG, pageId: 'page-1' };
  const target = async (lineage: string) => ({
    ...at,
    lineage,
    cipher: (await workspaceCipher(ORG))!,
  });

  it('opens after the change: a page copy, a draft, a base and a held copy', async () => {
    const before = await target('L1');
    const doc = new Y.Doc();
    const copy = await openLocalDoc(doc, before);
    write(doc, 'kept text');
    await copy.destroy();
    const state = Y.encodeStateAsUpdate(doc);
    const drafts = { ...at, encrypted: true, cipher: () => workspaceCipher(ORG) };
    await writePageDraft(drafts, 'd1', TEXT, 3);
    await writeBase(before, state, true);
    await writeHeldOffline(before, { device: state, base: state });

    await rotateKey();
    await useEncryption().readWorkspaceKey(ORG, { fresh: true });
    const after = await target('L1');
    expect(textOf((await readLocalCopy(after))!)).toContain('kept text');
    expect(await listPageDrafts(drafts)).toEqual([{ id: 'd1', html: TEXT, revision: 3 }]);
    expect(await readBase(after)).toEqual(state);
    expect(await readHeldOffline(after)).toMatchObject({ device: state, base: state });
  });

  it('is saved with its number, in the same record as the bytes', async () => {
    const before = await target('L1');
    const doc = new Y.Doc();
    const copy = await openLocalDoc(doc, before);
    write(doc, 'one');
    await copy.save();
    const db = await openLocalDb(USER);
    // The first key: the bytes alone, as every release before stored them
    expect(ArrayBuffer.isView(await db.get('encryptedDocs', `${ORG}/page-1@L1`))).toBe(true);
    await rotateKey();
    await useEncryption().readWorkspaceKey(ORG, { fresh: true });
    write(doc, 'two');
    await copy.destroy();
    expect(await db.get('encryptedDocs', `${ORG}/page-1@L1`)).toMatchObject({ keyEpoch: 2 });
    expect(textOf((await readLocalCopy(before))!)).toContain('two');
  });

  it('does not open with a key of another number', async () => {
    const before = await target('L1');
    await writeBase(before, new Uint8Array([1, 2, 3]), true);
    // The server lost the older share, and this tab never had the key
    await rotateKey();
    const own = useEncryption().privateKey.value!.slice();
    useEncryption().clearKeys();
    useEncryption().privateKey.value = own;
    useEncryption().isUnlocked.value = true;
    const read = reads().getMockImplementation()!;
    reads().mockImplementation(async (org, number) => {
      if (number === 1) throw new ApiError('KEY_SHARE_NOT_FOUND', 'No key share');
      return read(org, number);
    });
    await expect(readBase(await target('L1'))).rejects.toBeInstanceOf(WorkspaceLockedError);
  });
});

it('the test server refuses a wrong number (control)', async () => {
  await rotateKey();
  expect(() => checkKeyEpoch(1)).toThrow();
  expect(() => checkKeyEpoch(undefined)).toThrow();
  expect(() => checkKeyEpoch(2)).not.toThrow();
  expect(await generateKey()).toHaveLength(32);
});
