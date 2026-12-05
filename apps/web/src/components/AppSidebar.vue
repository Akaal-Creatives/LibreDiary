<script setup lang="ts">
import { ref, watch, onMounted, onUnmounted } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useI18n } from 'vue-i18n';
import {
  useAuthStore,
  usePagesStore,
  useDatabasesStore,
  useOfflineStore,
  useUploadsStore,
} from '@/stores';
import { OfflineCacheFullError } from '@/services/offline-cache';
import { KeepOfflineError } from '@/stores/offline';
import { useTheme, useToast } from '@/composables';
import { useKeyboardShortcuts } from '@/composables/useKeyboardShortcuts';
import { useSidebar } from '@/composables/useSidebar';
import type { PageWithChildren, Page } from '@librediary/shared';
import { ApiError } from '@/services/api';
import OrganizationSwitcher from './OrganizationSwitcher.vue';
import PageTreeItem from './PageTreeItem.vue';
import PageContextMenu from './PageContextMenu.vue';
import SaveAsTemplateModal from './SaveAsTemplateModal.vue';
import FavoritesSection from './FavoritesSection.vue';
import NotificationBell from './NotificationBell.vue';
import LanguageSwitcher from './LanguageSwitcher.vue';
import SearchModal from './SearchModal.vue';
import SidebarSkeleton from './skeletons/SidebarSkeleton.vue';
import DatabaseTemplatePicker from './database/DatabaseTemplatePicker.vue';

const emit = defineEmits<{
  (e: 'close'): void;
}>();

const router = useRouter();
const route = useRoute();
const authStore = useAuthStore();
const pagesStore = usePagesStore();
const databasesStore = useDatabasesStore();
const uploadsStore = useUploadsStore();
const offlineStore = useOfflineStore();
const { theme, toggleTheme } = useTheme();
const toast = useToast();
const { t } = useI18n();

const { register: registerShortcut } = useKeyboardShortcuts();
const sidebar = useSidebar();
// Auto-close sidebar on navigation when in overlay mode
watch(
  () => route.fullPath,
  () => {
    if (sidebar.isOverlay.value && sidebar.isOpen.value) {
      sidebar.close();
      emit('close');
    }
  }
);

const showSearchModal = ref(false);
const saveTemplateModal = ref<{ open: boolean; pageId: string; pageTitle: string }>({
  open: false,
  pageId: '',
  pageTitle: '',
});
const showDatabaseTemplatePicker = ref(false);

function openSearch() {
  showSearchModal.value = true;
}

function closeSearch() {
  showSearchModal.value = false;
}

function handleSearchNavigate(pageId: string) {
  showSearchModal.value = false;
  router.push({ name: 'page', params: { pageId } });
}

// Register keyboard shortcuts via composable
registerShortcut({
  id: 'search',
  keys: 'mod+k',
  label: 'shortcuts.search',
  description: 'shortcuts.searchDescription',
  handler: () => {
    showSearchModal.value = !showSearchModal.value;
  },
  global: true,
  category: 'navigation',
});

registerShortcut({
  id: 'new-page',
  keys: 'mod+n',
  label: 'shortcuts.newPage',
  description: 'shortcuts.newPageDescription',
  handler: () => {
    createNewPage();
  },
  global: false,
  category: 'navigation',
});
const contextMenu = ref<{
  show: boolean;
  x: number;
  y: number;
  page: Page | PageWithChildren | null;
}>({
  show: false,
  x: 0,
  y: 0,
  page: null,
});

// Fetch pages when organization changes
watch(
  () => authStore.currentOrganizationId,
  async (orgId) => {
    if (orgId) {
      const results = await Promise.allSettled([
        pagesStore.fetchPageTree(),
        pagesStore.fetchFavorites(),
        databasesStore.fetchDatabases(),
      ]);
      // Offline, the cached tree shows and the offline banner says why the
      // rest is missing: no toast for a network error.
      const failure = results.find(
        (r): r is PromiseRejectedResult =>
          r.status === 'rejected' &&
          !(r.reason instanceof ApiError && r.reason.code === 'NETWORK_ERROR')
      );
      if (failure) {
        console.error('Failed to fetch pages:', failure.reason);
        toast.error(t('pages.failedToLoadPages'));
      }
      await refreshOfflinePages();
    }
  },
  { immediate: true }
);

