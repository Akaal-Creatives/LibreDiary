// @vitest-environment jsdom
// Held copies of a live page, with the real schema of the editor.
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
  afterEach,
  vi,
  type MockInstance,
} from 'vitest';
import { decrypt, deserialise } from '@librediary/shared/crypto';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import type { Schema } from '@tiptap/pm/model';
import { prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import { i18n } from '@/i18n';
import TiptapEditor from '@/components/editor/TiptapEditor.vue';
import {
  analyseHeld,
  deviceLabel,
  finishHeld,
  keepCopyOnServer,
  keyedHash,
  type HeldSource,
} from '../held-copy';
import { blockEntriesOfYjs } from '../content-merge';
import { pagesService } from '../pages.service';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import { ORG, lockWorkspace, signIn, unlockWith } from '@/test/encrypted-workspace';

let wrapper: VueWrapper;
let schema: Schema;

beforeAll(async () => {
  setActivePinia(createPinia());
  wrapper = mount(TiptapEditor, { global: { plugins: [i18n], stubs: { Teleport: true } } });
  await flushPromises();
  schema = (wrapper.vm as unknown as InstanceType<typeof TiptapEditor>).editor!.schema;
});
afterAll(() => wrapper.unmount());

const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });

function docOf(...texts: string[]): Y.Doc {
  return prosemirrorJSONToYDoc(schema, { type: 'doc', content: texts.map(para) }, 'default');
}

function liveOf(...texts: string[]) {
  const doc = docOf(...texts);
  const entries = blockEntriesOfYjs(doc, schema);
  doc.destroy();
  return entries;
}

describe('analyseHeld', () => {
  it('a device copy whose blocks are all in the page holds nothing new', () => {
    const doc = docOf('A', 'B');
    const source: HeldSource = { kind: 'device', doc };
    const result = analyseHeld(source, schema, liveOf('A', 'B', 'C'), 7);
    expect(result.nothingNew).toBe(true);
  });

  it('a device copy with a block that the page lacks has something new, and is partial', () => {
    const doc = docOf('A', 'extra');
    const result = analyseHeld({ kind: 'device', doc }, schema, liveOf('A', 'B'), 7);
    expect(result.nothingNew).toBe(false);
    expect(result.partial).toBe(true);
    expect(result.entries.map((entry) => entry.key)).toHaveLength(2);
  });

  it('a device copy with an annotation is not "nothing new"', () => {
    const doc = docOf('A');
    doc.getMap('annotations').set('img.png|n1', '{}');
    const result = analyseHeld({ kind: 'device', doc }, schema, liveOf('A'), 7);
    expect(result.textNothingNew).toBe(true);
    expect(result.hasMarks).toBe(true);
    expect(result.nothingNew).toBe(false);
  });

  it('a draft is a full body, and says when nobody changed the page after it was written', () => {
    const source: HeldSource = {
      kind: 'draft',
      id: 'd1',
      html: '<p>A</p><p>mine</p>',
      revision: 4,
    };
    // The adoption raised the revision by one
    expect(analyseHeld(source, schema, liveOf('A', 'B'), 5).unchangedSince).toBe(true);
    expect(analyseHeld(source, schema, liveOf('A', 'B'), 6).unchangedSince).toBe(false);
    expect(
      analyseHeld({ ...source, revision: undefined }, schema, liveOf('A', 'B'), 5).unchangedSince
    ).toBe(false);
    expect(analyseHeld(source, schema, liveOf('A', 'B'), 5).partial).toBe(false);
  });

  it('a draft that equals the page holds nothing new', () => {
    const source: HeldSource = { kind: 'draft', id: 'd1', html: '<p>A</p><p>B</p>' };
    expect(analyseHeld(source, schema, liveOf('A', 'B'), 5).nothingNew).toBe(true);
  });
});

describe('a draft is only equal when it is equal', () => {
  const draft = (html: string): HeldSource => ({ kind: 'draft', id: 'd1', html });

  it('asks about a draft that leaves a block out of the page', () => {
    expect(analyseHeld(draft('<p>A</p>'), schema, liveOf('A', 'B'), 5).nothingNew).toBe(false);
  });

  it('asks about a draft that has the blocks in another order', () => {
    expect(analyseHeld(draft('<p>B</p><p>A</p>'), schema, liveOf('A', 'B'), 5).nothingNew).toBe(
      false
    );
  });
});

