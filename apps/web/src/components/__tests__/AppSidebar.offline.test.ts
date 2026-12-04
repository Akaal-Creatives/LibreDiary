import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { ApiError } from '@/services/api';

const mocks = vi.hoisted(() => ({
  fetchDatabases: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  toastInfo: vi.fn(),
  autoSync: vi.fn(),
  syncOutbox: vi.fn(),
  syncPageOutbox: vi.fn(),
  refreshUploads: vi.fn(),
  syncUploads: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ name: 'dashboard', fullPath: '/dashboard', params: {} }),
  RouterLink: { template: '<a><slot /></a>', props: ['to'] },
}));

vi.mock('@/stores', () => ({
  useAuthStore: () => ({
    user: { name: 'Test', email: 'test@test.com' },
    currentOrganizationId: 'org-1',
  }),
  usePagesStore: () => ({
    syncPageOutbox: mocks.syncPageOutbox,
    pageTree: [],
    rootPages: [],
    favorites: [],
    loading: false,
    fetchPageTree: vi.fn().mockResolvedValue(undefined),
    fetchFavorites: vi.fn().mockResolvedValue(undefined),
  }),
  useDatabasesStore: () => ({
    databaseList: [],
    fetchDatabases: mocks.fetchDatabases,
    syncOutbox: mocks.syncOutbox,
  }),
  useOfflineStore: () => ({
    keptPageIds: new Set<string>(),
    refresh: vi.fn().mockResolvedValue(undefined),
    autoSync: mocks.autoSync,
  }),
  useUploadsStore: () => ({
    refresh: mocks.refreshUploads,
    requestSync: mocks.syncUploads,
  }),
}));

vi.mock('@/composables', () => ({
  useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }),
  useToast: () => ({
    error: mocks.toastError,
    success: vi.fn(),
    warning: mocks.toastWarning,
    info: mocks.toastInfo,
  }),
}));

vi.mock('@/composables/useKeyboardShortcuts', () => ({
  useKeyboardShortcuts: () => ({ register: vi.fn() }),
}));

vi.mock('@/composables/useSidebar', () => ({
  useSidebar: () => ({ isOverlay: { value: false }, isOpen: { value: true }, close: vi.fn() }),
}));

import AppSidebar from '../AppSidebar.vue';

function mountSidebar() {
  const stub = { template: '<div />' };
  return mount(AppSidebar, {
    global: {
      stubs: {
        OrganizationSwitcher: stub,
        PageTreeItem: stub,
        PageContextMenu: stub,
        SaveAsTemplateModal: stub,
        FavoritesSection: stub,
        NotificationBell: stub,
        LanguageSwitcher: stub,
        SearchModal: stub,
        SidebarSkeleton: stub,
        DatabaseTemplatePicker: stub,
        Transition: true,
        TransitionGroup: true,
      },
    },
  });
}

enableAutoUnmount(afterEach);

describe('AppSidebar offline', () => {
  beforeEach(() => {
    mocks.fetchDatabases.mockReset();
    mocks.syncOutbox.mockReset().mockResolvedValue(null);
    mocks.syncPageOutbox.mockReset().mockResolvedValue(undefined);
    mocks.refreshUploads.mockReset().mockResolvedValue(undefined);
    mocks.syncUploads.mockReset();
    mocks.toastError.mockReset();
    mocks.autoSync.mockReset();
  });

  it('shows no error toast when a fetch fails because the network is down', async () => {
    mocks.fetchDatabases.mockRejectedValue(new ApiError('NETWORK_ERROR', 'offline'));
    mountSidebar();
    await flushPromises();

    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.autoSync).toHaveBeenCalled();
  });

  it('still shows the error toast for a server error', async () => {
    mocks.fetchDatabases.mockRejectedValue(new ApiError('SERVER_ERROR', 'boom'));
    mountSidebar();
    await flushPromises();

    expect(mocks.toastError).toHaveBeenCalledTimes(1);
  });

  it('updates the kept pages when the connection comes back', async () => {
    mocks.fetchDatabases.mockResolvedValue(undefined);
    const wrapper = mountSidebar();
    await flushPromises();
    mocks.autoSync.mockReset();

    window.dispatchEvent(new Event('online'));
    expect(mocks.autoSync).toHaveBeenCalledTimes(1);

    wrapper.unmount();
    window.dispatchEvent(new Event('online'));
    expect(mocks.autoSync).toHaveBeenCalledTimes(1);
  });

  it('sends the offline database changes when the connection comes back', async () => {
    mocks.fetchDatabases.mockResolvedValue(undefined);
    mountSidebar();
    await flushPromises();
    mocks.syncOutbox.mockClear();
    mocks.syncPageOutbox.mockClear();

    window.dispatchEvent(new Event('online'));
    await flushPromises();

    expect(mocks.syncOutbox).toHaveBeenCalledTimes(1);
    expect(mocks.syncPageOutbox).toHaveBeenCalledTimes(1);
  });

  it('uploads the images added offline on open and when the connection comes back', async () => {
    mocks.fetchDatabases.mockResolvedValue(undefined);
    mountSidebar();
    await flushPromises();
    expect(mocks.syncUploads).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event('online'));
    await flushPromises();

    expect(mocks.syncUploads).toHaveBeenCalledTimes(2);
  });
});