async function refreshOfflinePages() {
  try {
    await offlineStore.refresh();
  } catch (e) {
    console.warn('Failed to read the offline pages:', e);
  }
  offlineStore.autoSync();
  syncDatabaseChanges();
}

/** Send the changes and images made offline (the stores report the outcome). */
function syncDatabaseChanges() {
  pagesStore.syncPageOutbox().catch((error: unknown) => {
    console.error('Failed to send the offline page changes:', error);
  });
  databasesStore.syncOutbox().catch((error: unknown) => {
    console.error('Failed to send the offline database changes:', error);
  });
  uploadsStore
    .refresh()
    .then(() => uploadsStore.requestSync())
    .catch((error: unknown) => {
      console.error('Failed to upload the offline images:', error);
    });
}

// Back online: update the kept pages (when auto-sync is on) and send the
// changes made offline.
function handleOnline() {
  offlineStore.autoSync();
  syncDatabaseChanges();
}
onMounted(() => window.addEventListener('online', handleOnline));
onUnmounted(() => window.removeEventListener('online', handleOnline));

function navigateToDashboard() {
  router.push({ name: 'dashboard' });
}

async function handleLogout() {
  await authStore.logout();
  router.push({ name: 'login' });
}

function navigateToTrash() {
  router.push({ name: 'trash' });
}

async function createNewPage(parentId?: string) {
  try {
    const page = await pagesStore.createPage({
      title: t('pages.untitled'),
      parentId: parentId ?? null,
    });
    router.push({ name: 'page', params: { pageId: page.id } });
  } catch (e) {
    console.error('Failed to create page:', e);
    toast.error(t('pages.failedToCreate'));
  }
}

async function createNewCanvas() {
  try {
    const page = await pagesStore.createCanvas();
    router.push({ name: 'canvas', params: { canvasId: page.id } });
  } catch (e) {
    console.error('Failed to create canvas:', e);
    toast.error(t('pages.failedToCreate'));
  }
}

function showContextMenu(event: MouseEvent, page: PageWithChildren) {
  event.preventDefault();
  contextMenu.value = {
    show: true,
    x: event.clientX,
    y: event.clientY,
    page,
  };
}

function closeContextMenu() {
  contextMenu.value.show = false;
}

async function handleAddSubpage(page: Page | PageWithChildren) {
  await createNewPage(page.id);
}

async function handleDuplicate(page: Page | PageWithChildren) {
  try {
    const newPage = await pagesStore.duplicatePage(page.id);
    toast.success(t('pages.pageDuplicated'));
    router.push({ name: 'page', params: { pageId: newPage.id } });
  } catch (e) {
    console.error('Failed to duplicate page:', e);
    toast.error(t('pages.failedToDuplicate'));
  }
}

function handleRename(page: Page | PageWithChildren) {
  // Navigate to page and focus on title
  router.push({ name: 'page', params: { pageId: page.id } });
}

async function handleToggleFavorite(page: Page | PageWithChildren) {
  try {
    const wasFavorite = pagesStore.isFavorite(page.id);
    await pagesStore.toggleFavorite(page.id);
    toast.success(wasFavorite ? t('pages.removeFromFavourites') : t('pages.addToFavourites'));
  } catch (e) {
    console.error('Failed to toggle favorite:', e);
    toast.error(t('pages.failedToUpdateFavourites'));
  }
}

function keepOfflineErrorMessage(e: unknown): string {
  if (e instanceof OfflineCacheFullError) return t('offline.keepFull');
  if (e instanceof KeepOfflineError) {
    return e.reason === 'locked' ? t('offline.keepLocked') : t('offline.keepNeedsNetwork');
  }
  return t('offline.keepFailed');
}

async function handleToggleKeepOffline(page: Page | PageWithChildren) {
  try {
    const kept = await offlineStore.toggleKeep(page.id);
    toast.success(kept ? t('offline.kept') : t('offline.notKept'));
  } catch (e) {
    console.error('Failed to change keep offline:', e);
    toast.error(keepOfflineErrorMessage(e));
  }
}

function openDatabaseTemplatePicker() {
  showDatabaseTemplatePicker.value = true;
}

async function handleDatabaseTemplateSelect(templateId: string) {
  showDatabaseTemplatePicker.value = false;
  try {
    const db = await databasesStore.createDatabaseFromTemplate(templateId);
    router.push({ name: 'database', params: { databaseId: db.id } });
  } catch (e) {
    console.error('Failed to create database:', e);
    toast.error(t('pages.failedToCreate'));
  }
}

