// @vitest-environment jsdom
// The choice on the compare screen: what is shown, what is sent, and what is never sent.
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
const cipher = vi.hoisted(() => ({
  currentWorkspaceKey: vi.fn(),
  encryptContent: vi.fn(),
  sealAndSend: vi.fn(),
}));
vi.mock('@/composables/useWorkspaceCipher', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  currentWorkspaceKey: cipher.currentWorkspaceKey,
  sealAndSend: cipher.sealAndSend,
}));
vi.mock('@/composables/useEncryption', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  onKeysCleared: vi.fn(),
  useEncryption: () => ({ encryptContent: cipher.encryptContent }),
}));

const hooks = vi.hoisted(() => ({
  htmlOverride: null as string | null,
  stateOverride: null as Uint8Array | null,
}));
vi.mock('@tiptap/core', async (original) => {
  const real = await original<Record<string, unknown>>();
  const realHtml = real.getHTMLFromFragment as (...args: unknown[]) => string;
  return {
    ...real,
    getHTMLFromFragment: (...args: unknown[]) => hooks.htmlOverride ?? realHtml(...args),
  };
});
vi.mock('../content-merge', async (original) => {
  const real = await original<Record<string, unknown>>();
  const realBuild = real.buildStateFromBlocks as (...args: unknown[]) => Uint8Array;
  return {
    ...real,
    buildStateFromBlocks: (...args: unknown[]) => hooks.stateOverride ?? realBuild(...args),
  };
});

import { ApiError } from '../api';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import { applyChoice, loadCopies } from '../page-choice';
import { resetAdoptionOff } from '../page-adoption';
import { blocksOfHtml, blocksOfYjs, docFromState } from '../content-merge';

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

function docOf(texts: string[], annotations: Record<string, string> = {}): Y.Doc {
  const doc = prosemirrorJSONToYDoc(schema, { type: 'doc', content: texts.map(para) }, 'default');
  for (const [key, value] of Object.entries(annotations)) doc.getMap('annotations').set(key, value);
  return doc;
}
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const html = (texts: string[]) => texts.map((text) => `<p>${text}</p>`).join('');

function serverHas(doc: Y.Doc | null, revision = 4) {
  service.getContentState.mockResolvedValue({
    syncState: 'NEEDS_CHOICE',
    contentRevision: revision,
    yjsLineage: null,
    yjsState: doc ? base64(Y.encodeStateAsUpdate(doc)) : null,
    stateDigest: 'state-digest',
    htmlDigest: 'html-digest',
  });
}

const context = (savedHtml: string, overrides: Record<string, unknown> = {}) => ({
  orgId: 'org-1',
  pageId: 'page-1',
  schema,
  html: savedHtml,
  revision: 4,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  hooks.htmlOverride = null;
  hooks.stateOverride = null;
  resetAdoptionOff();
  cipher.currentWorkspaceKey.mockResolvedValue({ kind: 'plain' });
  service.adoptPage.mockResolvedValue({
    syncState: 'SYNCED',
    yjsLineage: 'lineage-1',
    contentRevision: 5,
  });
});

describe('loadCopies', () => {
  it('gives the blocks of both copies when they differ', async () => {
    serverHas(docOf(['Older', 'Shared']));
    const loaded = await loadCopies(context(html(['Saved', 'Shared'])));
    expect(loaded.kind).toBe('ready');
    if (loaded.kind !== 'ready') return;
    expect(loaded.saved).toEqual(blocksOfHtml(html(['Saved', 'Shared']), schema));
    expect(loaded.older).toEqual(
      blocksOfYjs(docFromState(Y.encodeStateAsUpdate(docOf(['Older', 'Shared']))), schema)
    );
  });

  it('says so when the copies are the same now, and when one is gone', async () => {
    serverHas(docOf(['Same']));
    expect((await loadCopies(context(html(['Same'])))).kind).toBe('not-different');
    serverHas(null);
    expect((await loadCopies(context(html(['Saved'])))).kind).toBe('not-different');
  });

  it('answers a changed page with a conflict, and leaves a canvas alone', async () => {
    serverHas(docOf(['Older']), 9);
    expect((await loadCopies(context(html(['Saved'])))).kind).toBe('conflict');
    serverHas(docOf(['Older']));
    const canvas = docOf(['Older']);
    canvas.getMap('canvas-elements').set('e1', 'box');
    serverHas(canvas);
    expect(await loadCopies(context(html(['Saved'])))).toEqual({
      kind: 'skipped',
      reason: 'not-adoptable',
    });
  });
});

