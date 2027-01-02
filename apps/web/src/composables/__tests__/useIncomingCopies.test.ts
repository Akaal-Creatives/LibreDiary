// @vitest-environment jsdom
// Incoming copies of a live page, with the real editor and a fake server.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { Editor } from '@tiptap/core';
import { i18n } from '@/i18n';
import { ApiError } from '@/services/api';
import TiptapEditor from '@/components/editor/TiptapEditor.vue';
import { blockEntriesOfHtml } from '@/services/content-merge';

const service = vi.hoisted(() => ({
  listIncomingCopies: vi.fn(),
  claimIncomingCopy: vi.fn(),
  settleIncomingCopy: vi.fn(),
}));
vi.mock('@/services/pages.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  pagesService: service,
}));
vi.mock('@/stores', () => ({
  useAuthStore: () => ({ currentOrganizationId: 'org-1', user: { id: 'u1' } }),
}));
vi.mock('@/services/versions.service', () => ({
  versionsService: { createVersion: vi.fn().mockResolvedValue({}) },
}));
vi.mock('../useWorkspaceCipher', async (original) =>
  (await import('@/test/cipher-mocks')).cipherMocks(original, () => ({ kind: 'plain' }))
);

import { ruleFor, useIncomingCopies } from '../useIncomingCopies';

let wrapper: VueWrapper;
let editor: Editor;

beforeAll(async () => {
  setActivePinia(createPinia());
  wrapper = mount(TiptapEditor, { global: { plugins: [i18n], stubs: { Teleport: true } } });
  await flushPromises();
  editor = (wrapper.vm as unknown as InstanceType<typeof TiptapEditor>).editor!;
});
afterAll(() => wrapper.unmount());

beforeEach(() => {
  vi.clearAllMocks();
  service.claimIncomingCopy.mockResolvedValue({});
  service.settleIncomingCopy.mockResolvedValue(undefined);
});

const body = () => editor.getText({ blockSeparator: '|' });
const setPage = (html: string) => editor.commands.setContent(html);
const copy = (id: string, html: string, source: 'external' | 'quick-capture' = 'external') => ({
  id,
  source,
  createdAt: '2026-12-06T10:00:00.000Z',
  htmlContent: html,
});

function use() {
  return useIncomingCopies({ pageId: () => 'p1', editor: () => editor });
}

describe('ruleFor', () => {
  const entries = (html: string) => blockEntriesOfHtml(html, editor.schema);
  it.each([
    ['equal text', 'external', '<p>A</p>', '<p>A</p>', 'drop'],
    ['an empty page', 'external', '', '<p>A</p>', 'insert'],
    ['quick capture', 'quick-capture', '<p>A</p>', '<p>B</p>', 'append'],
    ['text with a block left out', 'external', '<p>A</p><p>B</p>', '<p>A</p>', 'compare'],
    ['text in another order', 'external', '<p>A</p><p>B</p>', '<p>B</p><p>A</p>', 'compare'],
    ['an assistant that replaces text', 'external', '<p>A</p>', '<p>B</p>', 'compare'],
  ] as const)('%s', (_name, source, page, incoming, rule) => {
    expect(ruleFor(source, entries(page), entries(incoming))).toBe(rule);
  });
});

