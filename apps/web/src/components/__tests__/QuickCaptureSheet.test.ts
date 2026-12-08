import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import QuickCaptureSheet from '../QuickCaptureSheet.vue';
import { ApiError } from '@/services/api';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import type * as OfflineQueueModule from '@/composables/useOfflineQueue';

const mocks = vi.hoisted(() => ({
  createPage: vi.fn(),
  updatePageData: vi.fn(),
  fetchPage: vi.fn(),
  enqueue: vi.fn(),
  toastInfo: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  org: { isEncrypted: false },
  isUnlocked: { value: false },
  getWorkspaceKey: vi.fn(),
}));

vi.mock('@/composables/useEncryption', () => ({
  useEncryption: () => ({
    isUnlocked: mocks.isUnlocked,
    getWorkspaceKey: mocks.getWorkspaceKey,
  }),
}));

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: vi.fn(),
  }),
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: vi.fn(() => ({
    currentOrganizationId: 'org-1',
    currentOrganization: mocks.org,
    user: { id: 'user-1' },
  })),
}));

vi.mock('@/stores/pages', () => ({
  usePagesStore: vi.fn(() => ({
    pages: new Map(),
    rootPages: [],
    createPage: mocks.createPage,
    updatePageData: mocks.updatePageData,
    fetchPage: mocks.fetchPage,
    isCiphertext: () => false,
  })),
}));

vi.mock('@/composables/useInbox', () => ({
  useInbox: vi.fn(() => ({
    ensureInbox: vi.fn().mockResolvedValue('inbox-page-id'),
    inboxPageId: { value: 'inbox-page-id' },
  })),
}));

vi.mock('@/composables/useOfflineQueue', async (importOriginal) => {
  const actual = await importOriginal<typeof OfflineQueueModule>();
  return {
    captureBodyToHtml: actual.captureBodyToHtml,
    writeCapturePage: actual.writeCapturePage,
    useOfflineQueue: vi.fn(() => ({
      enqueue: mocks.enqueue,
      pending: { value: [] },
      processing: { value: false },
      processQueue: vi.fn(),
      remove: vi.fn(),
      clear: vi.fn(),
    })),
  };
});

vi.mock('@/composables/useToast', () => ({
  useToast: vi.fn(() => ({
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
    warning: vi.fn(),
  })),
}));

vi.mock('@/composables/useSidebar', () => ({
  useSidebar: vi.fn(() => ({
    isMobile: { value: false },
    isOpen: { value: true },
    isOverlay: { value: false },
  })),
}));

vi.mock('@/services', () => ({
  pagesService: {
    createPage: vi.fn(),
    getPageTree: vi.fn(),
  },
}));

