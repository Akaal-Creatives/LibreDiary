import Image, { type ImageOptions } from '@tiptap/extension-image';
import type { Editor } from '@tiptap/core';
import { VueNodeViewRenderer } from '@tiptap/vue-3';
import { watch, type Component, type WatchStopHandle } from 'vue';
import { getActivePinia } from 'pinia';
import type * as Y from 'yjs';
import { resolveUploadUrl } from '@/utils/uploadUrl';
import { ApiError } from '@/services/api';
import { uploadWorkspaceFile } from '@/services/secure-files';
import { WorkspaceLockedError } from '@/composables/useWorkspaceCipher';
import { useToast } from '@/composables/useToast';
import { i18n } from '@/i18n';
import { pendingUploadId, pendingUploadSrc } from '@/services/upload-offline';
import { useUploadsStore } from '@/stores/uploads';
import ImageNodeView from '@/components/annotations/ImageNodeView.vue';

/**
 * Replace the src of each queued image that the server now holds. Returns the
 * queue ids it swapped. The change is a normal edit, so it syncs to everyone.
 */
function swapUploadedImages(editor: Editor, readyUrls: Map<string, string>): string[] {
  if (readyUrls.size === 0 || editor.isDestroyed || !editor.isEditable) return [];
  const { tr } = editor.state;
  const swapped: string[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'image') return;
    const id = pendingUploadId(node.attrs.src);
    const url = id ? readyUrls.get(id) : undefined;
    if (!id || !url) return;
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, src: resolveUploadUrl(url) });
    swapped.push(id);
  });
  if (swapped.length > 0) editor.view.dispatch(tr);
  return [...new Set(swapped)];
}

function insertImage(editor: Editor, src: string, alt: string): void {
  // The upload is async: use the live editor, not the command's chain,
  // which is bound to a transaction that has already been dispatched.
  if (editor.isDestroyed) return;
  editor.chain().focus().setImage({ src, alt }).run();
}

/**
 * ImageUploadExtension wraps the standard Tiptap Image extension and adds
 * a file-upload command that posts to the existing `/files` API, then
 * inserts the resulting URL as an image node. With no network the image is
 * queued (see services/upload-offline.ts) and shown from the local copy.
 */
interface ImageUploadOptions extends ImageOptions {
  orgId: string | null;
  /** The page's shared Y.Doc; image annotations sync through it. */
  ydoc: Y.Doc | null;
  /**
   * Leave a swapped image in the offline queue: the owner of the editor drops
   * it once the page with the server URL is saved (uploads.savedInPage).
   */
  keepSwapped: boolean;
}

export const ImageUploadExtension = Image.extend<
  ImageUploadOptions,
  { stopWatch: WatchStopHandle | null }
>({
  name: 'image',

  addOptions() {
    return {
      inline: false,
      allowBase64: false,
      HTMLAttributes: {},
      resize: false,
      orgId: null,
      ydoc: null,
      keepSwapped: false,
    };
  },

  addStorage() {
    return { stopWatch: null };
  },

  addAttributes() {
    return {
      ...this.parent?.(),
      alt: { default: null },
      title: { default: null },
    };
  },

  addNodeView() {
    return VueNodeViewRenderer(ImageNodeView as Component, {
      // A new src (a queued image that got its server URL) needs a new view:
      // annotations are keyed by the src the view was made with.
      update: ({ oldNode, newNode, updateProps }) => {
        if (oldNode.attrs.src !== newNode.attrs.src) return false;
        updateProps();
        return true;
      },
    });
  },

  onCreate() {
    // No app store (a standalone renderer): there is no offline queue to watch
    if (!getActivePinia()) return;
    const uploads = useUploadsStore();
    const swap = (ready: Map<string, string>) => {
      const ids = swapUploadedImages(this.editor, ready);
      if (this.options.keepSwapped) return;
      uploads.swapped(ids).catch((error: unknown) => {
        console.error('Failed to clear the uploaded images from the queue:', error);
      });
    };
    this.storage.stopWatch = watch(() => uploads.readyUrls, swap, { immediate: true });
  },

  onUpdate() {
    // The page content can arrive after the URLs (server sync on open)
    if (!getActivePinia()) return;
    const uploads = useUploadsStore();
    if (uploads.readyUrls.size === 0) return;
    const ids = swapUploadedImages(this.editor, uploads.readyUrls);
    if (this.options.keepSwapped) return;
    uploads.swapped(ids).catch((error: unknown) => {
      console.error('Failed to clear the uploaded images from the queue:', error);
    });
  },

  onDestroy() {
    this.storage.stopWatch?.();
    this.storage.stopWatch = null;
  },

  addCommands() {
    return {
      ...this.parent?.(),
      uploadImage: (file: File, orgId?: string) => () => {
        const effectiveOrgId = orgId ?? this.options.orgId;
        if (!effectiveOrgId) {
          console.error('Image upload failed: no orgId configured');
          return false;
        }

        const queue = () =>
          useUploadsStore()
            .queueImage(file, effectiveOrgId, null)
            .then((id) => insertImage(this.editor, pendingUploadSrc(id), file.name));

        const upload = navigator.onLine
          ? uploadWorkspaceFile(effectiveOrgId, file).then(
              ({ file: uploaded }) => {
                if (!uploaded.url) {
                  throw new Error(`Uploaded file ${uploaded.id} has no URL`);
                }
                insertImage(this.editor, resolveUploadUrl(uploaded.url), file.name);
              },
              (error: unknown) => {
                // No network after all: keep the image for later
                if (error instanceof ApiError && error.code === 'NETWORK_ERROR') return queue();
                throw error;
              }
            )
          : queue();

        upload.catch((err: unknown) => {
          console.error('Image upload failed:', err);
          if (err instanceof WorkspaceLockedError) {
            useToast().error(i18n.global.t('secureFiles.uploadLocked'));
          }
        });
        return true;
      },
    };
  },
});
