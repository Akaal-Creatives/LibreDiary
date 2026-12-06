// @vitest-environment jsdom
// The adoption on open: what is sent, and what is never sent.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import type { Schema } from '@tiptap/pm/model';
import { prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import { i18n } from '@/i18n';
import TiptapEditor from '@/components/editor/TiptapEditor.vue';

const service = vi.hoisted(() => ({
  getContentState: vi.fn(),
  adoptPage: vi.fn(),
  markNeedsChoice: vi.fn(),
}));
vi.mock('../pages.service', () => ({ pagesService: service }));

import { ApiError } from '../api';
import { adoptOnOpen, deviceCopyInResult, hasMarks, resetAdoptionOff } from '../page-adoption';
import { blocksOfYjs, docFromState } from '../content-merge';

let wrapper: VueWrapper;
let schema: Schema;

beforeAll(async () => {
  setActivePinia(createPinia());
  wrapper = mount(TiptapEditor, { global: { plugins: [i18n], stubs: { Teleport: true } } });
  await flushPromises();
  schema = (wrapper.vm as unknown as InstanceType<typeof TiptapEditor>).editor!.schema;
});
afterAll(() => wrapper.unmount());

const para = (text: string) => ({
  type: 'paragraph',
  content: text ? [{ type: 'text', text }] : undefined,
});

function docOf(texts: string[], annotations: Record<string, string> = {}): Y.Doc {
  const doc = prosemirrorJSONToYDoc(
    schema,
    { type: 'doc', content: texts.length ? texts.map(para) : [para('')] },
    'default'
  );
  for (const [key, value] of Object.entries(annotations)) doc.getMap('annotations').set(key, value);
  return doc;
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const bytesOf = (data: string) => new Uint8Array(Buffer.from(data, 'base64'));

/** The server's answer for a page whose Yjs state is `doc`. */
function serverHas(doc: Y.Doc | null, revision = 4) {
  service.getContentState.mockResolvedValue({
    syncState: 'LEGACY',
    contentRevision: revision,
    yjsLineage: null,
    yjsState: doc ? base64(Y.encodeStateAsUpdate(doc)) : null,
    stateDigest: doc ? 'state-digest' : 'none',
    htmlDigest: 'html-digest',
  });
}

const context = (html: string, overrides: Record<string, unknown> = {}) => ({
  orgId: 'org-1',
  pageId: 'page-1',
  schema,
  html,
  revision: 4,
  syncState: 'LEGACY' as const,
  deviceDoc: null,
  ...overrides,
});

beforeEach(() => {
  vi.resetAllMocks();
  resetAdoptionOff();
  service.adoptPage.mockResolvedValue({
    syncState: 'SYNCED',
    yjsLineage: 'L-new',
    contentRevision: 5,
  });
  service.markNeedsChoice.mockResolvedValue({ syncState: 'NEEDS_CHOICE', contentRevision: 4 });
});

describe('a clean case', () => {
  it('ONLY_HTML: sends a state that shows the saved text, with the annotations of the old one', async () => {
    serverHas(docOf([], { 'img-1': 'drawing' }));

    const result = await adoptOnOpen(context('<p>Saved</p>'));

    expect(result).toMatchObject({ kind: 'adopted', lineage: 'L-new', outcome: 'ONLY_HTML' });
    const [orgId, pageId, request, key] = service.adoptPage.mock.calls[0]!;
    expect([orgId, pageId]).toEqual(['org-1', 'page-1']);
    expect(request).toMatchObject({
      expectedRevision: 4,
      outcome: 'ONLY_HTML',
      stateDigest: 'state-digest',
      htmlDigest: 'html-digest',
    });
    expect(key).toEqual(expect.stringMatching(/^adopt-/));
    const sent = docFromState(bytesOf(request.yjsState));
    expect(blocksOfYjs(sent, schema)).toEqual(blocksOfYjs(docOf(['Saved']), schema));
    expect(sent.getMap('annotations').get('img-1')).toBe('drawing');
  });

  it.each([
    ['EQUAL', '<p>Same</p>', () => docOf(['Same'])],
    ['ONLY_YJS', '', () => docOf(['Only state'])],
    ['BOTH_EMPTY', '<p></p>', () => docOf([])],
  ])('%s: sends no bytes', async (outcome, html, doc) => {
    serverHas(doc());

    const result = await adoptOnOpen(context(html));

    expect(result).toMatchObject({ kind: 'adopted', outcome });
    const request = service.adoptPage.mock.calls[0]![2];
    expect(request.outcome).toBe(outcome);
    expect(request).not.toHaveProperty('yjsState');
  });

  it('repeats one request after a network failure, with the same key', async () => {
    serverHas(docOf(['Same']));
    service.adoptPage
      .mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'down'))
      .mockResolvedValueOnce({ syncState: 'SYNCED', yjsLineage: 'L-new', contentRevision: 5 });

    const result = await adoptOnOpen(context('<p>Same</p>'));

    expect(result.kind).toBe('adopted');
    expect(service.adoptPage).toHaveBeenCalledTimes(2);
    expect(service.adoptPage.mock.calls[0]![3]).toBe(service.adoptPage.mock.calls[1]![3]);
  });
});

