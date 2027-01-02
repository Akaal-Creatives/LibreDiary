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

/** The copies of a page that is not live, as the server stores them. */
export interface ContentState {
  syncState: 'LEGACY' | 'NEEDS_CHOICE';
  contentRevision: number;
  yjsLineage: null;
  /** Base64, without the encryption at rest; null when the page has no state. */
  yjsState: string | null;
  stateDigest: string;
  htmlDigest: string;
}

export interface AdoptionRequest {
  expectedRevision: number;
  outcome: 'BOTH_EMPTY' | 'ONLY_HTML' | 'ONLY_YJS' | 'EQUAL' | 'CHOICE';
  stateDigest: string;
  htmlDigest: string;
  /** Base64; for ONLY_HTML and CHOICE only. */
  yjsState?: string;
  /** The saved text that matches `yjsState` (an envelope in an encrypted workspace); for CHOICE only. */
  htmlContent?: string;
  /** The number of the key that sealed `htmlContent`. */
  keyEpoch?: number;
}

/** A copy of this device that the server keeps before anything is changed. */
/** The form of a copy: readable, or sealed with the number of its key. */
export type DeviceCopyForm =
  | { format: 'YJS_PLAIN' | 'HTML_PLAIN' }
  | {
      format: 'YJS_CLIENT_ENCRYPTED' | 'HTML_ENVELOPE';
      /** A keyed hash of the plain content. */
      contentHash: string;
      keyEpoch: number;
    };

export type DeviceCopyRequest = DeviceCopyForm & {
  /** Base64. */
  payload: string;
  deviceLabel: string;
  /** Absent: DEVICE_MERGE. RESTORE: the page as it was before a restore. */
  reason?: 'DEVICE_MERGE' | 'OFFLINE_MERGE' | 'RESTORE';
};

/** The saved copies of a whole workspace, for an owner or admin. */
export interface SavedCopiesSummary {
  count: number;
  totalBytes: number;
  /** Pages that wait for a member to choose between two copies. */
  waitingPages: { id: string; title: string; updatedAt: string }[];
}

/** A copy that replaced text of a page, as the version history lists it. */
export interface SavedCopySummary {
  id: string;
  kind: 'SERVER_HTML' | 'SERVER_YJS' | 'DEVICE_COPY' | 'INCOMING_HTML';
  reason:
    | 'ADOPTION'
    | 'CHOICE'
    | 'DEVICE_MERGE'
    | 'OFFLINE_MERGE'
    | 'RESTORE'
    | 'EXTERNAL_WRITE'
    | 'QUICK_CAPTURE';
  payloadFormat: 'HTML_PLAIN' | 'HTML_ENVELOPE' | 'YJS_PLAIN' | 'YJS_LDYE' | 'YJS_CLIENT_ENCRYPTED';
  deviceLabel: string | null;
  createdAt: string;
  createdBy: { id: string; name: string | null } | null;
  size: number;
}

/** The content of a saved copy. The server opens its own encryption first. */
export interface SavedCopyPayload {
  format: 'HTML_PLAIN' | 'HTML_ENVELOPE' | 'YJS_PLAIN' | 'YJS_CLIENT_ENCRYPTED';
  /** Base64. */
  payload: string;
  /** The number of the workspace key that sealed it. Absent: the first key. */
  keyEpoch?: number;
}

export interface DeviceCopyAnswer {
  stored: true;
  id?: string;
  contentHash?: string;
}

/** Text that an outside client wrote to a live page, waiting for a member. */
export interface IncomingCopy {
  id: string;
  source: 'external' | 'quick-capture';
  createdAt: string;
  /** The text as stored: an envelope in an encrypted workspace. */
  htmlContent: string;
  /** The number of the workspace key that sealed the text. Absent: the first key. */
  keyEpoch?: number;
  contentRevision?: number;
}

export interface AdoptionAnswer {
  syncState: 'SYNCED';
  yjsLineage: string;
  contentRevision: number;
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
   * The state of a page with no saved text, base64, with its revision. Pass it through
   * readableState(): with `yjsFormat` 2 it holds sealed entries
   */
  async getYjsState(
    orgId: string,
    pageId: string
  ): Promise<{ state: string; contentRevision: number; yjsFormat?: number }> {
    return api.get<{ state: string; contentRevision: number; yjsFormat?: number }>(
      `/organizations/${orgId}/pages/${pageId}/yjs-state`
    );
  },

