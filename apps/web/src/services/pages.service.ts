import { api, ApiError } from './api';
import type {
  Page,
  PageWithChildren,
  Favorite,
  CreatePageRequest,
  UpdatePageRequest,
} from '@librediary/shared';

// ===========================================
// TYPES
// ===========================================

export type CreatePageInput = CreatePageRequest;
export type UpdatePageInput = UpdatePageRequest;

/** The answer to an update; `code` is set when the text was kept as an incoming copy. */
interface UpdatePageAnswer {
  page: Page;
  code?: 'STORED_AS_INCOMING_COPY';
  message?: string;
}

export interface MovePageInput {
  parentId?: string | null;
  position?: number;
}

export interface FavoriteWithPage extends Favorite {
  page: Page;
}

// ===========================================
// SERVICE
// ===========================================

export const pagesService = {
  // ===========================================
  // PAGE CRUD
  // ===========================================

  /**
   * Create a new page
   */
  async createPage(orgId: string, input: CreatePageInput): Promise<{ page: Page }> {
    return api.post<{ page: Page }>(`/organizations/${orgId}/pages`, input);
  },

  /**
   * Get page tree for organization
   */
  async getPageTree(orgId: string): Promise<{ pages: PageWithChildren[] }> {
    return api.get<{ pages: PageWithChildren[] }>(`/organizations/${orgId}/pages`);
  },

  /**
   * Get a single page
   */
  // `fresh`: the service worker asks the server first, and uses its cached copy
  // only when the server cannot be reached (see pwa/runtime-caching.ts)
  async getPage(orgId: string, pageId: string, { fresh = false } = {}): Promise<{ page: Page }> {
    const query = fresh ? '?fresh=1' : '';
    return api.get<{ page: Page }>(`/organizations/${orgId}/pages/${pageId}${query}`);
  },

  /**
   * Update a page
   */
  async updatePage(
    orgId: string,
    pageId: string,
    input: UpdatePageInput,
    options?: { timeoutMs?: number }
  ): Promise<{ page: Page }> {
    const url = `/organizations/${orgId}/pages/${pageId}`;
    // Pass options only when there are some
    const data = await (options
      ? api.patch<UpdatePageAnswer>(url, input, options)
      : api.patch<UpdatePageAnswer>(url, input));
    // The page is open for live editing: the text waits for a member and the page is
    // as it was. It is no save, so the caller must not treat it as one
    if (data.code === 'STORED_AS_INCOMING_COPY') {
      throw new ApiError(data.code, data.message ?? 'The text waits for a member to accept it');
    }
    return data;
  },

  /**
   * Soft delete (trash) a page
   */
  async trashPage(orgId: string, pageId: string): Promise<{ message: string }> {
    return api.delete<{ message: string }>(`/organizations/${orgId}/pages/${pageId}`);
  },

  // ===========================================
  // HIERARCHY
  // ===========================================

  /**
   * Move a page to a new parent and/or position
   */
  async movePage(orgId: string, pageId: string, input: MovePageInput): Promise<{ page: Page }> {
    return api.post<{ page: Page }>(`/organizations/${orgId}/pages/${pageId}/move`, input);
  },

  /**
   * Get page ancestors (for breadcrumbs)
   */
  async getAncestors(orgId: string, pageId: string): Promise<{ ancestors: Page[] }> {
    return api.get<{ ancestors: Page[] }>(`/organizations/${orgId}/pages/${pageId}/ancestors`);
  },

  /**
   * The state of a page with no saved text, base64, with its revision
   */
  async getYjsState(
    orgId: string,
    pageId: string
  ): Promise<{ state: string; contentRevision: number }> {
    return api.get<{ state: string; contentRevision: number }>(
      `/organizations/${orgId}/pages/${pageId}/yjs-state`
    );
  },

  /**
   * Duplicate a page
   */
  async duplicatePage(orgId: string, pageId: string): Promise<{ page: Page }> {
    return api.post<{ page: Page }>(`/organizations/${orgId}/pages/${pageId}/duplicate`);
  },

  // ===========================================
  // TRASH
  // ===========================================

  /**
   * Get trashed pages
   */
  async getTrashedPages(orgId: string): Promise<{ pages: Page[] }> {
    return api.get<{ pages: Page[] }>(`/organizations/${orgId}/trash`);
  },

  /**
   * Restore a page from trash
   */
  async restorePage(orgId: string, pageId: string): Promise<{ page: Page }> {
    return api.post<{ page: Page }>(`/organizations/${orgId}/pages/${pageId}/restore`);
  },

  /**
   * Permanently delete a page
   */
  async permanentlyDeletePage(orgId: string, pageId: string): Promise<{ message: string }> {
    return api.delete<{ message: string }>(`/organizations/${orgId}/trash/${pageId}`);
  },

  // ===========================================
  // FAVORITES
  // ===========================================

  /**
   * Get user's favorites for organization
   */
  async getFavorites(orgId: string): Promise<{ favorites: FavoriteWithPage[] }> {
    return api.get<{ favorites: FavoriteWithPage[] }>(`/organizations/${orgId}/favorites`);
  },

  /**
   * Add page to favorites
   */
  async addFavorite(orgId: string, pageId: string): Promise<{ favorite: Favorite }> {
    return api.post<{ favorite: Favorite }>(`/organizations/${orgId}/pages/${pageId}/favorite`);
  },

  /**
   * Remove page from favorites
   */
  async removeFavorite(orgId: string, pageId: string): Promise<{ message: string }> {
    return api.delete<{ message: string }>(`/organizations/${orgId}/pages/${pageId}/favorite`);
  },

  /**
   * Reorder favorites
   */
  async reorderFavorites(orgId: string, orderedIds: string[]): Promise<{ message: string }> {
    return api.patch<{ message: string }>(`/organizations/${orgId}/favorites/reorder`, {
      orderedIds,
    });
  },
};
