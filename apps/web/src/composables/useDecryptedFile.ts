import { onScopeDispose, readonly, ref, watch, type Ref } from 'vue';
import { getActivePinia } from 'pinia';
import {
  FileUnreadableError,
  openWorkspaceFile,
  securedUpload,
  type SecuredUpload,
} from '@/services/secure-files';
import { useEncryption } from './useEncryption';
import { WorkspaceLockedError } from './useWorkspaceCipher';

/** Why a file does not show. Each one has a text in the `secureFiles` locale group. */
export type FileProblem = 'locked' | 'noKey' | 'broken' | 'unavailable';
type FileViewStatus = 'loading' | 'ready' | FileProblem;

export function fileProblem(error: unknown): FileProblem {
  if (error instanceof WorkspaceLockedError) {
    return useEncryption().isUnlocked.value ? 'noKey' : 'locked';
  }
  return error instanceof FileUnreadableError ? 'broken' : 'unavailable';
}

/**
 * The URL to show for an upload URL. In an encrypted workspace that is a blob URL of the
 * decrypted file, which lives as long as the component; the stored URL is never shown, because
 * it gives ciphertext. A file that did not come is asked for again when the network is back.
 * Every other URL comes back unchanged and at once.
 */
export function useDecryptedFile(src: Ref<string | null>) {
  const url = ref<string | null>(null);
  const status = ref<FileViewStatus>('loading');
  let blobUrl: string | null = null;
  let turn = 0;

  function release(): void {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    blobUrl = null;
  }

  async function open(upload: SecuredUpload): Promise<void> {
    const mine = ++turn;
    release();
    url.value = null;
    status.value = 'loading';
    try {
      const blob = await openWorkspaceFile(upload.orgId, { path: upload.path });
      if (mine !== turn) return;
      blobUrl = URL.createObjectURL(blob);
      url.value = blobUrl;
      status.value = 'ready';
    } catch (error) {
      if (mine !== turn) return;
      status.value = fileProblem(error);
      if (status.value !== 'locked' && status.value !== 'noKey')
        console.error('Failed to open a file:', error);
    }
  }

  function showAsItIs(value: string | null): void {
    turn++;
    release();
    url.value = value;
    status.value = 'ready';
  }

  // A renderer with no app store has no workspace, so nothing to decrypt
  const secured = () => (getActivePinia() ? securedUpload(src.value) : null);

  watch(
    // One text for what decides the view, so that an unrelated change opens nothing again
    () => {
      const upload = secured();
      return upload
        ? `${useEncryption().isUnlocked.value} ${upload.orgId} ${upload.path}`
        : src.value;
    },
    () => {
      const upload = secured();
      if (upload) void open(upload);
      else showAsItIs(src.value);
    },
    { immediate: true }
  );

  /** 'noKey' too: without a network, the key does not come either. */
  function retry(): void {
    if (status.value !== 'unavailable' && status.value !== 'noKey') return;
    const upload = secured();
    if (upload) void open(upload);
  }
  window.addEventListener('online', retry);

  onScopeDispose(() => {
    window.removeEventListener('online', retry);
    turn++;
    release();
  });

  return { url: readonly(url), status: readonly(status) };
}