function navigateToDatabase(databaseId: string) {
  router.push({ name: 'database', params: { databaseId } });
}

function handleSaveAsTemplate(page: Page | PageWithChildren) {
  saveTemplateModal.value = {
    open: true,
    pageId: page.id,
    pageTitle: page.title,
  };
}

function closeSaveTemplateModal() {
  saveTemplateModal.value.open = false;
}

async function handleMoveToTrash(page: Page | PageWithChildren) {
  try {
    await pagesStore.trashPage(page.id);
    toast.success(t('pages.movedToTrash'));
    // Navigate to dashboard if the trashed page was the current page
    if (pagesStore.currentPageId === page.id) {
      router.push({ name: 'dashboard' });
    }
  } catch (e) {
    console.error('Failed to trash page:', e);
    toast.error(t('pages.failedToTrash'));
  }
}
</script>

<template>
  <aside class="sidebar">
    <!-- Workspace Header -->
    <div class="sidebar-header">
      <OrganizationSwitcher />
    </div>

    <!-- Search -->
    <div class="sidebar-search">
      <button class="search-wrapper" :aria-label="$t('common.search')" @click="openSearch">
        <svg class="search-icon" width="16" height="16" viewBox="0 0 16 16" fill="none">
          <path
            d="M7 12C9.76142 12 12 9.76142 12 7C12 4.23858 9.76142 2 7 2C4.23858 2 2 4.23858 2 7C2 9.76142 4.23858 12 7 12Z"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <path
            d="M14 14L10.5 10.5"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <span class="search-placeholder">{{ $t('sidebar.searchPlaceholder') }}</span>
        <kbd class="search-shortcut"><span class="shortcut-mod">⌘</span>K</kbd>
      </button>
    </div>

    <!-- Navigation -->
    <nav class="sidebar-nav">
      <!-- Quick Actions -->
      <div class="nav-section">
        <button class="nav-item" @click="navigateToDashboard">
          <span class="nav-icon">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <path
                d="M2.25 9.75L9 3L15.75 9.75"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
              <path
                d="M4.5 8.25V14.25C4.5 14.6642 4.83579 15 5.25 15H7.5V11.25H10.5V15H12.75C13.1642 15 13.5 14.6642 13.5 14.25V8.25"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </span>
          <span>{{ $t('nav.home') }}</span>
        </button>
        <button class="nav-item create-btn" @click="createNewPage()">
          <span class="nav-icon">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <path
                d="M9 3.75V14.25"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
              <path
                d="M3.75 9H14.25"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </span>
          <span>{{ $t('nav.newPage') }}</span>
        </button>
      </div>

      <!-- Favorites Section -->
      <FavoritesSection />

      <!-- Pages Section -->
      <div class="nav-section">
        <div class="nav-section-header">
          <span class="nav-section-title">{{ $t('nav.pages') }}</span>
          <div class="section-actions">
            <!-- New Canvas -->
            <button
              class="section-action"
              title="New Canvas"
              aria-label="Add new canvas"
              @click="createNewCanvas()"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                <rect
                  x="1"
                  y="1"
                  width="12"
                  height="12"
                  rx="2"
                  stroke="currentColor"
                  stroke-width="1.5"
                />
                <path
                  d="M3.5 9.5L5.5 6.5L7 8.5L8.5 6L10 8.5"
                  stroke="currentColor"
                  stroke-width="1.25"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
                <circle cx="4.5" cy="4.5" r="0.75" fill="currentColor" />
              </svg>
            </button>
            <!-- New Page -->
            <button
              class="section-action"
              :title="$t('sidebar.addPage')"
              :aria-label="$t('sidebar.addNewPage')"
              @click="createNewPage()"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                <path
                  d="M7 2.5V11.5"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                />
                <path
                  d="M2.5 7H11.5"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                />
              </svg>
            </button>
          </div>
        </div>

        <!-- Loading State -->
        <SidebarSkeleton v-if="pagesStore.loading" />

        <!-- Empty State -->
        <div v-else-if="pagesStore.rootPages.length === 0" class="empty-state">
          <span class="empty-icon">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
              <path
                d="M4 4H14L20 10V20C20 20.5523 19.5523 21 19 21H5C4.44772 21 4 20.5523 4 20V5C4 4.44772 4.44772 4 5 4Z"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
              <path
                d="M14 4V10H20"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
              <path
                d="M9 14H15M9 17H13"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
              />
            </svg>
          </span>
          <span class="empty-text">{{ $t('sidebar.noPagesYet') }}</span>
        </div>

        <!-- Page Tree -->
        <div v-else class="page-tree">
          <PageTreeItem
            v-for="page in pagesStore.pageTree"
            :key="page.id"
            :page="page"
            @contextmenu="showContextMenu"
          />
        </div>
      </div>

      <!-- Databases Section -->
      <div class="nav-section">
        <div class="nav-section-header">
          <span class="nav-section-title">{{ $t('nav.databases') }}</span>
          <button
            class="section-action"
            :title="$t('sidebar.addDatabase')"
            :aria-label="$t('sidebar.addNewDatabase')"
            @click="openDatabaseTemplatePicker"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
              <path
                d="M7 2.5V11.5"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
              />
              <path
                d="M2.5 7H11.5"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
              />
            </svg>
          </button>
        </div>

        <div v-if="databasesStore.databaseList.length === 0" class="empty-state">
          <span class="empty-text">{{ $t('sidebar.noDatabasesYet') }}</span>
        </div>

        <div v-else class="database-list">
          <button
            v-for="db in databasesStore.databaseList"
            :key="db.id"
            class="nav-item database-item"
            @click="navigateToDatabase(db.id)"
          >
            <span class="nav-icon">
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
                <rect
                  x="2.25"
                  y="2.25"
                  width="13.5"
                  height="13.5"
                  rx="2"
                  stroke="currentColor"
                  stroke-width="1.5"
                />
                <line
                  x1="2.25"
                  y1="6.75"
                  x2="15.75"
                  y2="6.75"
                  stroke="currentColor"
                  stroke-width="1.5"
                />
                <line
                  x1="7.5"
                  y1="6.75"
                  x2="7.5"
                  y2="15.75"
                  stroke="currentColor"
                  stroke-width="1.5"
                />
              </svg>
            </span>
            <span class="database-name">{{ db.name }}</span>
          </button>
        </div>
      </div>

      <!-- Trash Link -->
      <div class="nav-section">
        <button class="nav-item trash-link" @click="navigateToTrash">
          <span class="nav-icon">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <path
                d="M3 5.25H15"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
              />
              <path
                d="M6 5.25V4.5C6 3.67157 6.67157 3 7.5 3H10.5C11.3284 3 12 3.67157 12 4.5V5.25"
                stroke="currentColor"
                stroke-width="1.5"
              />
              <path
                d="M4.5 5.25L5.25 14.25C5.28 14.6642 5.58579 15 6 15H12C12.4142 15 12.72 14.6642 12.75 14.25L13.5 5.25"
                stroke="currentColor"
                stroke-width="1.5"
              />
            </svg>
          </span>
          <span>{{ $t('nav.trash') }}</span>
        </button>
      </div>
    </nav>

    <!-- Footer -->
    <div class="sidebar-footer">
      <router-link
        :to="{ name: 'account-settings' }"
        class="user-section"
        :title="$t('account.title')"
      >
        <div class="user-avatar">
          {{ authStore.user?.name?.charAt(0).toUpperCase() ?? '?' }}
        </div>
        <div class="user-info">
          <span class="user-name">{{ authStore.user?.name ?? 'User' }}</span>
          <span class="user-email">{{ authStore.user?.email ?? '' }}</span>
        </div>
      </router-link>
      <div class="footer-actions">
        <NotificationBell />
        <LanguageSwitcher />
        <button
          class="logout-btn"
          :title="$t('auth.signOut')"
          :aria-label="$t('auth.signOut')"
          @click="handleLogout"
        >
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
            <path
              d="M6.75 15.75H3.75C3.35218 15.75 2.97064 15.592 2.68934 15.3107C2.40804 15.0294 2.25 14.6478 2.25 14.25V3.75C2.25 3.35218 2.40804 2.97064 2.68934 2.68934C2.97064 2.40804 3.35218 2.25 3.75 2.25H6.75"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <path
              d="M12 12.75L15.75 9L12 5.25"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <path
              d="M15.75 9H6.75"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
        <button
          class="theme-toggle"
          :title="`Theme: ${theme}`"
          :aria-label="$t('a11y.toggleTheme')"
          @click="toggleTheme"
        >
          <span v-if="theme === 'light'">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <circle cx="9" cy="9" r="3.75" stroke="currentColor" stroke-width="1.5" />
              <path
                d="M9 2.25V3.75M9 14.25V15.75M2.25 9H3.75M14.25 9H15.75M4.22 4.22L5.28 5.28M12.72 12.72L13.78 13.78M4.22 13.78L5.28 12.72M12.72 5.28L13.78 4.22"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
              />
            </svg>
          </span>
          <span v-else-if="theme === 'dark'">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <path
                d="M15.75 10.5C14.9177 11.3323 13.8066 11.8033 12.6376 11.8219C11.4686 11.8405 10.3434 11.4054 9.48398 10.5977C8.62457 9.79007 8.1 8.67504 8.02109 7.50718C7.94219 6.33932 8.31431 5.19788 9.06 4.305C8.08574 4.58581 7.20454 5.12154 6.50739 6.85749C5.81024 7.59343 5.3252 8.50045 5.10251 9.48675C4.87982 10.473 4.92807 11.5017 5.24204 12.4636C5.55601 13.4255 6.12385 14.2846 6.88457 14.9526C7.64529 15.6205 8.57062 16.0721 9.56612 16.258C10.5616 16.4439 11.5894 16.357 12.5395 16.0065C13.4895 15.656 14.3263 15.0552 14.9651 14.2682C15.6038 13.4813 16.0205 12.5372 16.1715 11.534"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </span>
          <span v-else>
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <rect
                x="2.25"
                y="3.75"
                width="13.5"
                height="9.75"
                rx="1.5"
                stroke="currentColor"
                stroke-width="1.5"
              />
              <path
                d="M6 15.75H12"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
              />
              <path d="M9 13.5V15.75" stroke="currentColor" stroke-width="1.5" />
            </svg>
          </span>
        </button>
      </div>
    </div>

    <!-- Search Modal -->
    <SearchModal :visible="showSearchModal" @close="closeSearch" @navigate="handleSearchNavigate" />

    <!-- Context Menu -->
    <Teleport to="body">
      <PageContextMenu
        v-if="contextMenu.show && contextMenu.page"
        :page="contextMenu.page"
        :x="contextMenu.x"
        :y="contextMenu.y"
        :kept-offline="offlineStore.keptPageIds.has(contextMenu.page.id)"
        @close="closeContextMenu"
        @add-subpage="handleAddSubpage"
        @duplicate="handleDuplicate"
        @rename="handleRename"
        @toggle-favorite="handleToggleFavorite"
        @toggle-keep-offline="handleToggleKeepOffline"
        @save-as-template="handleSaveAsTemplate"
        @move-to-trash="handleMoveToTrash"
      />
    </Teleport>

    <!-- Save as Template Modal -->
    <SaveAsTemplateModal
      :open="saveTemplateModal.open"
      :page-id="saveTemplateModal.pageId"
      :page-title="saveTemplateModal.pageTitle"
      @close="closeSaveTemplateModal"
      @saved="closeSaveTemplateModal"
    />

    <!-- Database Template Picker -->
    <DatabaseTemplatePicker
      :open="showDatabaseTemplatePicker"
      @select="handleDatabaseTemplateSelect"
      @close="showDatabaseTemplatePicker = false"
    />
  </aside>
