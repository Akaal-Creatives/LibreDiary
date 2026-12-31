import type { InlinedExport } from '@/services/inline-images';
import { useToast } from '@/composables/useToast';
import { i18n } from '@/i18n';

/** Save a blob as a file, through the download of the browser. */
export function saveBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * Save an exported text. `inlined` is the same text with its images, when the workspace is
 * encrypted; the member is told of each image that is not in the file.
 */
export async function saveExport(
  name: string,
  type: string,
  text: string,
  inlined: Promise<InlinedExport> | null
): Promise<void> {
  const file = inlined ? await inlined : { text, leftOut: 0 };
  saveBlob(name, new Blob([file.text], { type }));
  if (file.leftOut > 0) {
    useToast().warning(i18n.global.t('secureFiles.imagesLeftOut', file.leftOut));
  }
}
