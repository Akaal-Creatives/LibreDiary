import { api } from './api';

export interface PageVersion {
  id: string;
  pageId: string;
  version: number;
  title: string;
  createdAt: string;
  /** False: only the browser can make the text of this version. */
  hasSavedText: boolean;
  /** 2: the state is an envelope document, which only the browser can open. */
  yjsFormat?: number;
  /** The saved text. Only a single version carries it. */
  htmlContent?: string | null;
  /** Set on the copy a restore made of the text it replaced. */
  beforeRestoreOf?: number | null;
  createdBy: {
    id: string;
    name: string | null;
    email: string;
  };
}

export interface VersionsResponse {
  success: boolean;
  data: PageVersion[];
}

export interface VersionResponse {
  success: boolean;
  data: PageVersion;
}

export const versionsService = {
  /**
   * Get all versions for a page
   */
  async getVersions(orgId: string, pageId: string): Promise<PageVersion[]> {
    const response = await api.get<PageVersion[]>(
      `/organizations/${orgId}/pages/${pageId}/versions`
    );
    return response;
  },

  /**
   * Get a specific version
   */
  async getVersion(orgId: string, pageId: string, versionId: string): Promise<PageVersion> {
    const response = await api.get<PageVersion>(
      `/organizations/${orgId}/pages/${pageId}/versions/${versionId}`
    );
    return response;
  },

  /**
   * Create a new version snapshot
   */
  async createVersion(orgId: string, pageId: string): Promise<PageVersion> {
    const response = await api.post<PageVersion>(
      `/organizations/${orgId}/pages/${pageId}/versions`,
      {}
    );
    return response;
  },

  /**
   * The state of a version that has no saved text. Pass it through readableState()
   */
  async getVersionState(
    orgId: string,
    pageId: string,
    versionId: string
  ): Promise<{ state: string; yjsFormat?: number }> {
    return api.get<{ state: string; yjsFormat?: number }>(
      `/organizations/${orgId}/pages/${pageId}/versions/${versionId}/yjs-state`
    );
  },

  /**
   * Restore a page to a specific version. `htmlContent` only for a version
   * whose text the server cannot use.
   */
  async restoreVersion(
    orgId: string,
    pageId: string,
    versionId: string,
    input: { expectedRevision: number; htmlContent?: string }
  ): Promise<{ id: string; title: string }> {
    const response = await api.post<{ id: string; title: string }>(
      `/organizations/${orgId}/pages/${pageId}/versions/${versionId}/restore`,
      input
    );
    return response;
  },
};