describe('useIncomingCopies', () => {
  it('inserts into an empty page, once, after taking the copy', async () => {
    setPage('');
    service.listIncomingCopies.mockResolvedValue({ copies: [copy('c1', '<p>Hello</p>')] });
    const incoming = use();
    await incoming.scan();
    expect(body()).toBe('Hello');
    expect(service.claimIncomingCopy).toHaveBeenCalledWith('org-1', 'p1', 'c1');
    expect(service.settleIncomingCopy).toHaveBeenCalledWith('org-1', 'p1', 'c1', 'applied');
    expect(incoming.prompts.value).toHaveLength(0);
  });

  it('drops a copy that is in the page already, and changes nothing', async () => {
    setPage('<p>Same</p>');
    service.listIncomingCopies.mockResolvedValue({ copies: [copy('c1', '<p>Same</p>')] });
    await use().scan();
    expect(body()).toBe('Same');
    expect(service.settleIncomingCopy).toHaveBeenCalledWith('org-1', 'p1', 'c1', 'applied');
  });

  it('appends quick capture at the end of the page', async () => {
    setPage('<p>Mine</p>');
    service.listIncomingCopies.mockResolvedValue({
      copies: [copy('c1', '<p>Note</p>', 'quick-capture')],
    });
    await use().scan();
    expect(body()).toBe('Mine|Note');
  });

  it('adds only the note when quick capture sends the page text with the note after it', async () => {
    setPage('<p>Mine</p><p>More</p>');
    service.listIncomingCopies.mockResolvedValue({
      copies: [copy('c1', '<p>Mine</p><p>More</p><p>Note</p>', 'quick-capture')],
    });
    await use().scan();
    expect(body()).toBe('Mine|More|Note');
  });

  it('asks about any other text, takes nothing and changes nothing until the member chooses', async () => {
    setPage('<p>Mine</p>');
    service.listIncomingCopies.mockResolvedValue({ copies: [copy('c1', '<p>Theirs</p>')] });
    const incoming = use();
    await incoming.scan();
    expect(body()).toBe('Mine');
    expect(service.claimIncomingCopy).not.toHaveBeenCalled();
    expect(incoming.prompts.value).toHaveLength(1);
    const prompt = incoming.prompts.value[0]!;
    const page = blockEntriesOfHtml('<p>Mine</p>', editor.schema).map((e) => e.key);
    const theirs = blockEntriesOfHtml('<p>Theirs</p>', editor.schema);
    const originals = new Map(
      [...blockEntriesOfHtml('<p>Mine</p>', editor.schema), ...theirs].map((e) => [e.key, e.json])
    );
    const answer = await prompt.apply([...page, theirs[0]!.key], page, originals);
    expect(answer.done).toBe(true);
    expect(body()).toBe('Mine|Theirs');
    expect(service.settleIncomingCopy).toHaveBeenCalledWith('org-1', 'p1', 'c1', 'applied');
  });

  it('applies nothing when another member took the copy first', async () => {
    setPage('');
    service.claimIncomingCopy.mockRejectedValue(new ApiError('INCOMING_COPY_TAKEN', 'taken'));
    service.listIncomingCopies.mockResolvedValue({ copies: [copy('c1', '<p>Hello</p>')] });
    await use().scan();
    expect(body()).toBe('');
    expect(service.settleIncomingCopy).not.toHaveBeenCalled();
  });

  it('gives the copy back when it cannot be put into the page', async () => {
    setPage('<p>Mine</p>');
    service.listIncomingCopies.mockResolvedValue({ copies: [copy('c1', '<p>Theirs</p>')] });
    const incoming = use();
    await incoming.scan();
    const prompt = incoming.prompts.value[0]!;
    // A chosen block that no copy holds cannot be built
    await expect(prompt.apply(['{"ghost":1}'], [], new Map())).rejects.toThrow();
    expect(service.settleIncomingCopy).toHaveBeenCalledWith('org-1', 'p1', 'c1', 'released');
  });

  it('keeps a copy that waits when the text cannot be read as blocks', async () => {
    setPage('<p>Mine</p>');
    service.listIncomingCopies.mockResolvedValue({ copies: [copy('c1', 'ciphertext')] });
    // Sealed text in a plain session is treated as locked: nothing is taken
    const sealed = copy('c2', btoa('\x01'.padEnd(60, 'x')));
    service.listIncomingCopies.mockResolvedValue({ copies: [sealed] });
    await use().scan();
    expect(service.claimIncomingCopy).not.toHaveBeenCalled();
  });

  it('runs a second scan that was asked for during the first', async () => {
    setPage('');
    let release: (value: { copies: unknown[] }) => void = () => undefined;
    service.listIncomingCopies
      .mockReturnValueOnce(new Promise((resolve) => (release = resolve)))
      .mockResolvedValue({ copies: [] });
    const incoming = use();
    const first = incoming.scan();
    await incoming.scan();
    release({ copies: [] });
    await first;
    expect(service.listIncomingCopies).toHaveBeenCalledTimes(2);
  });

  async function askAboutTheirs() {
    setPage('<p>Mine</p>');
    service.listIncomingCopies.mockResolvedValue({ copies: [copy('c1', '<p>Theirs</p>')] });
    const incoming = use();
    await incoming.scan();
    const mine = blockEntriesOfHtml('<p>Mine</p>', editor.schema);
    const theirs = blockEntriesOfHtml('<p>Theirs</p>', editor.schema);
    const originals = new Map([...mine, ...theirs].map((e) => [e.key, e.json]));
    return { incoming, mine: mine.map((e) => e.key), theirs: theirs[0]!.key, originals };
  }

  it('gives the copy back and says so when the place it targets changed meanwhile', async () => {
    const { incoming, mine, theirs, originals } = await askAboutTheirs();
    // Another member replaced the block that the choice replaces
    setPage('<p>Changed by someone</p>');
    const answer = await incoming.prompts.value[0]!.apply([theirs], mine, originals);
    expect(answer.done).toBe(false);
    expect(answer.message).toContain('changed while you were choosing');
    expect(service.settleIncomingCopy).toHaveBeenCalledWith('org-1', 'p1', 'c1', 'released');
    expect(service.settleIncomingCopy).not.toHaveBeenCalledWith('org-1', 'p1', 'c1', 'applied');
    expect(incoming.prompts.value).toHaveLength(1);
  });

  it('gives the copy back when the editor was built again while the copy was taken', async () => {
    setPage('<p>Mine</p>');
    service.listIncomingCopies.mockResolvedValue({ copies: [copy('c1', '<p>Theirs</p>')] });
    let live: Editor | null = editor;
    const incoming = useIncomingCopies({ pageId: () => 'p1', editor: () => live });
    await incoming.scan();
    const mine = blockEntriesOfHtml('<p>Mine</p>', editor.schema);
    const theirs = blockEntriesOfHtml('<p>Theirs</p>', editor.schema);
    const originals = new Map([...mine, ...theirs].map((e) => [e.key, e.json]));
    service.claimIncomingCopy.mockImplementationOnce(async () => {
      live = null;
      return {};
    });
    await expect(
      incoming.prompts.value[0]!.apply(
        [theirs[0]!.key],
        mine.map((e) => e.key),
        originals
      )
    ).rejects.toThrow();
    expect(service.settleIncomingCopy).toHaveBeenCalledWith('org-1', 'p1', 'c1', 'released');
    expect(body()).toBe('Mine');
  });

  it('shows no question of a page that was left, even when its scan ends later', async () => {
    setPage('<p>Mine</p>');
    let release: (value: { copies: unknown[] }) => void = () => undefined;
    service.listIncomingCopies.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const incoming = use();
    const scanning = incoming.scan();
    incoming.reset();
    release({ copies: [copy('c1', '<p>Theirs</p>')] });
    await scanning;
    expect(incoming.prompts.value).toEqual([]);
    expect(service.claimIncomingCopy).not.toHaveBeenCalled();
  });

  describe('guards of the apply', () => {
    it('leaves the copy waiting when the page took none of the text although no place was lost', async () => {
      const { incoming, mine, theirs, originals } = await askAboutTheirs();
      // A filter of the editor refuses the change: nothing lands, and no place is skipped
      const refuse = vi.spyOn(editor.view, 'dispatch').mockImplementation(() => undefined);
      try {
        const answer = await incoming.prompts.value[0]!.apply([...mine, theirs], mine, originals);
        expect(answer.done).toBe(false);
      } finally {
        refuse.mockRestore();
      }
      expect(body()).toBe('Mine');
      expect(service.settleIncomingCopy).toHaveBeenCalledWith('org-1', 'p1', 'c1', 'released');
      expect(service.settleIncomingCopy).not.toHaveBeenCalledWith('org-1', 'p1', 'c1', 'applied');
    });

    it('leaves the copy waiting when a place that the choice removes was changed, with nothing to add', async () => {
      const { incoming, mine, originals } = await askAboutTheirs();
      setPage('<p>Changed by someone</p>');
      // The choice only removes the block that was there, and adds nothing
      const answer = await incoming.prompts.value[0]!.apply([], mine, originals);
      expect(answer.done).toBe(false);
      expect(body()).toBe('Changed by someone');
      expect(service.settleIncomingCopy).toHaveBeenCalledWith('org-1', 'p1', 'c1', 'released');
      expect(service.settleIncomingCopy).not.toHaveBeenCalledWith('org-1', 'p1', 'c1', 'applied');
    });

    it('puts nothing into the page that is open now when the member left the page that the copy is of', async () => {
      setPage('<p>Mine</p>');
      service.listIncomingCopies.mockResolvedValue({ copies: [copy('c1', '<p>Theirs</p>')] });
      let current = 'A';
      const incoming = useIncomingCopies({ pageId: () => current, editor: () => editor });
      await incoming.scan();
      const mine = blockEntriesOfHtml('<p>Mine</p>', editor.schema);
      const theirs = blockEntriesOfHtml('<p>Theirs</p>', editor.schema);
      const originals = new Map([...mine, ...theirs].map((e) => [e.key, e.json]));
      service.claimIncomingCopy.mockImplementationOnce(async () => {
        current = 'B';
        return {};
      });
      await expect(
        incoming.prompts.value[0]!.apply(
          [...mine.map((e) => e.key), theirs[0]!.key],
          mine.map((e) => e.key),
          originals
        )
      ).rejects.toThrow();
      // Claimed and given back on page A, and nothing went into the editor of page B
      expect(service.claimIncomingCopy).toHaveBeenCalledWith('org-1', 'A', 'c1');
      expect(service.settleIncomingCopy).toHaveBeenCalledWith('org-1', 'A', 'c1', 'released');
      expect(body()).toBe('Mine');
    });
  });
});
