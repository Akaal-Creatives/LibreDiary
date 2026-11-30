import Image from '@tiptap/extension-image';
import { VueNodeViewRenderer } from '@tiptap/vue-3';
import type { Component } from 'vue';
import type * as Y from 'yjs';
import { resolveUploadUrl } from '@/utils/uploadUrl';
import { filesService } from '@/services';
import ImageNodeView from '@/components/annotations/ImageNodeView.vue';

/**
 * ImageUploadExtension wraps the standard Tiptap Image extension and adds
 * a file-upload command that posts to the existing `/files` API, then
 * inserts the resulting URL as an image node.
 */
export const ImageUploadExtension = Image.extend({
  name: 'image',

  addOptions() {
    return {
      inline: false,
      allowBase64: false,
      HTMLAttributes: {} as Record<string, unknown>,
      resize: false as const,
      orgId: null as string | null,
      /** The page's shared Y.Doc; image annotations sync through it. */
      ydoc: null as Y.Doc | null,
    };
  },

  addAttributes() {
    return {
      ...this.parent?.(),
      alt: { default: null },
      title: { default: null },
    };
  },

  addNodeView() {
    return VueNodeViewRenderer(ImageNodeView as Component);
  },

  addCommands() {
    return {
      ...this.parent?.(),
      uploadImage: (file: File, orgId?: string) => () => {
        const effectiveOrgId = orgId ?? (this.options as { orgId?: string | null }).orgId;
        if (!effectiveOrgId) {
          console.error('Image upload failed: no orgId configured');
          return false;
        }

        filesService
          .uploadFile(effectiveOrgId, file)
          .then(({ file: uploaded }) => {
            if (!uploaded.url) {
              throw new Error(`Uploaded file ${uploaded.id} has no URL`);
            }
            // The upload is async: use the live editor, not the command's chain,
            // which is bound to a transaction that has already been dispatched.
            if (this.editor.isDestroyed) return;
            this.editor
              .chain()
              .focus()
              .setImage({ src: resolveUploadUrl(uploaded.url), alt: file.name })
              .run();
          })
          .catch((err: unknown) => {
            console.error('Image upload failed:', err);
          });
        return true;
      },
    };
  },
});
