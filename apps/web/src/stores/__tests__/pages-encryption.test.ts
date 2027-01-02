/**
 * Pages Store — E2EE integration tests
 *
 * Verifies that htmlContent is transparently encrypted before save
 * and decrypted after load when the workspace is encrypted.
 *
 * Developed by Akaal Creatives
 * https://www.akaalcreatives.com
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { usePagesStore } from '../pages';
import { useAuthStore } from '../auth';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import { pagesService } from '@/services/pages.service';
import type { Page } from '@librediary/shared';

// Mock the pages service
vi.mock('@/services/pages.service', () => ({
  pagesService: {
    createPage: vi.fn(),
    getPageTree: vi.fn(),
    getPage: vi.fn(),
    updatePage: vi.fn(),
    trashPage: vi.fn(),
    movePage: vi.fn(),
    getAncestors: vi.fn(),
    duplicatePage: vi.fn(),
    getTrashedPages: vi.fn(),
    restorePage: vi.fn(),
    permanentlyDeletePage: vi.fn(),
    getFavorites: vi.fn(),
    addFavorite: vi.fn(),
    removeFavorite: vi.fn(),
    reorderFavorites: vi.fn(),
  },
}));

// Mock useEncryption composable
const mockEncryption = vi.hoisted(() => ({
  isUnlocked: { value: false },
  isSetUp: { value: false },
  masterKey: { value: null },
  privateKey: { value: null },
  checkStatus: vi.fn(),
  setupEncryption: vi.fn(),
  unlock: vi.fn(),
  lock: vi.fn(),
  encryptContent: vi.fn(),
  decryptContent: vi.fn(),
  getWorkspaceKey: vi.fn(),
  readWorkspaceKeyOf: vi.fn(),
  recoverWithRecoveryKey: vi.fn(),
}));

vi.mock('@/composables/useEncryption', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useEncryption: () => mockEncryption,
}));

// Mock localStorage
const localStorageMock = {
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  clear: vi.fn(),
};
Object.defineProperty(window, 'localStorage', { value: localStorageMock });

/** Has the form of stored ciphertext: a version byte, an IV, and text with its tag. */
const SEALED = btoa(String.fromCharCode(1) + 'c'.repeat(40));

