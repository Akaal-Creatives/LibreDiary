import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ref, shallowRef } from 'vue';

const mockPagesStore = vi.hoisted(() => ({
  fetchPage: vi.fn(),
  setCurrentPage: vi.fn(),
  expandToPage: vi.fn(),
  updatePageData: vi.fn(),
  pages: new Map<string, { title: string }>(),
}));
const mockSyncStore = vi.hoisted(() => ({
  startOperation: vi.fn(),
  markSaving: vi.fn(),
  markSaved: vi.fn(),
  markError: vi.fn(),
}));

vi.mock('@/stores', () => ({
  usePagesStore: () => mockPagesStore,
  useSyncStore: () => mockSyncStore,
  useAuthStore: () => ({ currentOrganizationId: 'org-1', user: { id: 'user-1' } }),
  useOfflineStore: () => ({ refreshAfterClose: vi.fn() }),
}));

vi.mock('@/composables', () => ({
  useCollaboration: () => ({
    isConnected: ref(false),
    isReadOnly: ref(false),
    isSynced: ref(false),
    connectionError: ref(null),
    connectedUsers: ref([]),
    isLocalLoaded: ref(false),
    ydoc: shallowRef(null),
    disconnect: vi.fn(),
  }),
}));

// These tests are about other behaviour: the canvas is never made live
vi.mock('@/services/canvas-adoption', () => ({
  adoptCanvasOnOpen: vi.fn().mockResolvedValue({ kind: 'skipped', reason: 'off' }),
  mayAdoptCanvas: vi.fn().mockReturnValue(false),
}));

vi.mock('@/components/PageBreadcrumbs.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/components/canvas/CanvasToolbar.vue', () => ({
  default: { template: '<div class="stub-toolbar" />' },
}));
vi.mock('@/components/canvas/WhiteboardCanvas.vue', () => ({
  default: { props: ['readOnly'], template: '<div class="stub-whiteboard" />' },
}));

import CanvasView from '../CanvasView.vue';
import { ApiError } from '@/services/api';
import { emulateBlurOnRemoval } from '@/test/blur-on-removal';
import { focusAndType } from '@/test/focus-title';

type Wrapper = ReturnType<typeof mountCanvas>;

function mountCanvas() {
  return mount(CanvasView, { props: { canvasId: 'canvas-1' } });
}

async function typeTitle(wrapper: Wrapper, title: string) {
  const heading = wrapper.find('.canvas-title');
  heading.element.textContent = title;
  await heading.trigger('blur');
}

const leaves = [
  ['unmount', async (w: Wrapper) => w.unmount()],
  ['canvas switch', (w: Wrapper) => w.setProps({ canvasId: 'canvas-2' })],
] as const;

