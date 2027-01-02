import { api, API_BASE } from './api';
import { resolveUploadUrl } from '@/utils/uploadUrl';
import { FIRST_KEY_EPOCH } from './workspace-key';
import type { UploadProgressCallback } from './api';
import type {
  FileInfo,
  FileLimits,
  StorageInfo,
  StorageConnectionResult,
} from '@librediary/shared';

/** A file download that the server refused or could not serve. */
export class FileDownloadError extends Error {
  constructor(public readonly status: number) {
    super(`Failed to download file (HTTP ${status})`);
    this.name = 'FileDownloadError';
  }
}

export interface UploadFields {
  pageId?: string;
  /** The bytes are sealed for an encrypted workspace. */
  encrypted?: boolean;
  /** With `encrypted`: the number of the workspace key that sealed them. */
  keyEpoch?: number;
  /** The workspace logo: the one file that an encrypted workspace takes unsealed. */
  purpose?: 'logo';
}

/** A file as the server keeps it. */
export interface StoredFile {
  blob: Blob;
  /** The number of the workspace key that sealed it. It says nothing about a readable file. */
  keyEpoch: number;
}

/** The server names the number when it is not the first. */
const KEY_EPOCH_HEADER = 'X-Key-Epoch';

function keyEpochOf(headers: Headers): number {
  const value = headers.get(KEY_EPOCH_HEADER);
  if (value === null) return FIRST_KEY_EPOCH;
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`Invalid ${KEY_EPOCH_HEADER}: "${value}"`);
  return Number(value);
}

async function readStored(url: string): Promise<StoredFile> {
  const response = await fetch(url, { credentials: 'include' });
  if (!response.ok) throw new FileDownloadError(response.status);
  return { blob: await response.blob(), keyEpoch: keyEpochOf(response.headers) };
}

// ===========================================
// SERVICE
// ===========================================

export const filesService = {
  /** Only services/secure-files.ts may call this: it encrypts where that is necessary. */
  async uploadFile(
    orgId: string,
    file: File,
    options?: UploadFields,
    onProgress?: UploadProgressCallback,
    /** With a key, a retried upload returns the first file and stores no second one. */
    idempotencyKey?: string
  ): Promise<{ file: FileInfo }> {
    const formData = new FormData();
    // The server reads the fields that come before the file
    for (const [name, value] of Object.entries(options ?? {})) {
      if (value) formData.append(name, String(value));
    }
    formData.append('file', file);
    return api.upload<{ file: FileInfo }>(
      `/organizations/${orgId}/files`,
      formData,
      onProgress,
      idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}
    );
  },

  async getFile(orgId: string, fileId: string): Promise<{ file: FileInfo }> {
    return api.get<{ file: FileInfo }>(`/organizations/${orgId}/files/${fileId}`);
  },

  async listFiles(orgId: string, options?: { pageId?: string }): Promise<{ files: FileInfo[] }> {
    const params = new URLSearchParams();
    if (options?.pageId) params.set('pageId', options.pageId);
    const query = params.toString();
    const url = `/organizations/${orgId}/files${query ? `?${query}` : ''}`;
    return api.get<{ files: FileInfo[] }>(url);
  },

  async getLimits(orgId: string): Promise<{ limits: FileLimits }> {
    return api.get<{ limits: FileLimits }>(`/organizations/${orgId}/files/limits`);
  },

  async downloadFile(orgId: string, fileId: string): Promise<StoredFile> {
    return readStored(`${API_BASE}/organizations/${orgId}/files/${fileId}/download`);
  },

  /** The stored bytes behind an upload path (/uploads/...). Only a member gets them. */
  async downloadUpload(path: string): Promise<StoredFile> {
    return readStored(resolveUploadUrl(path));
  },

  async deleteFile(orgId: string, fileId: string): Promise<{ message: string }> {
    return api.delete<{ message: string }>(`/organizations/${orgId}/files/${fileId}`);
  },

  async getStorageInfo(): Promise<{ storage: StorageInfo }> {
    return api.get<{ storage: StorageInfo }>('/admin/storage/info');
  },

  async testStorageConnection(): Promise<{ result: StorageConnectionResult }> {
    return api.post<{ result: StorageConnectionResult }>('/admin/storage/test');
  },
};
