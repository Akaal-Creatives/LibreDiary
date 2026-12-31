import { inlineHtmlImages } from '@/services/inline-images';
import { saveExport } from './saveTextFile';

/** Save a page of HTML as a file, with its images when the workspace is encrypted. */
export function downloadHtml(name: string, html: string): Promise<void> {
  return saveExport(name, 'text/html;charset=utf-8', html, inlineHtmlImages(html));
}