describe('copies that differ', () => {
  it('asks for a choice, and never picks a winner', async () => {
    serverHas(docOf(['State text']));

    const result = await adoptOnOpen(context('<p>Saved text</p>'));

    expect(result).toEqual({ kind: 'needs-choice' });
    expect(service.markNeedsChoice).toHaveBeenCalledWith('org-1', 'page-1', 4);
    expect(service.adoptPage).not.toHaveBeenCalled();
  });

  it('does not ask again for a page that already waits', async () => {
    serverHas(docOf(['State text']));

    await adoptOnOpen(context('<p>Saved text</p>', { syncState: 'NEEDS_CHOICE' }));

    expect(service.markNeedsChoice).not.toHaveBeenCalled();
    expect(service.adoptPage).not.toHaveBeenCalled();
  });
});

describe('what is never changed', () => {
  it('a revision that moved between the two reads: nothing is sent', async () => {
    serverHas(docOf(['Same']), 9);

    expect(await adoptOnOpen(context('<p>Same</p>'))).toEqual({ kind: 'conflict' });
    expect(service.adoptPage).not.toHaveBeenCalled();
    expect(service.markNeedsChoice).not.toHaveBeenCalled();
  });

  it.each(['adoptPage', 'markNeedsChoice'] as const)(
    'a 409 from %s means fetch again',
    async (name) => {
      serverHas(name === 'adoptPage' ? docOf(['Same']) : docOf(['Other']));
      service[name].mockRejectedValue(new ApiError('CONTENT_CHANGED', 'x'));

      expect(await adoptOnOpen(context('<p>Same</p>'))).toEqual({ kind: 'conflict' });
    }
  );

  it('a ciphertext (locked workspace) is neither classified nor sent', async () => {
    serverHas(docOf(['Same']));
    const sealed = btoa(String.fromCharCode(1, ...new Array(40).fill(7)));

    expect(await adoptOnOpen(context(sealed))).toEqual({ kind: 'skipped', reason: 'unsupported' });
    expect(service.adoptPage).not.toHaveBeenCalled();
    expect(service.markNeedsChoice).not.toHaveBeenCalled();
  });

  it('a state with a root this app does not know is neither classified nor sent', async () => {
    const doc = docOf(['Same']);
    doc.getMap('from-the-future').set('a', 1);
    serverHas(doc);

    expect(await adoptOnOpen(context('<p>Same</p>'))).toEqual({
      kind: 'skipped',
      reason: 'unsupported',
    });
    expect(service.adoptPage).not.toHaveBeenCalled();
  });

  it('a state with a body beside saved text that has none is a difference, not an adoption', async () => {
    serverHas(docOf(['Frozen']));

    const result = await adoptOnOpen(context('<p>Saved</p>'));

    expect(result.kind).toBe('needs-choice');
  });

  it('asks no more once the server says that adoption is off', async () => {
    service.getContentState.mockRejectedValue(new ApiError('ADOPTION_OFF', 'off'));

    expect(await adoptOnOpen(context('<p>x</p>'))).toEqual({ kind: 'skipped', reason: 'off' });
    expect(await adoptOnOpen(context('<p>x</p>'))).toEqual({ kind: 'skipped', reason: 'off' });
    expect(service.getContentState).toHaveBeenCalledTimes(1);
  });

  it('a page that is no case for it is skipped, and any other error is thrown', async () => {
    service.getContentState.mockRejectedValueOnce(new ApiError('PAGE_NOT_ADOPTABLE', 'canvas'));
    expect(await adoptOnOpen(context('<p>x</p>'))).toEqual({
      kind: 'skipped',
      reason: 'not-adoptable',
    });

    service.getContentState.mockRejectedValueOnce(new ApiError('INTERNAL_ERROR', 'boom'));
    await expect(adoptOnOpen(context('<p>x</p>'))).rejects.toThrow('boom');
  });

  it('never changes the device copy that it was given', async () => {
    serverHas(docOf([], { 'img-1': 'drawing' }));
    const device = docOf(['Typed before'], { 'img-2': 'mine' });
    const before = Y.encodeStateAsUpdate(device);

    const result = await adoptOnOpen(context('<p>Saved</p>', { deviceDoc: device }));

    expect(result).toMatchObject({ kind: 'adopted', deviceCopyProven: false });
    expect(Buffer.from(Y.encodeStateAsUpdate(device))).toEqual(Buffer.from(before));
    // Its text is not in the state that was sent
    const sent = docFromState(bytesOf(service.adoptPage.mock.calls[0]![2].yjsState));
    expect(blocksOfYjs(sent, schema).join('')).not.toContain('Typed before');
  });
});

