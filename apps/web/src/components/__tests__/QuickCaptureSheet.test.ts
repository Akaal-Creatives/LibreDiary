import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import QuickCaptureSheet from '../QuickCaptureSheet.vue';
import { ApiError } from '@/services/api';
import type * as OfflineQueueModule from '@/composables/useOfflineQueue';

const mocks = vi.hoisted(() => ({
  createPage: vi.fn(),
  updatePageData: vi.fn(),
  enqueue: vi.fn(),
  toastInfo: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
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
  })),
}));

vi.mock('@/stores/pages', () => ({
  usePagesStore: vi.fn(() => ({
    pages: new Map(),
    rootPages: [],
    createPage: mocks.createPage,
    updatePageData: mocks.updatePageData,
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