</template>

<style scoped>
.sidebar {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

/* Header */
.sidebar-header {
  padding: var(--space-4);
}

/* Search */
.sidebar-search {
  padding: 0 var(--space-3) var(--space-3);
}

.search-wrapper {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
  cursor: pointer;
  background: var(--color-surface-sunken);
  border: 1px solid var(--color-border-subtle);
  border-radius: var(--radius-lg);
  transition: all var(--transition-fast);
  font-family: inherit;
  padding: 0;
}

.search-wrapper:hover {
  border-color: var(--color-border);
}

.search-icon {
  flex-shrink: 0;
  margin-left: var(--space-3);
  color: var(--color-text-tertiary);
  pointer-events: none;
  transition: color var(--transition-fast);
}

.search-wrapper:focus-within .search-icon {
  color: var(--color-accent);
}

.search-placeholder {
  flex: 1;
  min-width: 0;
  padding: var(--space-2) var(--space-2);
  font-size: var(--text-sm);
  color: var(--color-text-tertiary);
  text-align: left;
}

.search-shortcut {
  display: flex;
  gap: 1px;
  align-items: center;
  flex-shrink: 0;
  margin-right: var(--space-2);
  padding: 3px 5px;
  font-family: var(--font-family-mono);
  font-size: 10px;
  font-weight: 500;
  line-height: 1;
  color: var(--color-text-tertiary);
  background: linear-gradient(180deg, var(--color-surface) 0%, var(--color-surface-sunken) 100%);
  border: 1px solid var(--color-border);
  border-radius: 4px;
  box-shadow:
    0 1px 0 rgba(0, 0, 0, 0.04),
    inset 0 1px 0 rgba(255, 255, 255, 0.5);
}

.shortcut-mod {
  font-size: 11px;
  opacity: 0.7;
}

/* Navigation */
.sidebar-nav {
  flex: 1;
  padding: var(--space-2) var(--space-3);
  overflow-y: auto;
}

.nav-section {
  margin-bottom: var(--space-4);
}

.nav-section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-2) var(--space-2);
  margin-bottom: var(--space-1);
}

