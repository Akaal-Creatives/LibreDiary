import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, DOMWrapper } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { ref, type Ref } from 'vue';
import * as Y from 'yjs';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { ApiError } from '@/services/api';
import { useToast } from '@/composables/useToast';
import type { PageVersion } from '@/services';
import type { SavedCopySummary } from '@/services/pages.service';
import type { LivePage } from '@/services/saved-copy';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import { blockEntriesOfHtml } from '@/services/content-merge';

// Hoist mock declarations so they are available before module imports
const { mockVersionsService } = vi.hoisted(() => ({
  mockVersionsService: {
    getVersions: vi.fn(),
    getVersion: vi.fn(),
    createVersion: vi.fn(),
    restoreVersion: vi.fn(),
    getVersionState: vi.fn(),
  },
}));
const lock = vi.hoisted(() => ({ isUnlocked: null as unknown as Ref<boolean> }));
lock.isUnlocked = ref(true);
const workspace = vi.hoisted(() => ({ state: { kind: 'plain' } as Record<string, unknown> }));
vi.mock('@/composables/useWorkspaceCipher', async (original) =>
  (await import('@/test/cipher-mocks')).cipherMocks(
    original,
    () => workspace.state as WorkspaceKeyState
  )
);
vi.mock('@/composables/useEncryption', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  onKeysCleared: vi.fn(),
  useEncryption: () => ({
    isUnlocked: lock.isUnlocked,
    encryptContent: async (text: string, { keyEpoch }: WorkspaceKey) => ({
      sealed: `sealed(${text})`,
      keyEpoch,
    }),
    decryptContent: async () => '<p>Opened text</p>',
  }),
}));

vi.mock('@/services', () => ({
  versionsService: mockVersionsService,
}));
const copiesService = vi.hoisted(() => ({ listSavedCopies: vi.fn() }));
vi.mock('@/services/pages.service', () => ({ pagesService: copiesService }));
const savedCopy = vi.hoisted(() => ({
  readSavedCopy: vi.fn(),
  restoreIntoLivePage: vi.fn(),
  restoreVersionIntoLivePage: vi.fn(),
}));
vi.mock('@/services/saved-copy', () => savedCopy);
// The canvas draws with Konva, which jsdom cannot run: a stub shows what it was given
vi.mock('@/components/canvas/WhiteboardCanvas.vue', () => ({
  __esModule: true,
  default: {
    name: 'WhiteboardCanvas',
    props: ['elements', 'activeTool', 'readOnly'],
    template: '<div data-test="board" :data-count="Object.keys(elements).length" />',
  },
}));

vi.mock('@/stores', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useOrganizationsStore: () => ({
      currentOrganization: { id: 'org-1' },
    }),
  };
});

import VersionHistoryModal from '../VersionHistoryModal.vue';
import type { WorkspaceKeyState } from '@/composables/useWorkspaceCipher';
import type { WorkspaceKey } from '@/services/workspace-key';

// ---------------------------------------------------------------------------
// Test data helpers
// ---------------------------------------------------------------------------

function makeVersions(): PageVersion[] {
  return [
    {
      id: 'v-3',
      pageId: 'page-1',
      version: 3,
      hasSavedText: true,
      title: 'Updated page',
      createdAt: new Date().toISOString(), // today
      createdBy: { id: 'user-1', name: 'Alice', email: 'alice@test.com' },
    },
    {
      id: 'v-2',
      pageId: 'page-1',
      version: 2,
      hasSavedText: false,
      title: 'Draft changes',
      createdAt: new Date(Date.now() - 86_400_000).toISOString(), // yesterday
      createdBy: { id: 'user-2', name: null, email: 'bob@test.com' },
    },
    {
      id: 'v-1',
      pageId: 'page-1',
      version: 1,
      hasSavedText: true,
      beforeRestoreOf: 2,
      title: 'Initial version',
      createdAt: '2024-01-15T10:00:00Z',
      createdBy: { id: 'user-1', name: 'Alice', email: 'alice@test.com' },
    },
  ];
}

// ---------------------------------------------------------------------------
// Mount helper
// ---------------------------------------------------------------------------

const schema = getSchema([StarterKit]);
const prepare = vi.fn<() => Promise<number | null>>();

const defaultProps = {
  pageId: 'page-1',
  pageTitle: 'My Test Page',
  isOpen: false,
  access: 'ready' as 'ready' | 'read-only' | 'unavailable',
  schema,
  prepare,
  live: (() => null) as () => LivePage | null,
  canvas: false,
};

function mountModal(props: Partial<typeof defaultProps> = {}) {
  return mount(VersionHistoryModal, {
    props: { ...defaultProps, ...props },
    global: {
      stubs: {
        Teleport: true,
        Transition: true,
        TransitionGroup: true,
      },
    },
  });
}

/**
 * Helper: mount closed, then open the modal and flush promises so the
 * watcher fires and versions are loaded.
 */