describe('applyChoice', () => {
  it('sends the chosen blocks as a state and as text, with the annotations carried over', async () => {
    serverHas(docOf(['Older', 'Shared'], { 'note-1': 'text' }));
    const chosen = blocksOfHtml(html(['Saved', 'Shared']), schema);

    const result = await applyChoice(context(html(['Saved', 'Shared'])), chosen);

    expect(result).toEqual({ kind: 'applied', lineage: 'lineage-1' });
    const [, , request, key] = service.adoptPage.mock.calls[0]!;
    expect(request.outcome).toBe('CHOICE');
    expect(request).toMatchObject({
      expectedRevision: 4,
      stateDigest: 'state-digest',
      htmlDigest: 'html-digest',
    });
    expect(key).toMatch(/^adopt-/);
    const sent = docFromState(new Uint8Array(Buffer.from(request.yjsState, 'base64')));
    expect(blocksOfYjs(sent, schema)).toEqual(chosen);
    expect(sent.getMap('annotations').get('note-1')).toBe('text');
    expect(blocksOfHtml(request.htmlContent, schema)).toEqual(chosen);
  });

  it('seals the text and names its key, and sends nothing while the workspace is locked', async () => {
    serverHas(docOf(['Older']));
    const key = { key: new Uint8Array(32), keyEpoch: 2 };
    cipher.currentWorkspaceKey.mockResolvedValue({ kind: 'key', ...key });
    cipher.encryptContent.mockResolvedValue({ sealed: 'SEALED-ENVELOPE', keyEpoch: 2 });
    cipher.sealAndSend.mockImplementation(async (orgId, seal, send) => {
      expect(orgId).toBe(context('').orgId);
      return send(await seal(key));
    });
    const chosen = blocksOfHtml(html(['Saved']), schema);
    expect(await applyChoice(context(html(['Saved'])), chosen)).toMatchObject({ kind: 'applied' });
    expect(service.adoptPage.mock.calls[0]![2]).toMatchObject({
      htmlContent: 'SEALED-ENVELOPE',
      keyEpoch: 2,
    });

    service.adoptPage.mockClear();
    cipher.sealAndSend.mockRejectedValue(new WorkspaceLockedError());
    expect(await applyChoice(context(html(['Saved'])), chosen)).toEqual({ kind: 'locked' });
    cipher.currentWorkspaceKey.mockResolvedValue({ kind: 'locked' });
    expect(await applyChoice(context(html(['Saved'])), chosen)).toEqual({ kind: 'locked' });
    expect(service.adoptPage).not.toHaveBeenCalled();
  });

  it('sends nothing when the page changed, when a block is no block, or when the result is empty', async () => {
    serverHas(docOf(['Older']), 9);
    const chosen = blocksOfHtml(html(['Saved']), schema);
    expect(await applyChoice(context(html(['Saved'])), chosen)).toEqual({ kind: 'conflict' });
    serverHas(docOf(['Older']));
    expect((await applyChoice(context(html(['Saved'])), ['{"type":"nonsense"}'])).kind).toBe(
      'unreadable'
    );
    expect((await applyChoice(context(html(['Saved'])), [])).kind).toBe('unreadable');
    expect(service.adoptPage).not.toHaveBeenCalled();
  });

  it('turns the answers of the server into results, and repeats once with the same key after a network failure', async () => {
    serverHas(docOf(['Older']));
    const chosen = blocksOfHtml(html(['Saved']), schema);
    service.adoptPage.mockRejectedValueOnce(new ApiError('CONTENT_CHANGED', 'x'));
    expect((await applyChoice(context(html(['Saved'])), chosen)).kind).toBe('conflict');

    service.adoptPage.mockClear();
    service.adoptPage.mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'x'));
    service.adoptPage.mockResolvedValueOnce({
      syncState: 'SYNCED',
      yjsLineage: 'l2',
      contentRevision: 5,
    });
    expect((await applyChoice(context(html(['Saved'])), chosen)).kind).toBe('applied');
    const [first, second] = service.adoptPage.mock.calls;
    expect(first![3]).toBe(second![3]);

    service.adoptPage.mockRejectedValueOnce(new ApiError('ADOPTION_OFF', 'x'));
    expect(await applyChoice(context(html(['Saved'])), chosen)).toEqual({
      kind: 'skipped',
      reason: 'off',
    });
  });
});