describe('QuickCaptureSheet', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    mocks.createPage.mockResolvedValue({ id: 'new-page', title: 'Test' });
    mocks.updatePageData.mockResolvedValue({});
    mocks.fetchPage.mockResolvedValue({ htmlContent: null, contentRevision: 0 });
    mocks.org.isEncrypted = false;
    mocks.isUnlocked.value = false;
    mocks.getWorkspaceKey.mockResolvedValue(new Uint8Array(32));
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  });

  async function fillAndSave(title: string, body: string) {
    const wrapper = mount(QuickCaptureSheet, {
      props: { open: true },
      global: { stubs: { Teleport: true } },
    });
    await wrapper.find('.capture-input-title').setValue(title);
    await wrapper.find('.capture-input-body').setValue(body);
    await wrapper.find('form').trigger('submit');
    await new Promise((r) => setTimeout(r, 0));
    return wrapper;
  }

  it('saves the body as page content when online', async () => {
    const wrapper = await fillAndSave('Idea', 'line one\nline <two>');

    expect(mocks.createPage).toHaveBeenCalledWith({ title: 'Idea', parentId: 'inbox-page-id' });
    expect(mocks.updatePageData).toHaveBeenCalledWith('new-page', {
      htmlContent: '<p>line one</p><p>line &lt;two&gt;</p>',
      expectedRevision: 0,
      source: 'quick-capture',
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).toHaveBeenCalled();
    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('queues the capture when the server cannot be reached', async () => {
    mocks.createPage.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));

    await fillAndSave('Idea', 'body');

    expect(mocks.enqueue).toHaveBeenCalledWith({
      title: 'Idea',
      body: 'body',
      parentId: 'inbox-page-id',
      orgId: 'org-1',
      pageId: undefined,
    });
    expect(mocks.toastInfo).toHaveBeenCalledWith('quickCapture.queuedOffline');
  });

  it('stays open with the text when the capture cannot be queued safely', async () => {
    mocks.createPage.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));
    mocks.enqueue.mockRejectedValueOnce(new Error('No public key to protect the text with'));

    const wrapper = await fillAndSave('Idea', 'body');

    expect(mocks.toastError).toHaveBeenCalledWith('quickCapture.failedToSave');
    expect(mocks.toastInfo).not.toHaveBeenCalled();
    expect(wrapper.emitted('close')).toBeUndefined();
  });

  it('queues with the page id when only the body write hits a network error', async () => {
    mocks.updatePageData.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));

    await fillAndSave('Idea', 'body');

    expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({ pageId: 'new-page' }));
  });

  it('shows an error and does not queue on a server error', async () => {
    mocks.createPage.mockRejectedValue(new ApiError('VALIDATION_ERROR', 'bad'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await fillAndSave('Idea', '');

    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith('quickCapture.failedToSave');
  });

  const submitAgain = async (wrapper: Awaited<ReturnType<typeof fillAndSave>>) => {
    await wrapper.find('form').trigger('submit');
    await new Promise((r) => setTimeout(r, 0));
  };

  describe('locked encrypted workspace', () => {
    beforeEach(() => {
      mocks.org.isEncrypted = true;
    });

    it('queues a capture with a body without creating or sending anything', async () => {
      const wrapper = await fillAndSave('Idea', 'secret');

      expect(mocks.createPage).not.toHaveBeenCalled();
      expect(mocks.updatePageData).not.toHaveBeenCalled();
      expect(mocks.enqueue).toHaveBeenCalledWith({
        title: 'Idea',
        body: 'secret',
        parentId: 'inbox-page-id',
        orgId: 'org-1',
      });
      expect(mocks.toastInfo).toHaveBeenCalledWith('quickCapture.queuedLocked');
      expect(wrapper.emitted('close')).toHaveLength(1);
    });

    it('creates no page for a member who has unlocked but has no key yet', async () => {
      mocks.isUnlocked.value = true;
      mocks.getWorkspaceKey.mockResolvedValue(null);

      await fillAndSave('Idea', 'secret');

      expect(mocks.createPage).not.toHaveBeenCalled();
      expect(mocks.enqueue).toHaveBeenCalledTimes(1);
    });

    it('creates a title-only capture at once', async () => {
      await fillAndSave('Idea', '');

      expect(mocks.createPage).toHaveBeenCalledTimes(1);
      expect(mocks.enqueue).not.toHaveBeenCalled();
    });

    it('queues with the page id when the workspace locks during the save', async () => {
      mocks.isUnlocked.value = true;
      mocks.updatePageData.mockRejectedValue(new WorkspaceLockedError());

      const wrapper = await fillAndSave('Idea', 'secret');

      expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({ pageId: 'new-page' }));
      expect(mocks.toastInfo).toHaveBeenCalledWith('quickCapture.queuedLocked');
      expect(wrapper.emitted('close')).toHaveLength(1);

      mocks.isUnlocked.value = false;
      await submitAgain(wrapper);
      expect(mocks.createPage).toHaveBeenCalledTimes(1);
    });
  });

  it('queues the capture and shows an error when the page keeps changing', async () => {
    mocks.updatePageData.mockRejectedValue(new ApiError('CONTENT_CHANGED', 'changed'));

    const wrapper = await fillAndSave('Idea', 'body');

    expect(mocks.updatePageData).toHaveBeenCalledTimes(2);
    expect(mocks.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ pageId: 'new-page', body: 'body' })
    );
    expect(mocks.toastError).toHaveBeenCalledWith('quickCapture.pageChanged');
    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('says that a live page kept the note for a member, and queues nothing', async () => {
    mocks.updatePageData.mockRejectedValue(new ApiError('STORED_AS_INCOMING_COPY', 'kept'));

    const wrapper = await fillAndSave('Idea', 'body');

    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.toastInfo).toHaveBeenCalledWith('pageBody.storedForReview');
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it.each([
    ['INCOMING_COPY_TOO_LARGE', 'tooLarge'],
    ['TOO_MANY_INCOMING_COPIES', 'tooMany'],
  ])('keeps the note on the device when %s refused it', async (code, key) => {
    mocks.updatePageData.mockRejectedValue(new ApiError(code, 'refused'));

    await fillAndSave('Idea', 'body');

    expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({ body: 'body' }));
    expect(mocks.toastError).toHaveBeenCalledWith(`quickCapture.${key}`);
  });

  describe('retry after a failed body write', () => {
    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      mocks.updatePageData.mockRejectedValueOnce(new ApiError('INTERNAL_ERROR', 'boom'));
    });

    it('reuses the page for every further attempt', async () => {
      mocks.updatePageData.mockRejectedValueOnce(new ApiError('INTERNAL_ERROR', 'boom'));
      const wrapper = await fillAndSave('Idea', 'body');
      await submitAgain(wrapper);
      await submitAgain(wrapper);

      expect(mocks.createPage).toHaveBeenCalledTimes(1);
      expect(mocks.updatePageData).toHaveBeenLastCalledWith('new-page', {
        htmlContent: '<p>body</p>',
        expectedRevision: 0,
        source: 'quick-capture',
      });
      expect(wrapper.emitted('close')).toHaveLength(1);
    });

    it('saves a title that was changed before the retry', async () => {
      const wrapper = await fillAndSave('Idea', 'body');
      await wrapper.find('.capture-input-title').setValue('Better idea');
      await submitAgain(wrapper);

      expect(mocks.createPage).toHaveBeenCalledTimes(1);
      expect(mocks.updatePageData).toHaveBeenCalledWith('new-page', { title: 'Better idea' });
    });

    it('keeps the page id when the retry is queued offline', async () => {
      const wrapper = await fillAndSave('Idea', 'body');
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
      await submitAgain(wrapper);

      expect(mocks.enqueue).toHaveBeenCalledWith(expect.objectContaining({ pageId: 'new-page' }));
    });

    it('starts a new page when the sheet opens again', async () => {
      const wrapper = await fillAndSave('Idea', 'body');
      await wrapper.setProps({ open: false });
      await wrapper.setProps({ open: true });
      await wrapper.find('.capture-input-title').setValue('Next');
      await submitAgain(wrapper);

      expect(mocks.createPage).toHaveBeenCalledTimes(2);
    });
  });

  it('should not render when open is false', () => {
    const wrapper = mount(QuickCaptureSheet, {
      props: { open: false },
      global: { stubs: { Teleport: true } },
    });

    expect(wrapper.find('.capture-backdrop').exists()).toBe(false);
  });

  it('should render when open is true', () => {
    const wrapper = mount(QuickCaptureSheet, {
      props: { open: true },
      global: { stubs: { Teleport: true } },
    });

    expect(wrapper.find('.capture-backdrop').exists()).toBe(true);
    expect(wrapper.find('.capture-title').text()).toBe('quickCapture.title');
  });

  it('should have a title input and body textarea', () => {
    const wrapper = mount(QuickCaptureSheet, {
      props: { open: true },
      global: { stubs: { Teleport: true } },
    });

    expect(wrapper.find('.capture-input-title').exists()).toBe(true);
    expect(wrapper.find('.capture-input-body').exists()).toBe(true);
  });

  it('should have a parent page selector', () => {
    const wrapper = mount(QuickCaptureSheet, {
      props: { open: true },
      global: { stubs: { Teleport: true } },
    });

    expect(wrapper.find('.capture-select').exists()).toBe(true);
  });

  it('should emit close when close button is clicked', async () => {
    const wrapper = mount(QuickCaptureSheet, {
      props: { open: true },
      global: { stubs: { Teleport: true } },
    });

    await wrapper.find('.capture-close').trigger('click');
    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('should emit close when cancel button is clicked', async () => {
    const wrapper = mount(QuickCaptureSheet, {
      props: { open: true },
      global: { stubs: { Teleport: true } },
    });

    await wrapper.find('.capture-btn-cancel').trigger('click');
    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('should disable save button when title is empty', () => {
    const wrapper = mount(QuickCaptureSheet, {
      props: { open: true },
      global: { stubs: { Teleport: true } },
    });

    const saveBtn = wrapper.find('.capture-btn-save');
    expect(saveBtn.attributes('disabled')).toBeDefined();
  });

  it('should emit close on Escape key', async () => {
    const wrapper = mount(QuickCaptureSheet, {
      props: { open: true },
      global: { stubs: { Teleport: true } },
    });

    await wrapper.find('.capture-backdrop').trigger('keydown', { key: 'Escape' });
    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('should apply mobile class when isMobile is true', async () => {
    const { useSidebar } = await import('@/composables/useSidebar');
    (useSidebar as ReturnType<typeof vi.fn>).mockReturnValue({
      isMobile: { value: true },
      isOpen: { value: true },
      isOverlay: { value: true },
    });

    const wrapper = mount(QuickCaptureSheet, {
      props: { open: true },
      global: { stubs: { Teleport: true } },
    });

    expect(wrapper.find('.capture-backdrop.is-mobile').exists()).toBe(true);
    expect(wrapper.find('.capture-sheet.is-mobile').exists()).toBe(true);
    expect(wrapper.find('.sheet-handle').exists()).toBe(true);
  });
});
