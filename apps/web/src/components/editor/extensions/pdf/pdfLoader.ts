/**
 * The only module that imports PDF.js. Everything goes through a dynamic
 * import, so PDF.js and its worker stay out of the main bundle and load the
 * first time a PDF block opens. Tests mock this module.
 */
import type * as PdfJsModule from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';

export type { PDFDocumentProxy, PDFPageProxy, RenderTask };

type PdfJs = typeof PdfJsModule;

let pdfjsPromise: Promise<PdfJs> | null = null;

/** Load PDF.js once, with its worker served from the app as a module worker. */
function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?worker'),
  ])
    .then(([pdfjs, workerModule]) => {
      // One worker for every PDF on the page; PDF.js does not end a port it did not create.
      pdfjs.GlobalWorkerOptions.workerPort = new workerModule.default();
      return pdfjs;
    })
    .catch((error: unknown) => {
      pdfjsPromise = null; // let a later block try again
      throw error;
    });
  return pdfjsPromise;
}

export interface LoadedPdf {
  doc: PDFDocumentProxy;
  /** Free the document in the worker. Safe to call more than once. */
  destroy: () => Promise<void>;
}

/** Parse PDF bytes. Rejects for a file that is not a valid PDF. */
export async function openPdf(data: ArrayBuffer): Promise<LoadedPdf> {
  const pdfjs = await loadPdfJs();
  // PDF.js 6 never evaluates code from the file; XFA forms stay off (the default).
  const task = pdfjs.getDocument({ data: new Uint8Array(data), enableXfa: false });
  const doc = await task.promise;
  return { doc, destroy: () => task.destroy() };
}

/** True when PDF.js rejected a render because we cancelled it. */
export function isRenderCancelled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'RenderingCancelledException'
  );
}

export interface RenderedText {
  /** One span per text item, in order. */
  divs: HTMLElement[];
  /** The text of each item; joined, they are the page text. */
  items: string[];
}

/**
 * Fill `container` with the PDF.js text layer of a page, laid out at scale 1.
 * The container scales with the CSS variable `--total-scale-factor`, so a
 * zoom change needs no new render. Resolves to null when `signal` aborts.
 */
export async function renderTextLayer(
  page: PDFPageProxy,
  container: HTMLElement,
  signal: AbortSignal
): Promise<RenderedText | null> {
  const pdfjs = await loadPdfJs();
  if (signal.aborted) return null;
  const layer = new pdfjs.TextLayer({
    textContentSource: page.streamTextContent(),
    container,
    viewport: page.getViewport({ scale: 1 }),
  });
  const cancel = () => layer.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    await layer.render();
  } catch (error) {
    if (signal.aborted) return null;
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
  return { divs: layer.textDivs as HTMLElement[], items: layer.textContentItemsStr };
}