describe('CanvasView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mockPagesStore.fetchPage.mockResolvedValue({ title: 'Plan' });
    mockPagesStore.updatePageData.mockResolvedValue({});
    mockPagesStore.pages.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  /** Mount and pass the 5 s load timeout, so the header is shown. */
  async function mountShown(): Promise<Wrapper> {
    const wrapper = mountCanvas();
    await vi.advanceTimersByTimeAsync(5000);
    return wrapper;
  }

  describe('load errors', () => {
    it('shows the load-failed text for an error that is not the network', async () => {
      mockPagesStore.fetchPage.mockRejectedValue(new ApiError('FORBIDDEN', 'no'));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const wrapper = mountCanvas();
      await flushPromises();

      expect(wrapper.find('.canvas-error').text()).toContain('Failed to load canvas');
      expect(wrapper.find('.canvas-error button').text()).toBe('Try again');
    });
  });

  describe('pending title', () => {
    it.each(leaves)('saves the last title to the edited canvas on %s, once', async (_n, leave) => {
      const wrapper = await mountShown();
      await typeTitle(wrapper, 'Draft');
      await typeTitle(wrapper, 'Final');
      await vi.advanceTimersByTimeAsync(100);

      await leave(wrapper);
      await vi.advanceTimersByTimeAsync(1000);

      expect(mockPagesStore.updatePageData.mock.calls).toEqual([['canvas-1', { title: 'Final' }]]);
      expect(mockSyncStore.markSaved).toHaveBeenCalledWith('title-canvas-1');
    });

    it.each(leaves)('does not save again on %s after the delay ran', async (_n, leave) => {
      const wrapper = await mountShown();
      await typeTitle(wrapper, 'Saved');
      await vi.advanceTimersByTimeAsync(600);

      await leave(wrapper);
      await vi.advanceTimersByTimeAsync(1000);

      expect(mockPagesStore.updatePageData).toHaveBeenCalledTimes(1);
    });

    it.each(leaves)('sends nothing on %s when no title was edited', async (_n, leave) => {
      const wrapper = await mountShown();

      await leave(wrapper);
      await vi.advanceTimersByTimeAsync(1000);

      expect(mockPagesStore.updatePageData).not.toHaveBeenCalled();
    });

    it.each(leaves)('saves a title that still has the focus on %s', async (_n, leave) => {
      const wrapper = mountCanvas();
      await vi.advanceTimersByTimeAsync(5000);
      await focusAndType(wrapper, '.canvas-title', 'Still typing');

      await leave(wrapper);
      await vi.advanceTimersByTimeAsync(1000);

      expect(mockPagesStore.updatePageData.mock.calls).toEqual([
        ['canvas-1', { title: 'Still typing' }],
      ]);
    });

    it('does not give the removed title to the next canvas (Chromium blur)', async () => {
      emulateBlurOnRemoval();
      const wrapper = mountCanvas();
      await vi.advanceTimersByTimeAsync(5000);
      await focusAndType(wrapper, '.canvas-title', 'Still typing');

      await wrapper.setProps({ canvasId: 'canvas-2' });
      await vi.advanceTimersByTimeAsync(1000);
      wrapper.unmount();
      vi.restoreAllMocks();

      expect(mockPagesStore.updatePageData.mock.calls).toEqual([
        ['canvas-1', { title: 'Still typing' }],
      ]);
    });

    it('stores the default title when the heading is emptied', async () => {
      const wrapper = await mountShown();

      await typeTitle(wrapper, '');
      await vi.advanceTimersByTimeAsync(600);

      expect(mockPagesStore.updatePageData).toHaveBeenCalledWith('canvas-1', {
        title: 'Untitled Canvas',
      });
    });
  });

  describe('a member who can only view', () => {
    const board = (w: Wrapper) => w.findComponent('.stub-whiteboard');

    it('gets a read-only canvas and sends no write', async () => {
      mockPagesStore.fetchPage.mockResolvedValue({ title: 'Plan', canEdit: false });
      const wrapper = await mountShown();

      expect(wrapper.find('.canvas-title').attributes('contenteditable')).toBe('false');
      expect(wrapper.find('.stub-toolbar').exists()).toBe(false);
      expect(board(wrapper).props('readOnly')).toBe(true);
      expect(wrapper.text()).toContain('You can read this page. You cannot change it.');

      await typeTitle(wrapper, 'Forced');
      await vi.advanceTimersByTimeAsync(1000);
      wrapper.unmount();

      expect(mockPagesStore.updatePageData).not.toHaveBeenCalled();
    });

    it('changes nothing for a member who can edit', async () => {
      mockPagesStore.fetchPage.mockResolvedValue({ title: 'Plan', canEdit: true });
      const wrapper = await mountShown();

      expect(wrapper.find('.canvas-title').attributes('contenteditable')).toBe('true');
      expect(wrapper.find('.stub-toolbar').exists()).toBe(true);
      expect(board(wrapper).props('readOnly')).toBe(false);
      expect(wrapper.text()).not.toContain('You cannot change it.');
    });

    it('turns read-only when a title save is refused', async () => {
      mockPagesStore.updatePageData.mockRejectedValue(new ApiError('PAGE_READ_ONLY', 'view only'));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const wrapper = await mountShown();
      await typeTitle(wrapper, 'New name');
      await vi.advanceTimersByTimeAsync(1000);

      expect(board(wrapper).props('readOnly')).toBe(true);
    });
  });
});