describe('Pages Store — E2EE integration', () => {
  const rawKey = new Uint8Array(32).fill(42);
  const mockWorkspaceKey = { key: rawKey, keyEpoch: 1 };

  const makePage = (overrides: Partial<Page> = {}): Page => ({
    id: 'page-1',
    title: 'Test Page',
    icon: '📄',
    coverUrl: null,
    htmlContent: '<p>Hello World</p>',
    isPublic: false,
    publicSlug: null,
    parentId: null,
    position: 0,
    organizationId: 'org-1',
    createdById: 'user-1',
    updatedById: 'user-1',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    trashedAt: null,
    ...overrides,
  });

  function setupAuthStore(isEncrypted = false) {
    const authStore = useAuthStore();
    authStore.setUser({
      id: 'user-1',
      email: 'user@test.com',
      name: 'Test User',
      emailVerified: true,
      isSuperAdmin: false,
      locale: 'en',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      avatarUrl: null,
      onboardingCompletedAt: null,
    });
    authStore.setOrganizations(
      [
        {
          id: 'org-1',
          name: 'Test Org',
          slug: 'test-org',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          logoUrl: null,
          accentColor: null,
          allowedDomains: [],
          aiEnabled: false,
          isEncrypted,
          encryptionDisabledAt: null,
        },
      ],
      [{ organizationId: 'org-1', role: 'OWNER' }]
    );
    return authStore;
  }

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    localStorageMock.getItem.mockReturnValue('org-1');

    // Reset encryption mock state
    mockEncryption.isUnlocked.value = false;
    mockEncryption.isSetUp.value = false;
    mockEncryption.getWorkspaceKey.mockResolvedValue(null);
    mockEncryption.encryptContent.mockResolvedValue({ sealed: 'ENCRYPTED_BASE64', keyEpoch: 1 });
    mockEncryption.readWorkspaceKeyOf.mockImplementation(async (orgId: string) => {
      const key = await mockEncryption.getWorkspaceKey(orgId);
      return key ? { kind: 'key', ...key } : { kind: 'noShare' };
    });
    mockEncryption.decryptContent.mockResolvedValue('<p>Hello World</p>');
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  // =============================================
  // fetchPage — decryption on load
  // =============================================

  describe('fetchPage — decryption', () => {
    it('should decrypt htmlContent when org is encrypted and encryption is unlocked', async () => {
      setupAuthStore(true);
      mockEncryption.isUnlocked.value = true;
      mockEncryption.getWorkspaceKey.mockResolvedValue(mockWorkspaceKey);
      mockEncryption.decryptContent.mockResolvedValue('<p>Decrypted Content</p>');

      const encryptedPage = makePage({ htmlContent: SEALED });
      vi.mocked(pagesService.getPage).mockResolvedValue({ page: encryptedPage });

      const store = usePagesStore();
      const page = await store.fetchPage('page-1');

      expect(mockEncryption.getWorkspaceKey).toHaveBeenCalledWith('org-1');
      expect(mockEncryption.decryptContent).toHaveBeenCalledWith(SEALED, rawKey);
      expect(page.htmlContent).toBe('<p>Decrypted Content</p>');
    });

    it('should NOT decrypt htmlContent when org is not encrypted', async () => {
      setupAuthStore(false);

      const page = makePage({ htmlContent: '<p>Plain text</p>' });
      vi.mocked(pagesService.getPage).mockResolvedValue({ page });

      const store = usePagesStore();
      const result = await store.fetchPage('page-1');

      expect(mockEncryption.decryptContent).not.toHaveBeenCalled();
      expect(result.htmlContent).toBe('<p>Plain text</p>');
    });

    it('opens a page that was written before the workspace was encrypted', async () => {
      setupAuthStore(true);
      mockEncryption.isUnlocked.value = true;
      mockEncryption.getWorkspaceKey.mockResolvedValue(mockWorkspaceKey);
      // What the real one does with text that is not base64
      mockEncryption.decryptContent.mockImplementation(async (text: string) => atob(text));
      vi.mocked(pagesService.getPage).mockResolvedValue({
        page: makePage({ htmlContent: '<p>Written before</p>' }),
      });

      const store = usePagesStore();
      const page = await store.fetchPage('page-1');

      expect(page.htmlContent).toBe('<p>Written before</p>');
      expect(store.isCiphertext('page-1')).toBe(false);
    });

    it('still fails on sealed text that the key does not open', async () => {
      setupAuthStore(true);
      mockEncryption.isUnlocked.value = true;
      mockEncryption.getWorkspaceKey.mockResolvedValue(mockWorkspaceKey);
      mockEncryption.decryptContent.mockRejectedValue(new Error('wrong key'));
      vi.mocked(pagesService.getPage).mockResolvedValue({
        page: makePage({ htmlContent: SEALED }),
      });

      await expect(usePagesStore().fetchPage('page-1')).rejects.toThrow('wrong key');
    });

    it('should NOT decrypt when encryption is not unlocked', async () => {
      setupAuthStore(true);
      mockEncryption.isUnlocked.value = false;

      const page = makePage({ htmlContent: 'ENCRYPTED_BLOB' });
      vi.mocked(pagesService.getPage).mockResolvedValue({ page });

      const store = usePagesStore();
      const result = await store.fetchPage('page-1');

      expect(mockEncryption.decryptContent).not.toHaveBeenCalled();
      expect(result.htmlContent).toBe('ENCRYPTED_BLOB');
    });

    it('should handle null htmlContent without attempting decryption', async () => {
      setupAuthStore(true);
      mockEncryption.isUnlocked.value = true;
      mockEncryption.getWorkspaceKey.mockResolvedValue(mockWorkspaceKey);

      const page = makePage({ htmlContent: null });
      vi.mocked(pagesService.getPage).mockResolvedValue({ page });

      const store = usePagesStore();
      const result = await store.fetchPage('page-1');

      expect(mockEncryption.decryptContent).not.toHaveBeenCalled();
      expect(result.htmlContent).toBeNull();
    });

    it('should handle empty string htmlContent without attempting decryption', async () => {
      setupAuthStore(true);
      mockEncryption.isUnlocked.value = true;
      mockEncryption.getWorkspaceKey.mockResolvedValue(mockWorkspaceKey);

      const page = makePage({ htmlContent: '' });
      vi.mocked(pagesService.getPage).mockResolvedValue({ page });

      const store = usePagesStore();
      const result = await store.fetchPage('page-1');

      expect(mockEncryption.decryptContent).not.toHaveBeenCalled();
      expect(result.htmlContent).toBe('');
    });

    it('should return page as-is if workspace key is unavailable', async () => {
      setupAuthStore(true);
      mockEncryption.isUnlocked.value = true;
      mockEncryption.getWorkspaceKey.mockResolvedValue(null);

      const page = makePage({ htmlContent: 'ENCRYPTED_BLOB' });
      vi.mocked(pagesService.getPage).mockResolvedValue({ page });

      const store = usePagesStore();
      const result = await store.fetchPage('page-1');

      expect(mockEncryption.decryptContent).not.toHaveBeenCalled();
      expect(result.htmlContent).toBe('ENCRYPTED_BLOB');
    });
  });

  // =============================================
  // updatePageData — encryption on save
  // =============================================

  describe('updatePageData — encryption', () => {
    it('should encrypt htmlContent before sending when org is encrypted', async () => {
      setupAuthStore(true);
      mockEncryption.isUnlocked.value = true;
      mockEncryption.getWorkspaceKey.mockResolvedValue(mockWorkspaceKey);
      mockEncryption.encryptContent.mockResolvedValue({ sealed: 'ENCRYPTED_OUTPUT', keyEpoch: 1 });

      const savedPage = makePage({ htmlContent: SEALED });
      vi.mocked(pagesService.updatePage).mockResolvedValue({ page: savedPage });

      const store = usePagesStore();

      // Pre-populate page in store so fetchedPageIds check passes
      store.pages.set('page-1', makePage());

      await store.updatePageData('page-1', { htmlContent: '<p>New content</p>' });

      expect(mockEncryption.encryptContent).toHaveBeenCalledWith(
        '<p>New content</p>',
        mockWorkspaceKey
      );
      // The service should receive encrypted content
      expect(pagesService.updatePage).toHaveBeenCalledWith('org-1', 'page-1', {
        htmlContent: 'ENCRYPTED_OUTPUT',
        keyEpoch: 1,
      });
    });

    it('should NOT encrypt htmlContent when org is not encrypted', async () => {
      setupAuthStore(false);

      const savedPage = makePage({ htmlContent: '<p>Plain text</p>' });
      vi.mocked(pagesService.updatePage).mockResolvedValue({ page: savedPage });

      const store = usePagesStore();
      store.pages.set('page-1', makePage());

      await store.updatePageData('page-1', { htmlContent: '<p>Plain text</p>' });

      expect(mockEncryption.encryptContent).not.toHaveBeenCalled();
      expect(pagesService.updatePage).toHaveBeenCalledWith('org-1', 'page-1', {
        htmlContent: '<p>Plain text</p>',
      });
    });

    it('should refuse to send content when encryption is not unlocked', async () => {
      setupAuthStore(true);
      mockEncryption.isUnlocked.value = false;

      const store = usePagesStore();
      store.pages.set('page-1', makePage());

      await expect(
        store.updatePageData('page-1', { htmlContent: '<p>Content</p>' })
      ).rejects.toThrow(WorkspaceLockedError);
      expect(pagesService.updatePage).not.toHaveBeenCalled();
    });

    it('should refuse to send content when the workspace key is unavailable', async () => {
      setupAuthStore(true);
      mockEncryption.isUnlocked.value = true;
      mockEncryption.getWorkspaceKey.mockResolvedValue(null);

      const store = usePagesStore();
      store.pages.set('page-1', makePage());

      await expect(
        store.updatePageData('page-1', { htmlContent: '<p>Content</p>' })
      ).rejects.toThrow(WorkspaceLockedError);
      expect(pagesService.updatePage).not.toHaveBeenCalled();
    });

    it('should still send title updates while locked', async () => {
      setupAuthStore(true);
      vi.mocked(pagesService.updatePage).mockResolvedValue({
        page: makePage({ title: 'New Title', htmlContent: null }),
      });

      const store = usePagesStore();
      store.pages.set('page-1', makePage());

      await store.updatePageData('page-1', { title: 'New Title' });

      expect(pagesService.updatePage).toHaveBeenCalledWith(
        'org-1',
        'page-1',
        {
          title: 'New Title',
        },
        expect.anything()
      );
    });

    it('should pass through non-content updates without encryption', async () => {
      setupAuthStore(true);
      mockEncryption.isUnlocked.value = true;
      mockEncryption.getWorkspaceKey.mockResolvedValue(mockWorkspaceKey);

      const savedPage = makePage({ title: 'New Title' });
      vi.mocked(pagesService.updatePage).mockResolvedValue({ page: savedPage });

      const store = usePagesStore();
      store.pages.set('page-1', makePage());

      await store.updatePageData('page-1', { title: 'New Title' });

      // No htmlContent in the update — encryption should not be called
      expect(mockEncryption.encryptContent).not.toHaveBeenCalled();
      expect(pagesService.updatePage).toHaveBeenCalledWith(
        'org-1',
        'page-1',
        {
          title: 'New Title',
        },
        expect.anything()
      );
    });

    it('should decrypt the returned page after encrypted save', async () => {
      setupAuthStore(true);
      mockEncryption.isUnlocked.value = true;
      mockEncryption.getWorkspaceKey.mockResolvedValue(mockWorkspaceKey);
      mockEncryption.encryptContent.mockResolvedValue({ sealed: 'ENCRYPTED_OUTPUT', keyEpoch: 1 });
      mockEncryption.decryptContent.mockResolvedValue('<p>Decrypted result</p>');

      const serverPage = makePage({ htmlContent: SEALED });
      vi.mocked(pagesService.updatePage).mockResolvedValue({ page: serverPage });

      const store = usePagesStore();
      store.pages.set('page-1', makePage());

      const result = await store.updatePageData('page-1', { htmlContent: '<p>Content</p>' });

      // The returned page should have decrypted content
      expect(result.htmlContent).toBe('<p>Decrypted result</p>');
    });
  });

  describe('an unresolved session counts as locked', () => {
    async function expectRefused() {
      const store = usePagesStore();
      await expect(
        store.updatePageData('page-1', { htmlContent: '<p>secret</p>' })
      ).rejects.toThrow(WorkspaceLockedError);
      expect(pagesService.updatePage).not.toHaveBeenCalled();
    }

    it('refuses content after the session expired', async () => {
      const auth = setupAuthStore(true);
      mockEncryption.isUnlocked.value = true;
      mockEncryption.getWorkspaceKey.mockResolvedValue(mockWorkspaceKey);
      auth.expireSession();

      expect(auth.currentOrganizationId).toBe('org-1');
      await expectRefused();
    });

    it('refuses content when the current organisation is not resolved', async () => {
      const auth = setupAuthStore(false);
      auth.setOrganizations([]);
      await expectRefused();
    });

    it('refuses content without a signed-in user', async () => {
      setupAuthStore(false).setUser(null);
      await expectRefused();
    });
  });

  describe('pages fetched while locked', () => {
    function unlock() {
      mockEncryption.isUnlocked.value = true;
      mockEncryption.getWorkspaceKey.mockResolvedValue(mockWorkspaceKey);
      mockEncryption.decryptContent.mockResolvedValue('<p>clear</p>');
    }

    beforeEach(() => {
      vi.mocked(pagesService.getPage).mockResolvedValue({
        page: makePage({ htmlContent: SEALED }),
      });
    });

    it('are fetched and decrypted again once the key is there', async () => {
      setupAuthStore(true);
      const store = usePagesStore();
      await store.fetchPage('page-1');
      expect(store.isCiphertext('page-1')).toBe(true);

      unlock();
      const page = await store.fetchPage('page-1');

      expect(page.htmlContent).toBe('<p>clear</p>');
      expect(store.isCiphertext('page-1')).toBe(false);
    });

    it('include a cached page that a locked background refresh overwrote', async () => {
      setupAuthStore(true);
      unlock();
      const store = usePagesStore();
      await store.fetchPage('page-1');

      mockEncryption.isUnlocked.value = false;
      await store.fetchPage('page-1');
      await flushPromises();
      expect(store.isCiphertext('page-1')).toBe(true);

      unlock();
      expect((await store.fetchPage('page-1')).htmlContent).toBe('<p>clear</p>');
    });
  });

  describe('the revision of a body save', () => {
    beforeEach(() => {
      vi.mocked(pagesService.updatePage).mockResolvedValue({ page: makePage() });
      mockEncryption.encryptContent.mockResolvedValue({ sealed: 'SEALED', keyEpoch: 1 });
      mockEncryption.decryptContent.mockResolvedValue('<p>x</p>');
    });

    it.each([
      [false, '<p>x</p>'],
      [true, 'SEALED'],
    ])('reaches the server (encrypted: %s)', async (isEncrypted, body) => {
      setupAuthStore(isEncrypted);
      mockEncryption.isUnlocked.value = isEncrypted;
      mockEncryption.getWorkspaceKey.mockResolvedValue(mockWorkspaceKey);

      await usePagesStore().updatePageData('page-1', {
        htmlContent: '<p>x</p>',
        expectedRevision: 3,
      });

      expect(pagesService.updatePage).toHaveBeenCalledWith('org-1', 'page-1', {
        htmlContent: body,
        expectedRevision: 3,
        ...(isEncrypted && { keyEpoch: 1 }),
      });
    });
  });

  describe('copies and converted text in an encrypted workspace', () => {
    beforeEach(() => {
      setupAuthStore(true);
      mockEncryption.isUnlocked.value = true;
      mockEncryption.getWorkspaceKey.mockResolvedValue(mockWorkspaceKey);
      mockEncryption.encryptContent.mockResolvedValue({ sealed: 'SEALED', keyEpoch: 1 });
      mockEncryption.decryptContent.mockResolvedValue('<p>readable</p>');
    });

    it('encrypts the text made from a state, and keeps the mark', async () => {
      vi.mocked(pagesService.updatePage).mockResolvedValue({ page: makePage() });

      await usePagesStore().updatePageData('page-1', {
        htmlContent: '<p>x</p>',
        expectedRevision: 0,
        fromYjs: true,
      });

      expect(pagesService.updatePage).toHaveBeenCalledWith('org-1', 'page-1', {
        htmlContent: 'SEALED',
        expectedRevision: 0,
        fromYjs: true,
        keyEpoch: 1,
      });
    });

    it('decrypts the text of a duplicate', async () => {
      vi.mocked(pagesService.duplicatePage).mockResolvedValue({
        page: makePage({ id: 'page-2', htmlContent: SEALED }),
      });
      const store = usePagesStore();

      const copy = await store.duplicatePage('page-1');

      expect(copy.htmlContent).toBe('<p>readable</p>');
      expect(store.pages.get('page-2')?.htmlContent).toBe('<p>readable</p>');
    });
  });
});