describe('a canvas that is stored as a document', () => {
  const canvasDoc = () => {
    const doc = new Y.Doc();
    doc.getMap('canvas-elements').set('e1', 'box');
    return doc;
  };

  it('is never adopted, however empty its text: its elements are the work', async () => {
    serverHas(canvasDoc());

    expect(await adoptOnOpen(context('<p></p>'))).toEqual({
      kind: 'skipped',
      reason: 'not-adoptable',
    });
    expect(service.adoptPage).not.toHaveBeenCalled();
    expect(service.markNeedsChoice).not.toHaveBeenCalled();
  });

  it('is not adopted when only the device copy holds elements', async () => {
    serverHas(docOf(['Same']));

    const result = await adoptOnOpen(context('<p>Same</p>', { deviceDoc: canvasDoc() }));

    expect(result).toEqual({ kind: 'skipped', reason: 'not-adoptable' });
    expect(service.adoptPage).not.toHaveBeenCalled();
  });
});

describe('a refusal of the server', () => {
  it('is no failure of the app: the page stays on the saved-text path', async () => {
    serverHas(docOf(['Same']));
    service.adoptPage.mockRejectedValue(new ApiError('ADOPTION_REFUSED', 'no'));

    expect(await adoptOnOpen(context('<p>Same</p>'))).toEqual({
      kind: 'skipped',
      reason: 'unsupported',
    });
  });
});

describe('the proof that a device copy is in the result', () => {
  it('holds when all its text is in the result and it has no annotation the result lacks', () => {
    expect(deviceCopyInResult(docOf(['plan body']), docOf(['The plan body is here']))).toBe(true);
    expect(deviceCopyInResult(docOf(['a'], { x: '1' }), docOf(['a'], { x: '1', y: '2' }))).toBe(
      true
    );
  });

  it('fails for a text that the result lacks', () => {
    expect(deviceCopyInResult(docOf(['only here']), docOf(['something else']))).toBe(false);
  });

  it('fails for an annotation that the result lacks', () => {
    expect(deviceCopyInResult(docOf(['a'], { x: '1' }), docOf(['a']))).toBe(false);
    expect(deviceCopyInResult(docOf(['a'], { x: '1' }), docOf(['a'], { y: '1' }))).toBe(false);
  });

  it('tells a copy with marks from a copy without', () => {
    expect(hasMarks(docOf(['a'], { x: '1' }))).toBe(true);
    expect(hasMarks(docOf(['a']))).toBe(false);
  });
});