.nav-section-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--color-text-tertiary);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.section-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.section-action {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  color: var(--color-text-tertiary);
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  opacity: 0;
  transition: all var(--transition-fast);
}

.nav-section-header:hover .section-action {
  opacity: 1;
}

.section-action:hover {
  color: var(--color-text-primary);
  background: var(--color-hover);
}

.nav-item {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  width: 100%;
  padding: var(--space-2) var(--space-3);
  font-family: inherit;
  font-size: var(--text-sm);
  color: var(--color-text-secondary);
  text-align: left;
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-md);
  transition: all var(--transition-fast);
}

.nav-item:hover {
  color: var(--color-text-primary);
  background: var(--color-hover);
}

.nav-item.active {
  color: var(--color-accent);
  background: var(--color-accent-subtle);
}

.nav-icon {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  color: currentColor;
}

.create-btn {
  color: var(--color-accent);
}

.create-btn:hover {
  color: var(--color-accent);
  background: var(--color-accent-subtle);
}

.trash-link {
  color: var(--color-text-tertiary);
}

.trash-link:hover {
  color: var(--color-text-secondary);
}

.page-tree {
  display: flex;
  flex-direction: column;
}

.database-list {
  display: flex;
  flex-direction: column;
}

.database-item {
  color: var(--color-text-secondary);
}