  /** The copies of a page that is not live, for the adoption. Never cached. */
  async getContentState(orgId: string, pageId: string): Promise<ContentState> {
    return api.get<ContentState>(`/organizations/${orgId}/pages/${pageId}/content-state`);
  },

  /** Make a page live. The same key repeats the same request. */
  async adoptPage(
    orgId: string,
    pageId: string,
    input: AdoptionRequest,
    idempotencyKey: string
  ): Promise<AdoptionAnswer> {
    return api.post<AdoptionAnswer>(`/organizations/${orgId}/pages/${pageId}/adoption`, input, {
      'Idempotency-Key': idempotencyKey,
    });
  },

  /** The copies differ: the page waits for a member to choose. No content changes. */
  async markNeedsChoice(
    orgId: string,
    pageId: string,
    expectedRevision: number
  ): Promise<{ syncState: 'NEEDS_CHOICE'; contentRevision: number }> {
    return api.post(`/organizations/${orgId}/pages/${pageId}/needs-choice`, { expectedRevision });
  },

  /** Keep a copy from this device on the server. A repeat of the same copy is one copy. */
  async storeDeviceCopy(
    orgId: string,
    pageId: string,
    input: DeviceCopyRequest,
    options?: { timeoutMs?: number }
  ): Promise<DeviceCopyAnswer> {
    return api.post<DeviceCopyAnswer>(
      `/organizations/${orgId}/pages/${pageId}/device-copies`,
      input,
      undefined,
      options
    );
  },

  /** Count, stored size and the pages that wait for a choice. Owners and admins only. */
  async getSavedCopiesSummary(orgId: string): Promise<SavedCopiesSummary> {
    return api.get<SavedCopiesSummary>(`/organizations/${orgId}/saved-copies`);
  },

  /** Delete the saved copies made before an ISO 8601 UTC time. Cannot be undone. */
  async deleteSavedCopiesBefore(orgId: string, before: string): Promise<{ deleted: number }> {
    return api.delete<{ deleted: number }>(
      `/organizations/${orgId}/saved-copies?before=${encodeURIComponent(before)}`
    );
  },

  /** The saved copies of a page that this member may see, newest first. */
  async listSavedCopies(orgId: string, pageId: string): Promise<{ copies: SavedCopySummary[] }> {
    return api.get<{ copies: SavedCopySummary[] }>(
      `/organizations/${orgId}/pages/${pageId}/saved-copies`
    );
  },

  /** The content of one saved copy. */
  async readSavedCopy(orgId: string, pageId: string, copyId: string): Promise<SavedCopyPayload> {
    return api.get<SavedCopyPayload>(
      `/organizations/${orgId}/pages/${pageId}/saved-copies/${copyId}`
    );
  },

  /** The incoming copies of a live page that wait for a member who can edit. */
  async listIncomingCopies(orgId: string, pageId: string): Promise<{ copies: IncomingCopy[] }> {
    return api.get<{ copies: IncomingCopy[] }>(
      `/organizations/${orgId}/pages/${pageId}/incoming-copies`
    );
  },

  /** Take an incoming copy, so that no other member applies it too. 409 when it was taken. */
  async claimIncomingCopy(
    orgId: string,
    pageId: string,
    copyId: string
  ): Promise<Pick<IncomingCopy, 'id' | 'htmlContent' | 'source'>> {
    return api.post(`/organizations/${orgId}/pages/${pageId}/incoming-copies/${copyId}/claim`);
  },

  /** Say that a claimed copy is in the page ("applied"), or give it back ("released"). */
  async settleIncomingCopy(
    orgId: string,
    pageId: string,
    copyId: string,
    result: 'applied' | 'released'
  ): Promise<void> {
    await api.post(`/organizations/${orgId}/pages/${pageId}/incoming-copies/${copyId}/settle`, {
      result,
    });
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
