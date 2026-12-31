/**
 * Exports of a page of an encrypted workspace. An image URL in the export would give
 * ciphertext, so the decrypted image goes into the file itself, as a data URL. The text of a
 * page of a plain workspace does not change.
 */
import { pendingUploadId } from './upload-offline';
import { openWorkspaceFile, securedUpload } from './secure-files';
import { useAuthStore } from '@/stores/auth';
import { isPlainWorkspace } from '@/composables/useWorkspaceCipher';

export interface InlinedExport {
  text: string;
  /** Images that could not be put into the file. */
  leftOut: number;
}

/**
 * The start of a Markdown image up to its URL, then the URL. An escape outside an image is
 * read as one unit with no groups, so that no search starts inside it.
 */
const MARKDOWN_IMAGE = /\\.|(!\[(?:\\.|[^\]\\!]|!(?!\[))*\]\()([^\s)]+)/g;

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read the image'));
    reader.readAsDataURL(blob);
  });
}

/** True for an image that nobody can open from the exported file. */
function needsInlining(src: string): boolean {
  if (securedUpload(src)) return true;
  // An image that waits for its upload is on this device only
  return pendingUploadId(src) !== null && !isPlainWorkspace(useAuthStore().currentOrganizationId);
}

/** The data URL of each image, or null for one that does not open. */
async function readImages(sources: string[]): Promise<Map<string, string | null>> {
  const images = new Map<string, string | null>();
  for (const src of new Set(sources)) {
    const upload = securedUpload(src);
    try {
      images.set(
        src,
        upload
          ? await toDataUrl(await openWorkspaceFile(upload.orgId, { path: upload.path }))
          : null
      );
    } catch (error) {
      console.error('Failed to put an image into the export:', error);
      images.set(src, null);
    }
  }
  return images;
}

const missing = (images: Map<string, string | null>) =>
  [...images.values()].filter((image) => image === null).length;

/** Null when there is nothing to put in: the caller can then save the text at once. */
export function inlineMarkdownImages(markdown: string): Promise<InlinedExport> | null {
  const sources = [...markdown.matchAll(MARKDOWN_IMAGE)].flatMap((match) => match[2] ?? []);
  const wanted = sources.filter(needsInlining);
  if (wanted.length === 0) return null;
  return readImages(wanted).then((images) => ({
    text: markdown.replace(MARKDOWN_IMAGE, (whole, start?: string, src?: string) => {
      const image = src && images.get(src);
      return image ? `${start}${image}` : whole;
    }),
    leftOut: missing(images),
  }));
}

/** Null when there is nothing to put in, as above. */
export function inlineHtmlImages(html: string): Promise<InlinedExport> | null {
  // The content of a template is inert: it loads no image and runs nothing
  const template = document.createElement('template');
  template.innerHTML = html;
  const nodes = [...template.content.querySelectorAll('img')].filter((node) =>
    needsInlining(node.getAttribute('src') ?? '')
  );
  if (nodes.length === 0) return null;
  return readImages(nodes.map((node) => node.getAttribute('src')!)).then((images) => {
    for (const node of nodes) {
      const image = images.get(node.getAttribute('src')!);
      if (image) node.setAttribute('src', image);
    }
    return { text: template.innerHTML, leftOut: missing(images) };
  });
}