describe('applyChoice guards', () => {
  const saved = () => blocksOfHtml(html(['Saved']), schema);

  it('reads nothing and sends nothing for an empty choice', async () => {
    serverHas(docOf(['Older']));
    expect(await applyChoice(context(html(['Saved'])), [])).toEqual({ kind: 'unreadable' });
    expect(service.getContentState).not.toHaveBeenCalled();
    expect(service.adoptPage).not.toHaveBeenCalled();
  });

  it('sends nothing when the saved text made from the choice does not show the chosen blocks', async () => {
    serverHas(docOf(['Older']));
    hooks.htmlOverride = '<p>Something else</p>';
    expect(await applyChoice(context(html(['Saved'])), saved())).toEqual({ kind: 'unreadable' });
    expect(service.adoptPage).not.toHaveBeenCalled();
  });

  it('sends nothing when the built state does not show the chosen blocks', async () => {
    serverHas(docOf(['Older']));
    hooks.stateOverride = Y.encodeStateAsUpdate(docOf(['Not chosen']));
    expect(await applyChoice(context(html(['Saved'])), saved())).toEqual({ kind: 'unreadable' });
    expect(service.adoptPage).not.toHaveBeenCalled();
  });

  it('sends nothing for a page that holds canvas elements', async () => {
    const canvas = docOf(['Older']);
    canvas.getMap('canvas-elements').set('e1', 'box');
    serverHas(canvas);
    expect(await applyChoice(context(html(['Saved'])), saved())).toEqual({
      kind: 'skipped',
      reason: 'not-adoptable',
    });
    expect(service.adoptPage).not.toHaveBeenCalled();
  });

  it('refuses a chosen block that neither copy holds', async () => {
    serverHas(docOf(['Older']));
    const stranger = blocksOfHtml(html(['Stranger']), schema);
    expect((await applyChoice(context(html(['Saved'])), stranger)).kind).toBe('unreadable');
    expect(service.adoptPage).not.toHaveBeenCalled();
  });

  it('keeps the exact spacing of text that was not touched', async () => {
    serverHas(docOf(['Older']));
    const spaced = '<p>two  spaces\u00a0and a nbsp </p>';
    const chosen = blocksOfHtml(spaced, schema);
    await applyChoice(context(spaced), chosen);
    const request = service.adoptPage.mock.calls[0]![2];
    const text = new DOMParser().parseFromString(request.htmlContent, 'text/html').body.textContent;
    expect(text).toBe('two  spaces\u00a0and a nbsp ');
    const sent = docFromState(new Uint8Array(Buffer.from(request.yjsState, 'base64')));
    expect(sent.getXmlFragment('default').toString()).toContain('two  spaces\u00a0and a nbsp ');
  });
});
