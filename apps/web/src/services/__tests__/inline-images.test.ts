import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { generateKey, sealFile } from '@librediary/shared/crypto';
import { useMarkdownExport } from '@/composables/useMarkdownExport';
import { downloadHtml } from '@/utils/downloadHtml';
import {
  fakeFileServer,
  lockWorkspace,
  ORG,
  PNG,
  signIn,
  unlockWith,
} from '@/test/encrypted-workspace';
import { clearFileCache } from '../secure-files';
import { inlineHtmlImages, inlineMarkdownImages } from '../inline-images';

const toast = vi.hoisted(() => ({ warning: vi.fn() }));
vi.mock('@/composables/useToast', () => ({ useToast: () => toast }));

const DATA_URL = `data:image/png;base64,${btoa(String.fromCharCode(...PNG))}`;

describe('images in an export', () => {
  let server: ReturnType<typeof fakeFileServer>;

  /** Two images of an encrypted workspace: one that opens, and one under another key. */
  async function images() {
    signIn();
    const key = await unlockWith();
    const put = async (k: Uint8Array) =>
      server.put(await sealFile(PNG, k, ORG), 'a.png', 'image/png', true).info.url!;
    return { good: await put(key), bad: await put(await generateKey()) };
  }

  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    toast.warning.mockReset();
    server = fakeFileServer();
    clearFileCache();
  });

  afterEach(() => {
    lockWorkspace();
    vi.restoreAllMocks();
  });

  it('puts the decrypted image into the Markdown and counts the ones left out', async () => {
    const { good, bad } = await images();
    const markdown = [
      `![a \\] b](${good} "title")`,
      `![same](${good})`,
      `![bad](${bad})`,
      `![else](https://example.com/x.png)`,
      `[a link](${good})`,
      '![waiting](pending-upload:id-1)',
    ].join('\n');

    expect(await inlineMarkdownImages(markdown)).toEqual({
      text: [
        `![a \\] b](${DATA_URL} "title")`,
        `![same](${DATA_URL})`,
        `![bad](${bad})`,
        `![else](https://example.com/x.png)`,
        `[a link](${good})`,
        '![waiting](pending-upload:id-1)',
      ].join('\n'),
      leftOut: 2,
    });
  });

  it('reads a long run of escaped marks in linear time', () => {
    signIn();
    const started = performance.now();
    expect(inlineMarkdownImages('\\![' + '\\!['.repeat(100_000))).toBeNull();
    expect(inlineMarkdownImages('!['.repeat(100_000))).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('puts the decrypted image into the HTML', async () => {
    const { good, bad } = await images();
    const result = await inlineHtmlImages(`<p>T</p><img src="${good}"><img src="${bad}">`);
    expect(result).toEqual({
      text: `<p>T</p><img src="${DATA_URL}"><img src="${bad}">`,
      leftOut: 1,
    });
  });

  it('leaves a plain workspace alone, also an image that waits for its upload', () => {
    signIn({ [ORG]: false });
    const url = server.put(PNG, 'a.png', 'image/png', false).info.url!;
    expect(inlineMarkdownImages(`![a](${url}) ![b](pending-upload:1)`)).toBeNull();
    expect(inlineHtmlImages(`<img src="${url}"><img src="pending-upload:1">`)).toBeNull();
  });

  describe('the saved file', () => {
    async function savedText(save: () => Promise<void>) {
      let blob: Blob | undefined;
      vi.spyOn(URL, 'createObjectURL').mockImplementation((value) => {
        blob = value as Blob;
        return 'blob:test';
      });
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      await save();
      return blob!.text();
    }

    it('holds the images of a Markdown export, and the member hears of a missing one', async () => {
      const { good, bad } = await images();
      const editor = {
        storage: { markdown: { getMarkdown: () => `![a](${good})\n![b](${bad})` } },
      };
      const { downloadAsMarkdown } = useMarkdownExport(() => editor as never);
      expect(await savedText(() => downloadAsMarkdown())).toBe(`![a](${DATA_URL})\n![b](${bad})`);
      expect(toast.warning).toHaveBeenCalledWith('1 image is not in the exported file.');
    });

    it('holds the images of an HTML copy, with no message when all are there', async () => {
      const { good } = await images();
      expect(await savedText(() => downloadHtml('a.html', `<img src="${good}">`))).toBe(
        `<img src="${DATA_URL}">`
      );
      expect(toast.warning).not.toHaveBeenCalled();
    });
  });
});