describe('keepCopyOnServer', () => {
  const PAGE = { orgId: ORG, pageId: 'page-1' };
  const decode = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  let store: MockInstance<typeof pagesService.storeDeviceCopy>;
  const sent = () => store.mock.calls.map((call) => call[2]);

  beforeEach(() => {
    setActivePinia(createPinia());
    signIn({ [ORG]: false });
    store = vi.spyOn(pagesService, 'storeDeviceCopy').mockResolvedValue({ stored: true });
  });
  afterEach(() => {
    lockWorkspace();
    vi.restoreAllMocks();
  });

  it('sends a device copy as plain Yjs state in a plain workspace, with no hash of its own', async () => {
    await keepCopyOnServer(PAGE, { kind: 'device', doc: docOf('A') }, { reason: 'RESTORE' });
    const [request] = sent();
    expect(request).toMatchObject({ format: 'YJS_PLAIN', reason: 'RESTORE' });
    expect(request).not.toHaveProperty('contentHash');
    expect(request).not.toHaveProperty('keyEpoch');
    const copy = new Y.Doc();
    Y.applyUpdate(copy, decode(request!.payload));
    expect(blockEntriesOfYjs(copy, schema)).toHaveLength(1);
  });

  it('sends a draft as plain text in a plain workspace', async () => {
    await keepCopyOnServer(PAGE, { kind: 'draft', id: 'd', html: '<p>hi</p>' });
    expect(sent()[0]!.format).toBe('HTML_PLAIN');
    expect(atob(sent()[0]!.payload)).toBe('<p>hi</p>');
  });

  it('sends nothing while the workspace is locked', async () => {
    signIn();
    await expect(
      keepCopyOnServer(PAGE, { kind: 'device', doc: docOf('A') })
    ).rejects.toBeInstanceOf(WorkspaceLockedError);
    expect(store).not.toHaveBeenCalled();
  });

  it('sends nothing when the page was left before the copy was ready', async () => {
    const beforeSend = () => {
      throw new Error('left');
    };
    const source = { kind: 'device', doc: docOf('A') } as const;
    await expect(keepCopyOnServer(PAGE, source, { beforeSend })).rejects.toThrow('left');
    expect(store).not.toHaveBeenCalled();
  });

  it('seals a device copy with a keyed hash in an encrypted workspace, never a plain one', async () => {
    signIn();
    const key = await unlockWith();
    const doc = docOf('A');
    await keepCopyOnServer(PAGE, { kind: 'device', doc });
    const [request] = sent();
    const plain = Y.encodeStateAsUpdate(doc);
    expect(request).toMatchObject({
      format: 'YJS_CLIENT_ENCRYPTED',
      keyEpoch: 1,
      contentHash: await keyedHash(key, plain),
    });
    expect(await decrypt(deserialise(decode(request!.payload)), key)).toEqual(plain);
  });
});

describe('keyedHash', () => {
  it('is stable for one key and content, and differs with the key', async () => {
    const a = new Uint8Array(32).fill(1);
    const b = new Uint8Array(32).fill(2);
    const content = new TextEncoder().encode('same');
    expect(await keyedHash(a, content)).toBe(await keyedHash(a, content));
    expect(await keyedHash(a, content)).not.toBe(await keyedHash(b, content));
  });
});

describe('deviceLabel', () => {
  it('names the browser and the date, within 80 characters', () => {
    const label = deviceLabel('Mozilla/5.0 Firefox/130.0', new Date('2026-12-06T10:00:00Z'));
    expect(label).toContain('Firefox');
    expect(label).toContain('06/12/2026');
    expect(label.length).toBeLessThanOrEqual(80);
  });
});

describe('finishHeld', () => {
  it('keeps on the server first, then changes the page, then removes from the device', async () => {
    const order: string[] = [];
    await finishHeld({
      keep: async () => void order.push('keep'),
      change: () => (order.push('change'), { added: 1, doubled: 0, skipped: 0 }),
      remove: async () => void order.push('remove'),
    });
    expect(order).toEqual(['keep', 'change', 'remove']);
  });

  it('changes nothing and removes nothing when the server does not confirm', async () => {
    const change = vi.fn();
    const remove = vi.fn();
    await expect(
      finishHeld({ keep: () => Promise.reject(new Error('offline')), change, remove })
    ).rejects.toThrow('offline');
    expect(change).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps the copy on the device when the change fails', async () => {
    const remove = vi.fn();
    await expect(
      finishHeld({
        keep: async () => undefined,
        change: () => {
          throw new Error('editor gone');
        },
        remove,
      })
    ).rejects.toThrow('editor gone');
    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps the copy on the device when a place changed meanwhile, so that the member can compare again', async () => {
    const remove = vi.fn();
    const counts = await finishHeld({
      keep: async () => undefined,
      change: () => ({ added: 0, doubled: 0, skipped: 1 }),
      remove,
    });
    expect(counts.skipped).toBe(1);
    expect(remove).not.toHaveBeenCalled();
  });
});