async function mountAndOpen(
  props: Partial<typeof defaultProps> = {},
  versions: PageVersion[] = makeVersions()
) {
  mockVersionsService.getVersions.mockResolvedValue(versions);
  const wrapper = mountModal(props);
  await wrapper.setProps({ isOpen: true });
  await flushPromises();
  return wrapper;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('VersionHistoryModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    copiesService.listSavedCopies.mockResolvedValue({ copies: [] });
  });

  // =========================================================================
  // Rendering & visibility
  // =========================================================================

  describe('rendering', () => {
    it('should not render modal content when isOpen is false', () => {
      const wrapper = mountModal({ isOpen: false });
      expect(wrapper.find('.modal-overlay').exists()).toBe(false);
    });

    it('should render modal content when isOpen is true', async () => {
      const wrapper = await mountAndOpen();
      expect(wrapper.find('.modal-overlay').exists()).toBe(true);
    });

    it('should display "Version History" as the modal title', async () => {
      const wrapper = await mountAndOpen();
      expect(wrapper.find('.modal-title').text()).toBe('Version History');
    });

    it('should display the page title as the subtitle', async () => {
      const wrapper = await mountAndOpen({ pageTitle: 'My Notes' });
      expect(wrapper.find('.modal-subtitle').text()).toBe('My Notes');
    });
  });

  // =========================================================================
  // Loading state
  // =========================================================================

  describe('loading state', () => {
    it('should show 4 skeleton items whilst versions are loading', async () => {
      // Keep the promise pending so loading remains true
      mockVersionsService.getVersions.mockReturnValue(new Promise(() => {}));
      const wrapper = mountModal();
      await wrapper.setProps({ isOpen: true });
      await flushPromises();

      const skeletons = wrapper.findAll('.skeleton-item');
      expect(skeletons).toHaveLength(4);
      expect(wrapper.find('.modal-loading').exists()).toBe(true);
    });
  });

  // =========================================================================
  // Error state
  // =========================================================================

  describe('error state', () => {
    it('should show error message when fetching versions fails', async () => {
      mockVersionsService.getVersions.mockRejectedValue(new Error('Network error'));
      const wrapper = mountModal();
      await wrapper.setProps({ isOpen: true });
      await flushPromises();

      expect(wrapper.find('.modal-error').exists()).toBe(true);
      expect(wrapper.find('.modal-error p').text()).toBe('Failed to load version history');
    });

    it('should show a retry button that reloads versions on click', async () => {
      mockVersionsService.getVersions.mockRejectedValueOnce(new Error('fail'));
      const wrapper = mountModal();
      await wrapper.setProps({ isOpen: true });
      await flushPromises();

      expect(wrapper.find('.retry-btn').exists()).toBe(true);

      // Now make the retry succeed
      mockVersionsService.getVersions.mockResolvedValueOnce(makeVersions());
      await wrapper.find('.retry-btn').trigger('click');
      await flushPromises();

      expect(wrapper.find('.modal-error').exists()).toBe(false);
      expect(wrapper.findAll('.version-item')).toHaveLength(3);
    });
  });

  // =========================================================================
  // Empty state
  // =========================================================================

  describe('empty state', () => {
    it('should show empty state when there are no versions', async () => {
      const wrapper = await mountAndOpen({}, []);
      expect(wrapper.find('.modal-empty').exists()).toBe(true);
      expect(wrapper.find('.modal-empty h3').text()).toBe('No versions yet');
    });
  });

  // =========================================================================
  // Version list
  // =========================================================================

  describe('version list', () => {
    it('should render one item per version', async () => {
      const wrapper = await mountAndOpen();
      expect(wrapper.findAll('.version-item')).toHaveLength(3);
    });

    it('shows the number of each version, with no "current" one', async () => {
      const wrapper = await mountAndOpen();
      expect(wrapper.findAll('.version-badge').map((b) => b.text())).toEqual(['v3', 'v2', 'v1']);
    });

    it('is a list, and each entry is a button the keyboard reaches', async () => {
      const wrapper = await mountAndOpen();
      expect(wrapper.findAll('ul > li > button.version-item')).toHaveLength(3);
    });

    it('says what an older version and a "before restore" one hold', async () => {
      const wrapper = await mountAndOpen();
      const items = wrapper.findAll('.version-item');
      expect(items[0]!.text()).not.toContain('older text than its date');
      expect(items[1]!.text()).toContain('It can hold older text than its date says');
      expect(items[2]!.text()).toContain('Before restore');
    });

    it('should display the version title for each item', async () => {
      const wrapper = await mountAndOpen();
      const titles = wrapper.findAll('.version-title');
      expect(titles[0]!.text()).toBe('Updated page');
      expect(titles[1]!.text()).toBe('Draft changes');
      expect(titles[2]!.text()).toBe('Initial version');
    });

    it('should display author name when available', async () => {
      const wrapper = await mountAndOpen();
      const authors = wrapper.findAll('.version-author');
      expect(authors[0]!.text()).toBe('Alice');
    });

    it('should fall back to email when author name is null', async () => {
      const wrapper = await mountAndOpen();
      const authors = wrapper.findAll('.version-author');
      // Second version has name: null
      expect(authors[1]!.text()).toBe('bob@test.com');
    });
  });

  // =========================================================================
  // Close behaviour
  // =========================================================================

  describe('close behaviour', () => {
    it('should emit close when the close button is clicked', async () => {
      const wrapper = await mountAndOpen();
      await wrapper.find('.close-btn').trigger('click');
      expect(wrapper.emitted('close')).toHaveLength(1);
    });

    it('should emit close when clicking the overlay background', async () => {
      const wrapper = await mountAndOpen();
      await wrapper.find('.modal-overlay').trigger('click');
      expect(wrapper.emitted('close')).toHaveLength(1);
    });
  });

  // =========================================================================
  // Preview and restore
  // =========================================================================

  function stateOf(node: string, text: string): string {
    const doc = new Y.Doc();
    const element = new Y.XmlElement(node);
    element.insert(0, [new Y.XmlText(text)]);
    doc.getXmlFragment('default').insert(0, [element]);
    return btoa(String.fromCharCode(...Y.encodeStateAsUpdate(doc)));
  }

  async function look(index: number, props: Partial<typeof defaultProps> = {}) {
    const wrapper = await mountAndOpen(props);
    await wrapper.findAll('.version-item')[index]!.trigger('click');
    await flushPromises();
    return wrapper;
  }

  const preview = (wrapper: ReturnType<typeof mountModal>) => wrapper.find('.preview-text');
  const restoreButton = (wrapper: ReturnType<typeof mountModal>) =>
    wrapper.find('[data-test="restore"]');
  const restore = async (wrapper: ReturnType<typeof mountModal>) => {
    await restoreButton(wrapper).trigger('click');
    await flushPromises();
  };

  describe('preview and restore', () => {
    beforeEach(() => {
      workspace.state = { kind: 'plain' };
      prepare.mockResolvedValue(7);
      mockVersionsService.getVersion.mockResolvedValue({ htmlContent: '<p>Saved words</p>' });
      mockVersionsService.getVersionState.mockResolvedValue({
        state: stateOf('paragraph', 'Frozen words'),
      });
      mockVersionsService.restoreVersion.mockResolvedValue({ id: 'page-1' });
    });

    it('shows what a version holds and restores nothing by itself', async () => {
      const wrapper = await look(0);

      expect(preview(wrapper).text()).toBe('Saved words');
      expect(mockVersionsService.restoreVersion).not.toHaveBeenCalled();
    });

    it('has no restore button while the version is on its way', async () => {
      mockVersionsService.getVersion.mockReturnValue(new Promise(() => {}));
      const wrapper = await look(0);

      expect(restoreButton(wrapper).attributes('disabled')).toBeDefined();
    });

    it('restores with the revision of the page, after the pending save', async () => {
      const order: string[] = [];
      prepare.mockImplementation(async () => (order.push('prepare'), 7));
      mockVersionsService.restoreVersion.mockImplementation(async () => {
        order.push('restore');
        return { id: 'page-1' };
      });
      const wrapper = await look(0);

      await restore(wrapper);

      expect(order).toEqual(['prepare', 'restore']);
      expect(mockVersionsService.restoreVersion).toHaveBeenCalledWith('org-1', 'page-1', 'v-3', {
        expectedRevision: 7,
      });
      expect(wrapper.emitted('restored')).toHaveLength(1);
      // Closed, so that the restored text shows, with a word on the old text
      expect(wrapper.emitted('close')).toHaveLength(1);
      expect(useToast().toasts.value.at(-1)?.message).toContain('Before restore');
    });

    it('restores nothing while an edit is not saved', async () => {
      prepare.mockResolvedValue(null);
      const wrapper = await look(0);

      await restore(wrapper);

      expect(mockVersionsService.restoreVersion).not.toHaveBeenCalled();
      expect(wrapper.find('[role="status"][aria-live="polite"]').text()).toContain('not saved');
    });

    it('says that a live page restores in the browser only, and loads the page again', async () => {
      mockVersionsService.restoreVersion.mockRejectedValue(
        new ApiError('RESTORE_IN_BROWSER', 'x', { syncState: 'SYNCED' })
      );
      const wrapper = await look(0);

      await restore(wrapper);

      expect(wrapper.find('[role="status"]').text()).toContain('now updates live');
      expect(wrapper.emitted('changed')).toHaveLength(1);
      expect(wrapper.emitted('restored')).toBeUndefined();
    });

    describe('on a live page', () => {
      const livePage = { orgId: 'org-1', pageId: 'page-1' } as unknown as LivePage;
      const live = () => livePage;
      const status = (wrapper: ReturnType<typeof mountModal>) =>
        wrapper.find('[role="status"][aria-live="polite"]').text();

      beforeEach(() => {
        savedCopy.restoreVersionIntoLivePage.mockResolvedValue(0);
      });

      it('restores the saved text in the browser, never on the server, then closes', async () => {
        const wrapper = await look(0, { live });

        expect(wrapper.text()).toContain('The title does not change');
        await restore(wrapper);

        expect(savedCopy.restoreVersionIntoLivePage).toHaveBeenCalledWith(livePage, {
          blocks: blockEntriesOfHtml('<p>Saved words</p>', schema),
          doc: null,
        });
        expect(mockVersionsService.restoreVersion).not.toHaveBeenCalled();
        // The live document is the page: nothing to save first, nothing to load again
        expect(prepare).not.toHaveBeenCalled();
        expect(wrapper.emitted('restored')).toBeUndefined();
        expect(wrapper.emitted('close')).toHaveLength(1);
        expect(useToast().toasts.value.at(-1)?.message).toContain('Saved copies');
      });

      it('restores an older version from its state, with its document for the annotations', async () => {
        const wrapper = await look(1, { live });

        await restore(wrapper);

        const [, version] = savedCopy.restoreVersionIntoLivePage.mock.calls[0]!;
        expect(version.blocks.map((entry: { json: string }) => entry.json).join()).toContain(
          'Frozen words'
        );
        expect(version.doc).toBeInstanceOf(Y.Doc);
        expect(mockVersionsService.restoreVersion).not.toHaveBeenCalled();
      });

      it('offers no restore for a version whose blocks this editor cannot place', async () => {
        mockVersionsService.getVersionState.mockResolvedValue({
          state: stateOf('unknownBlock', 'Words in an unknown block'),
        });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const wrapper = await look(1, { live });

        expect(restoreButton(wrapper).exists()).toBe(false);
        expect(wrapper.text()).toContain('read and copy it');
      });

      it('says so when part of the page changed meanwhile, and stays open', async () => {
        savedCopy.restoreVersionIntoLivePage.mockResolvedValue(2);
        const wrapper = await look(0, { live });

        await restore(wrapper);

        expect(status(wrapper)).toContain('some of the version did not go in');
        expect(wrapper.emitted('close')).toBeUndefined();
      });

      it('says why nothing changed when the page could not be kept first', async () => {
        savedCopy.restoreVersionIntoLivePage.mockRejectedValue(
          new ApiError('DEVICE_COPY_STORAGE_FULL', 'x')
        );
        const wrapper = await look(0, { live });

        await restore(wrapper);

        expect(status(wrapper)).toContain('nothing was changed');
        expect(wrapper.emitted('close')).toBeUndefined();
      });

      it('names a locked workspace as the reason', async () => {
        savedCopy.restoreVersionIntoLivePage.mockRejectedValue(new WorkspaceLockedError());
        const wrapper = await look(0, { live });

        await restore(wrapper);

        expect(status(wrapper)).toContain('Unlock the workspace');
      });
    });

    it('says the page changed elsewhere on a 409, and restores nothing', async () => {
      mockVersionsService.restoreVersion.mockRejectedValue(new ApiError('CONTENT_CHANGED', 'x'));
      const wrapper = await look(0);

      await restore(wrapper);

      expect(wrapper.find('[role="status"]').text()).toContain('Someone else changed this page');
      expect(wrapper.emitted('changed')).toHaveLength(1);
      expect(wrapper.emitted('restored')).toBeUndefined();
    });

    it('says that a restore failed', async () => {
      mockVersionsService.restoreVersion.mockRejectedValue(new Error('x'));
      const wrapper = await look(0);

      await restore(wrapper);

      expect(wrapper.find('[role="status"]').text()).toBe('Failed to restore version');
      expect(wrapper.emitted('restored')).toBeUndefined();
    });

    it('previews an older version from its state and sends the text it built', async () => {
      const wrapper = await look(1);

      expect(preview(wrapper).text()).toBe('Frozen words');
      expect(wrapper.text()).toContain('It can hold older text than its date says');

      await restore(wrapper);

      expect(mockVersionsService.restoreVersion).toHaveBeenCalledWith('org-1', 'page-1', 'v-2', {
        expectedRevision: 7,
        htmlContent: '<p>Frozen words</p>',
      });
    });

    it('lets an older version be read, not restored, when the editor cannot hold it', async () => {
      mockVersionsService.getVersionState.mockResolvedValue({
        state: stateOf('unknownBlock', 'Words in an unknown block'),
      });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const wrapper = await look(1);

      expect(preview(wrapper).text()).toBe('Words in an unknown block');
      expect(restoreButton(wrapper).exists()).toBe(false);
      expect(wrapper.text()).toContain('read and copy it');
    });

    it('decrypts the preview, and leaves the stored ciphertext to the server', async () => {
      workspace.state = { kind: 'key', key: new Uint8Array(32), keyEpoch: 1 };
      mockVersionsService.getVersion.mockResolvedValue({
        htmlContent: 'AXNlYWxlZC1ib2R5LW9mLXRoZS1wYWdlLWluLWJhc2U2NA==',
      });
      const wrapper = await look(0);

      expect(preview(wrapper).text()).toBe('Opened text');
      await restore(wrapper);
      expect(mockVersionsService.restoreVersion).toHaveBeenCalledWith('org-1', 'page-1', 'v-3', {
        expectedRevision: 7,
      });
    });

    it('shows a saved hash as the text it is, not as ciphertext', async () => {
      const hash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
      mockVersionsService.getVersion.mockResolvedValue({ htmlContent: hash });

      const wrapper = await look(0);

      expect(preview(wrapper).text()).toBe(hash);
      expect(restoreButton(wrapper).exists()).toBe(true);
    });

    it('encrypts the text it built before it leaves the browser', async () => {
      workspace.state = { kind: 'key', key: new Uint8Array(32), keyEpoch: 1 };
      const wrapper = await look(1);

      await restore(wrapper);

      expect(mockVersionsService.restoreVersion).toHaveBeenCalledWith('org-1', 'page-1', 'v-2', {
        expectedRevision: 7,
        htmlContent: 'sealed(<p>Frozen words</p>)',
        keyEpoch: 1,
      });
    });

    it('reads nothing in a locked workspace', async () => {
      workspace.state = { kind: 'locked' };
      const wrapper = await look(0);

      expect(preview(wrapper).exists()).toBe(false);
      expect(restoreButton(wrapper).exists()).toBe(false);
      expect(wrapper.text()).toContain('Unlock the workspace');
    });

    it('gives a member who cannot edit the list and the text, and no restore button', async () => {
      const wrapper = await look(0, { access: 'read-only' });

      expect(preview(wrapper).text()).toBe('Saved words');
      expect(restoreButton(wrapper).exists()).toBe(false);
    });

    it('says why a member who cannot edit sees no older text', async () => {
      mockVersionsService.getVersionState.mockRejectedValue(new ApiError('PAGE_READ_ONLY', 'x'));
      const wrapper = await look(1, { access: 'read-only' });

      expect(wrapper.text()).toContain('Only a member who can edit');
    });

    it('asks for the page to be opened again when it cannot restore now', async () => {
      const wrapper = await look(0, { access: 'unavailable' });

      expect(restoreButton(wrapper).exists()).toBe(false);
      expect(wrapper.text()).toContain('Open the page again');
    });

    it('goes back to the list', async () => {
      const wrapper = await look(0);

      await wrapper.find('[data-test="back"]').trigger('click');

      expect(wrapper.findAll('.version-item')).toHaveLength(3);
    });
  });

  // =========================================================================
  // Watch behaviour — loadVersions only fires on isOpen change
  // =========================================================================

  describe('watch behaviour', () => {
    it('should call getVersions when isOpen changes from false to true', async () => {
      mockVersionsService.getVersions.mockResolvedValue([]);
      const wrapper = mountModal({ isOpen: false });

      await wrapper.setProps({ isOpen: true });
      await flushPromises();

      expect(mockVersionsService.getVersions).toHaveBeenCalledWith('org-1', 'page-1');
    });

    it('should not call getVersions when isOpen changes from true to false', async () => {
      const wrapper = await mountAndOpen();
      mockVersionsService.getVersions.mockClear();

      await wrapper.setProps({ isOpen: false });
      await flushPromises();

      expect(mockVersionsService.getVersions).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // formatDate coverage
  // =========================================================================

  describe('date formatting', () => {
    it('should display "Today at ..." for versions created today', async () => {
      const todayVersions: PageVersion[] = [
        {
          id: 'v-1',
          pageId: 'page-1',
          version: 1,
          title: 'Today edit',
          createdAt: new Date().toISOString(),
          createdBy: { id: 'u-1', name: 'Alice', email: 'alice@test.com' },
        },
      ];
      const wrapper = await mountAndOpen({}, todayVersions);
      const dateText = wrapper.find('.version-date').text();
      expect(dateText).toMatch(/^Today at /);
    });

    it('should display "Yesterday at ..." for versions created yesterday', async () => {
      const yesterdayVersions: PageVersion[] = [
        {
          id: 'v-1',
          pageId: 'page-1',
          version: 1,
          title: 'Yesterday edit',
          createdAt: new Date(Date.now() - 86_400_000).toISOString(),
          createdBy: { id: 'u-1', name: 'Alice', email: 'alice@test.com' },
        },
      ];
      const wrapper = await mountAndOpen({}, yesterdayVersions);
      const dateText = wrapper.find('.version-date').text();
      expect(dateText).toMatch(/^Yesterday at /);
    });

    it('should display "N days ago" for versions between 2 and 6 days old', async () => {
      const threeDaysAgo: PageVersion[] = [
        {
          id: 'v-1',
          pageId: 'page-1',
          version: 1,
          title: 'Older edit',
          createdAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
          createdBy: { id: 'u-1', name: 'Alice', email: 'alice@test.com' },
        },
      ];
      const wrapper = await mountAndOpen({}, threeDaysAgo);
      const dateText = wrapper.find('.version-date').text();
      expect(dateText).toBe('3 days ago');
    });

    it('should display a formatted date string for versions 7+ days old', async () => {
      const oldVersions: PageVersion[] = [
        {
          id: 'v-1',
          pageId: 'page-1',
          version: 1,
          title: 'Old edit',
          createdAt: '2024-01-15T10:00:00Z',
          createdBy: { id: 'u-1', name: 'Alice', email: 'alice@test.com' },
        },
      ];
      const wrapper = await mountAndOpen({}, oldVersions);
      const dateText = wrapper.find('.version-date').text();
      // Should contain month and day (e.g. "Jan 15, 2024" or locale equivalent)
      expect(dateText).toMatch(/Jan/);
      expect(dateText).toMatch(/15/);
    });
  });
});

// ---------------------------------------------------------------------------
// Saved copies (LD-37.1)
// ---------------------------------------------------------------------------

function makeCopy(fields: Partial<SavedCopySummary> = {}): SavedCopySummary {
  return {
    id: 'copy-1',
    kind: 'DEVICE_COPY',
    reason: 'DEVICE_MERGE',
    payloadFormat: 'YJS_PLAIN',
    deviceLabel: 'Firefox, 06/12/2026',
    createdAt: '2026-12-06T10:00:00.000Z',
    createdBy: { id: 'user-2', name: 'Asha' },
    size: 120,
    ...fields,
  };
}

const textCopy = (blocks = [{ key: 'k-old', json: '{}' }]) => ({
  kind: 'text',
  text: 'Old words',
  blocks,
  doc: null,
});

describe('VersionHistoryModal saved copies', () => {
  const editorDoc = { forEach: () => undefined, content: { size: 0 } };
  const livePage = {
    orgId: 'org-1',
    pageId: 'page-1',
    editor: { state: { doc: editorDoc } },
    doc: new Y.Doc(),
  } as unknown as LivePage;

  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    workspace.state = { kind: 'plain' };
    copiesService.listSavedCopies.mockResolvedValue({ copies: [makeCopy()] });
    savedCopy.readSavedCopy.mockResolvedValue(textCopy());
    savedCopy.restoreIntoLivePage.mockResolvedValue(0);
  });

  async function openCopy(props: Partial<typeof defaultProps> = {}) {
    const wrapper = await mountAndOpen(props);
    await wrapper.find('[data-test="saved-copy"]').trigger('click');
    await flushPromises();
    return wrapper;
  }

  it('lists the saved copies under the versions, by what they are', async () => {
    copiesService.listSavedCopies.mockResolvedValue({
      copies: [makeCopy(), makeCopy({ id: 'copy-2', reason: 'RESTORE', createdBy: null })],
    });
    const wrapper = await mountAndOpen();

    const rows = wrapper.findAll('[data-test="saved-copy"]');
    expect(wrapper.text()).toContain('Saved copies');
    expect(rows.map((row) => row.find('.version-title').text())).toEqual([
      'Copy from Firefox, 06/12/2026',
      'The page before a copy was brought back',
    ]);
    expect(rows[0]!.text()).toContain('Asha');
    expect(copiesService.listSavedCopies).toHaveBeenCalledWith('org-1', 'page-1');
  });

  it('keeps the versions usable when the saved copies cannot be loaded', async () => {
    copiesService.listSavedCopies.mockRejectedValue(new Error('down'));
    const wrapper = await mountAndOpen();

    expect(wrapper.findAll('.version-item')).toHaveLength(3);
    expect(wrapper.find('[data-test="copies-failed"]').exists()).toBe(true);
  });

  it('shows the empty state only when there is neither a version nor a copy', async () => {
    copiesService.listSavedCopies.mockResolvedValue({ copies: [makeCopy()] });
    const wrapper = await mountAndOpen({}, []);

    expect(wrapper.find('.modal-empty').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="saved-copy"]')).toHaveLength(1);
  });

  it('previews a copy and offers both ways back on a live page', async () => {
    const wrapper = await openCopy({ live: () => livePage });

    expect(wrapper.find('.preview-text').text()).toBe('Old words');
    expect(wrapper.find('[data-test="compare"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="replace"]').exists()).toBe(true);
  });

  it('lets a view-only member read a copy but not bring it back', async () => {
    const wrapper = await openCopy({ access: 'read-only', live: () => livePage });

    expect(wrapper.find('.preview-text').text()).toBe('Old words');
    expect(wrapper.find('[data-test="replace"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="advice"]').text()).toContain('Only a member who can edit');
  });

  it('offers no restore when the page is not live', async () => {
    const wrapper = await openCopy();

    expect(wrapper.find('[data-test="replace"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="advice"]').text()).toContain('live editing');
  });

  it('shows names and dates only in a locked workspace', async () => {
    savedCopy.readSavedCopy.mockResolvedValue({ kind: 'locked' });
    const wrapper = await openCopy({ live: () => livePage });

    expect(wrapper.text()).toContain('Unlock the workspace to read this saved copy.');
    expect(wrapper.find('.preview-text').exists()).toBe(false);
    expect(wrapper.find('[data-test="replace"]').exists()).toBe(false);
  });

  it('offers no restore for a copy this editor cannot hold', async () => {
    savedCopy.readSavedCopy.mockResolvedValue({ ...textCopy(), blocks: null });
    const wrapper = await openCopy({ live: () => livePage });

    expect(wrapper.find('[data-test="replace"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="advice"]').text()).toContain('cannot bring it back');
  });

  it('replaces the page with the whole copy, then closes', async () => {
    const wrapper = await openCopy({ live: () => livePage });

    await wrapper.find('[data-test="replace"]').trigger('click');
    await flushPromises();

    expect(savedCopy.restoreIntoLivePage).toHaveBeenCalledWith(
      livePage,
      expect.objectContaining({ compared: [], chosen: ['k-old'], copyDoc: null })
    );
    expect(wrapper.emitted('close')).toBeTruthy();
  });

  it('says why nothing changed when the page could not be kept first', async () => {
    savedCopy.restoreIntoLivePage.mockRejectedValue(new ApiError('DEVICE_COPY_STORAGE_FULL', 'x'));
    const wrapper = await openCopy({ live: () => livePage });

    await wrapper.find('[data-test="replace"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('.restore-status').text()).toContain('nothing was changed');
    expect(wrapper.emitted('close')).toBeFalsy();
  });

  it('names a locked workspace as the reason', async () => {
    savedCopy.restoreIntoLivePage.mockRejectedValue(new WorkspaceLockedError());
    const wrapper = await openCopy({ live: () => livePage });

    await wrapper.find('[data-test="replace"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('.restore-status').text()).toContain('Unlock the workspace');
  });

  it('says so when part of the page changed meanwhile', async () => {
    savedCopy.restoreIntoLivePage.mockResolvedValue(1);
    const wrapper = await openCopy({ live: () => livePage });

    await wrapper.find('[data-test="replace"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('.restore-status').text()).toContain('Part of the page changed');
    expect(wrapper.emitted('close')).toBeFalsy();
  });

  it('opens the compare screen and applies the choices', async () => {
    const wrapper = await openCopy({ live: () => livePage });

    await wrapper.find('[data-test="compare"]').trigger('click');
    await flushPromises();
    const compare = wrapper.findComponent({ name: 'ComparePages' });
    expect(compare.exists()).toBe(true);
    compare.vm.$emit('apply', ['k-old']);
    await flushPromises();

    expect(savedCopy.restoreIntoLivePage).toHaveBeenCalledWith(
      livePage,
      expect.objectContaining({ compared: [], chosen: ['k-old'] })
    );
  });

  it('leaves the history open when the compare screen is cancelled with Escape', async () => {
    mockVersionsService.getVersions.mockResolvedValue(makeVersions());
    const wrapper = mount(VersionHistoryModal, {
      attachTo: document.body,
      props: { ...defaultProps, live: () => livePage },
      global: { stubs: { Teleport: true, Transition: true } },
    });
    await wrapper.setProps({ isOpen: true });
    await flushPromises();
    await wrapper.find('[data-test="saved-copy"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-test="compare"]').trigger('click');
    await flushPromises();

    await wrapper.find('.compare').trigger('keydown', { key: 'Escape' });
    await flushPromises();

    expect(wrapper.emitted('close')).toBeFalsy();
    expect(wrapper.findComponent({ name: 'ComparePages' }).exists()).toBe(false);
    expect(savedCopy.restoreIntoLivePage).not.toHaveBeenCalled();
    // The focus goes back to the button that opened the screen
    expect(document.activeElement?.getAttribute('data-test')).toBe('compare');
    wrapper.unmount();
  });
});

describe('VersionHistoryModal keyboard', () => {
  let opener: HTMLButtonElement;
  let wrapper: ReturnType<typeof mountModal>;

  beforeEach(async () => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    workspace.state = { kind: 'plain' };
    copiesService.listSavedCopies.mockResolvedValue({ copies: [] });
    mockVersionsService.getVersions.mockResolvedValue(makeVersions());
    mockVersionsService.getVersion.mockResolvedValue({ htmlContent: '<p>Saved words</p>' });
    opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    wrapper = mount(VersionHistoryModal, {
      attachTo: document.body,
      props: defaultProps,
      // A real Teleport: its stub remounts the content on every change
      global: { stubs: { Transition: true } },
    });
    await wrapper.setProps({ isOpen: true });
    await flushPromises();
  });

  afterEach(() => {
    wrapper.unmount();
    opener.remove();
  });

  const body = new DOMWrapper(document.body);
  const find = (selector: string) => body.find(selector);
  const dialog = () => find('[role="dialog"]');
  const close = () => find('.close-btn').element;
  const entries = () => body.findAll('.version-item');
  const press = (key: string, shiftKey = false) =>
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })
    );

  it('is a modal dialog that takes the focus when it opens', () => {
    expect(dialog().attributes('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(close());
  });

  it('keeps Tab and Shift+Tab inside', () => {
    press('Tab', true);
    expect(document.activeElement).toBe(entries().at(-1)!.element);

    press('Tab');
    expect(document.activeElement).toBe(close());
  });

  it('closes on Escape', () => {
    press('Escape');

    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('gives the focus back to what had it, on close', async () => {
    await wrapper.setProps({ isOpen: false });

    expect(document.activeElement).toBe(opener);
  });

  it('moves the focus to the preview, and back to the entry it came from', async () => {
    await entries()[1]!.trigger('click');
    await flushPromises();
    expect(document.activeElement).toBe(find('.preview-title').element);

    await find('[data-test="back"]').trigger('click');
    await flushPromises();
    expect(document.activeElement).toBe(entries()[1]!.element);
  });

  it.each([
    ['a 409', new ApiError('CONTENT_CHANGED', 'x'), 'unavailable'],
    ['a read-only refusal', new ApiError('PAGE_READ_ONLY', 'x'), 'read-only'],
    ['an unsaved edit', null, 'unavailable'],
  ] as const)('keeps the focus in the dialog after %s', async (_case, refusal, access) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    prepare.mockResolvedValue(refusal ? 7 : null);
    mockVersionsService.restoreVersion.mockRejectedValue(refusal);
    await entries()[0]!.trigger('click');
    await flushPromises();
    const button = find('[data-test="restore"]');
    (button.element as HTMLElement).focus();

    await button.trigger('click');
    await flushPromises();
    // The page was read again: the button goes
    await wrapper.setProps({ access });

    expect(find('[data-test="restore"]').exists()).toBe(false);
    expect(dialog().element.contains(document.activeElement)).toBe(true);
    press('Escape');
    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('keeps the focus inside while a restore removes nothing it stood on', async () => {
    await entries()[0]!.trigger('click');
    await flushPromises();
    (find('[data-test="restore"]').element as HTMLElement).focus();

    press('Tab');

    expect(document.activeElement).toBe(close());
  });
});

describe('VersionHistoryModal on a canvas', () => {
  const canvasDoc = () => {
    const doc = new Y.Doc();
    doc.getMap('canvas-elements').set('e1', { id: 'e1', type: 'sticky', x: 0, y: 0 });
    doc.getMap('canvas-elements').set('e2', { id: 'e2', type: 'rect', x: 9, y: 9 });
    return doc;
  };
  const board = {
    orgId: 'org-1',
    pageId: 'page-1',
    editor: null,
    doc: new Y.Doc(),
    current: () => true,
  } as LivePage;
  let copyDoc: Y.Doc;

  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    workspace.state = { kind: 'plain' };
    copyDoc = canvasDoc();
    copiesService.listSavedCopies.mockResolvedValue({ copies: [makeCopy()] });
    savedCopy.readSavedCopy.mockResolvedValue({
      kind: 'text',
      text: '',
      blocks: null,
      doc: copyDoc,
      html: null,
    });
    savedCopy.restoreIntoLivePage.mockResolvedValue(0);
  });

  async function openCanvasCopy(props: Partial<typeof defaultProps> = {}) {
    const wrapper = await mountAndOpen({ canvas: true, schema: null as never, ...props });
    await wrapper.find('[data-test="saved-copy"]').trigger('click');
    await flushPromises();
    return wrapper;
  }

  it('lists only saved copies: a canvas has no versions', async () => {
    const wrapper = await mountAndOpen({ canvas: true });

    expect(mockVersionsService.getVersions).not.toHaveBeenCalled();
    expect(wrapper.find('#version-history-title').text()).toBe('Saved copies');
    expect(wrapper.findAll('[data-test="saved-copy"]')).toHaveLength(1);
  });

  it('draws the copy read-only and counts its elements', async () => {
    const wrapper = await openCanvasCopy({ live: () => board });

    const drawn = wrapper.find('[data-test="board"]');
    expect(drawn.attributes('data-count')).toBe('2');
    expect(wrapper.find('[data-test="canvas-count"]').text()).toContain('2 canvas elements');
    expect(wrapper.find('[data-test="compare"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="replace"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="advice"]').text()).toContain('No element is removed');
  });

  it('adds the elements back through the one restore function, then closes', async () => {
    const wrapper = await openCanvasCopy({ live: () => board });

    await wrapper.find('[data-test="add-back"]').trigger('click');
    await flushPromises();

    expect(savedCopy.restoreIntoLivePage).toHaveBeenCalledWith(board, {
      compared: [],
      chosen: [],
      originals: new Map(),
      copyDoc,
    });
    expect(useToast().toasts.value.at(-1)?.message).toContain('back on the canvas');
    expect(wrapper.emitted('close')).toBeTruthy();
  });

  it('lets a view-only member look at the copy but not add it back', async () => {
    const wrapper = await openCanvasCopy({ access: 'read-only', live: () => null });

    expect(wrapper.find('[data-test="board"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="add-back"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="advice"]').text()).toContain('Only a member who can edit');
  });

  it('offers nothing when the canvas is not live', async () => {
    const wrapper = await openCanvasCopy();

    expect(wrapper.find('[data-test="add-back"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="advice"]').text()).toContain(
      'canvas is open for live editing'
    );
  });

  it('offers nothing for a copy with no canvas elements', async () => {
    savedCopy.readSavedCopy.mockResolvedValue({
      kind: 'text',
      text: 'Some text',
      blocks: null,
      doc: null,
      html: null,
    });
    const wrapper = await openCanvasCopy({ live: () => board });

    expect(wrapper.find('[data-test="board"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="add-back"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="advice"]').text()).toContain('cannot be added to the canvas');
  });

  it('says why nothing changed when the canvas could not be kept first', async () => {
    savedCopy.restoreIntoLivePage.mockRejectedValue(new ApiError('DEVICE_COPY_STORAGE_FULL', 'x'));
    const wrapper = await openCanvasCopy({ live: () => board });

    await wrapper.find('[data-test="add-back"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('.restore-status').text()).toContain('nothing was changed');
    expect(wrapper.emitted('close')).toBeFalsy();
  });

  describe('a version with sealed entries', () => {
    const readable = makeVersions()[1]!;

    it('has no note that its text can be older', async () => {
      const wrapper = await mountAndOpen({}, [{ ...readable, id: 's', yjsFormat: 2 }, readable]);
      const [first, second] = wrapper.findAll('.version-item');
      expect(first!.find('.version-note').exists()).toBe(false);
      expect(second!.find('.version-note').exists()).toBe(true);
    });
  });

  it('takes the text of a version off the screen when the workspace is locked', async () => {
    mockVersionsService.getVersion.mockResolvedValue({ htmlContent: '<p>Secret</p>' });
    const wrapper = await mountAndOpen();
    await wrapper.find('.version-item').trigger('click');
    await flushPromises();
    expect(wrapper.find('.preview-text').text()).toBe('Secret');

    lock.isUnlocked.value = false;
    await flushPromises();

    expect(wrapper.find('.preview-text').exists()).toBe(false);
    expect(wrapper.html()).not.toContain('Secret');
    lock.isUnlocked.value = true;
  });
});
