import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import type { Ref } from 'vue';
import { FileDownloadError } from '@/services/files.service';
import { openWorkspaceFile } from '@/services/secure-files';
import { fileProblem } from '@/composables/useDecryptedFile';
import { useEncryption } from '@/composables/useEncryption';
import { mayHoldSealedFiles } from '@/composables/useWorkspaceCipher';
import { openPdf } from './pdfLoader';
import type { LoadedPdf, PDFDocumentProxy } from './pdfLoader';
import type { PageBox } from './pdfLayout';

export type PdfStatus =
  | 'unconfigured'
  | 'loading'
  | 'ready'
  | 'no-access'
  | 'missing'
  | 'not-pdf'
  | 'locked'
  | 'noKey'
  | 'broken'
  | 'error';

function statusFor(error: unknown): PdfStatus {
  if (error instanceof FileDownloadError) {
    if (error.status === 401 || error.status === 403) return 'no-access';
    if (error.status === 404) return 'missing';
    return 'error';
  }
  const problem = fileProblem(error);
  if (problem !== 'unavailable') return problem;
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'InvalidPDFException' || name === 'PasswordException') return 'not-pdf';
  return 'error';
}

/**
 * Load the PDF of a block: download the bytes through the files API (so the
 * org access check applies), decrypt them if they are encrypted, parse them with PDF.js, and
 * free the document when the file changes or the block goes away.
 */
export function usePdfDocument(fileId: Ref<string | null>, orgId: Ref<string | null>) {
  const status = ref<PdfStatus>('unconfigured');
  const doc = shallowRef<PDFDocumentProxy | null>(null);
  /** Page sizes at scale 1. Every page starts at page 1's size; each page reports its own. */
  const pageBoxes = ref<PageBox[]>([]);

  let loaded: LoadedPdf | null = null;
  let generation = 0;

  async function release() {
    const current = loaded;
    loaded = null;
    doc.value = null;
    pageBoxes.value = [];
    if (current) await current.destroy();
  }

  async function load() {
    const myGeneration = ++generation;
    await release();
    const id = fileId.value;
    const org = orgId.value;
    if (!id) {
      status.value = 'unconfigured';
      return;
    }
    if (!org) {
      status.value = 'no-access';
      return;
    }
    status.value = 'loading';
    try {
      const blob = await openWorkspaceFile(org, { fileId: id });
      const pdf = await openPdf(await blob.arrayBuffer());
      if (myGeneration !== generation) {
        await pdf.destroy();
        return;
      }
      const first = await pdf.doc.getPage(1);
      const box = first.getViewport({ scale: 1 });
      if (myGeneration !== generation) {
        await pdf.destroy();
        return;
      }
      loaded = pdf;
      doc.value = pdf.doc;
      pageBoxes.value = Array.from({ length: pdf.doc.numPages }, () => ({
        width: box.width,
        height: box.height,
      }));
      status.value = 'ready';
    } catch (error) {
      if (myGeneration !== generation) return;
      console.error('[pdf-block] load failed:', error);
      status.value = statusFor(error);
    }
  }

  /** A rendered page reports its real size, for documents with mixed page sizes. */
  function setPageBox(pageNumber: number, box: PageBox) {
    const current = pageBoxes.value[pageNumber - 1];
    if (!current) throw new Error(`Page ${pageNumber} is not in this document`);
    if (current.width === box.width && current.height === box.height) return;
    pageBoxes.value = pageBoxes.value.map((b, i) => (i === pageNumber - 1 ? box : b));
  }

  // A lock must take the pages away, and an unlock bring them back
  const readable = computed(
    () => !mayHoldSealedFiles(orgId.value) || useEncryption().isUnlocked.value
  );
  watch([fileId, orgId, readable], load, { immediate: true });

  onBeforeUnmount(() => {
    generation += 1;
    void release();
  });

  return { status, doc, pageBoxes, setPageBox, reload: load };
}