.database-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.empty-state {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  align-items: center;
  padding: var(--space-6) var(--space-4);
  color: var(--color-text-tertiary);
}

.empty-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0.5;
}

.empty-text {
  font-size: var(--text-sm);
}

/* Footer */
.sidebar-footer {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  border-top: 1px solid var(--color-border);
}

.user-section {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  min-width: 0;
  padding: var(--space-2);
  text-decoration: none;
  color: inherit;
  border-radius: var(--radius-md);
  transition: background var(--transition-fast);
}

.user-section:hover {
  background: var(--color-hover);
}

.user-avatar {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--color-on-accent);
  background: var(--color-accent-solid);
  border-radius: var(--radius-full);
}

.user-info {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.user-name {
  overflow: hidden;
  font-size: var(--text-sm);
  font-weight: 500;
  color: var(--color-text-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.user-email {
  overflow: hidden;
  font-size: var(--text-xs);
  color: var(--color-text-tertiary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.footer-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 var(--space-1);
}

.logout-btn {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  color: var(--color-text-secondary);
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-md);
  transition: all var(--transition-fast);
}

.logout-btn:hover {
  color: var(--color-error);
  background: color-mix(in srgb, var(--color-error) 10%, transparent);
}

.theme-toggle {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  color: var(--color-text-secondary);
  cursor: pointer;
  background: transparent;
  border: none;
  border-radius: var(--radius-md);
  transition: all var(--transition-fast);
}

.theme-toggle:hover {
  color: var(--color-text-primary);
  background: var(--color-hover);
}

/* Scrollbar */
.sidebar-nav::-webkit-scrollbar {
  width: 6px;
}

.sidebar-nav::-webkit-scrollbar-track {
  background: transparent;
}

.sidebar-nav::-webkit-scrollbar-thumb {
  background: var(--color-border);
  border-radius: var(--radius-full);
}

.sidebar-nav::-webkit-scrollbar-thumb:hover {
  background: var(--color-border-strong);
}
</style>
