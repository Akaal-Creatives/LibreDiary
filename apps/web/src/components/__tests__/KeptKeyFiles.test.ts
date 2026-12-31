/**
 * Files of a workspace whose encryption was turned off (the key shares are kept), and how a
 * file view recovers. Real encryption; only the requests are replaced.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { defineComponent, h, ref, type Component } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { sealFile } from '@librediary/shared/crypto';
import PageCoverImage from '../PageCoverImage.vue';
import WorkspaceImage from '../WorkspaceImage.vue';
import { CellRenderer } from '../database/cells';
import ImageNodeView from '../annotations/ImageNodeView.vue';
import PdfStateMessage from '../editor/extensions/pdf/PdfStateMessage.vue';
import { usePdfDocument } from '../editor/extensions/pdf/usePdfDocument';
import { useUnlockPrompt } from '@/composables/useUnlockPrompt';
import { ApiError } from '@/services/api';
import { encryptionService } from '@/services/encryption.service';
import { FileDownloadError } from '@/services/files.service';
import { clearFileCache } from '@/services/secure-files';
import {
  fakeFileServer,
  lockWorkspace,
  oldEnvelope,
  ORG,
  PDF,
  PNG,
  signIn,
  TURNED_OFF,
  unlockWith,
} from '@/test/encrypted-workspace';

const openPdf = vi.hoisted(() => vi.fn());
vi.mock('../editor/extensions/pdf/pdfLoader', () => ({ openPdf }));
vi.mock('vue-konva', () => ({ __esModule: true, default: { install: vi.fn() } }));
const toast = vi.hoisted(() => ({
  error: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
}));
vi.mock('@/composables/useToast', () => ({ useToast: () => toast }));

const NO_KEY_TEXT = 'You do not hold the key that opens this file.';
const blobs = new Map<string, Blob>();
/** Every blob that got a URL, also after the URL was revoked (a download). */
const made: Blob[] = [];
const bytesAt = async (url: string) => new Uint8Array(await blobs.get(url)!.arrayBuffer());

describe('files after encryption was turned off', () => {
  let server: ReturnType<typeof fakeFileServer>;
  const open: VueWrapper[] = [];

  function show(component: Component, props: Record<string, unknown>) {
    const wrapper = mount(component, { props, attachTo: document.body });
    open.push(wrapper);
    return wrapper;
  }

  const nodeProps = (src: string) => ({
    node: { attrs: { src, alt: 'Photo' } },
    updateAttributes: vi.fn(),
    editor: { isEditable: true },
    extension: { options: { ydoc: null } },
  });

  /** Each place that shows an image by its URL, and the URL that it draws. */
  const imageViews: [string, (url: string) => VueWrapper, (w: VueWrapper) => string | undefined][] =
    [
      [
        'an image in a page',
        (url) => show(ImageNodeView, nodeProps(url)),
        (w) => (w.find('img').exists() ? w.find('img').attributes('src') : undefined),
      ],
      [
        'a cover',
        (url) => show(PageCoverImage, { pageId: 'p', orgId: ORG, coverUrl: url }),
        (w) =>
          w.find('.cover-image').exists()
            ? /url\("?([^")]*)"?\)/.exec(w.find('.cover-image').attributes('style')!)?.[1]
            : undefined,
      ],
      [
        'a gallery card',
        (url) => show(WorkspaceImage, { src: url, alt: 'Photo' }),
        (w) => (w.find('img').exists() ? w.find('img').attributes('src') : undefined),
      ],
    ];

  function showPdf(fileId: string) {
    return show(
      defineComponent({
        setup() {
          const pdf = usePdfDocument(ref(fileId), ref(ORG));
          return () => h(PdfStateMessage, { status: pdf.status.value });
        },
      }),
      {}
    );
  }

  const cellProps = (id: string, url: string) => ({
    type: 'FILES',
    value: [{ id, name: 'a.pdf', url, mimeType: 'application/pdf', size: 10 }],
    config: null,
  });

  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.values(toast).forEach((mock) => mock.mockReset());
    openPdf.mockReset().mockResolvedValue({
      doc: { numPages: 1, getPage: async () => ({ getViewport: () => ({ width: 1, height: 1 }) }) },
      destroy: async () => undefined,
    });
    server = fakeFileServer();
    clearFileCache();
    blobs.clear();
    made.length = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      const url = `blob:${blobs.size + 1}`;
      blobs.set(url, blob as Blob);
      made.push(blob as Blob);
      return url;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => void blobs.delete(url));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  });

  afterEach(() => {
    open.splice(0).forEach((wrapper) => wrapper.unmount());
    useUnlockPrompt().open.value = false;
    lockWorkspace();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const sealed = async (key: Uint8Array, bytes = PNG, name = 'a.png', type = 'image/png') =>
    server.put(await sealFile(bytes, key, ORG), name, type, true).info;

  describe.each(imageViews)('%s', (_name, view, drawn) => {
    it('opens with the kept key', async () => {
      signIn({ [ORG]: TURNED_OFF });
      const { url } = await sealed(await unlockWith());
      const wrapper = view(url!);
      await vi.waitFor(() => expect(drawn(wrapper)).toMatch(/^blob:/));
      expect(await bytesAt(drawn(wrapper)!)).toEqual(PNG);
    });

    it('opens an old plain file, also while locked', async () => {
      signIn({ [ORG]: TURNED_OFF });
      const wrapper = view(server.put(PNG, 'a.png', 'image/png', false).info.url!);
      await vi.waitFor(() => expect(drawn(wrapper)).toMatch(/^blob:/));
      expect(await bytesAt(drawn(wrapper)!)).toEqual(PNG);
    });

    it('shows no ciphertext while locked, offers to unlock, and then opens', async () => {
      signIn({ [ORG]: TURNED_OFF });
      const key = await unlockWith();
      const { url } = await sealed(key);
      lockWorkspace();
      const wrapper = view(url!);
      await vi.waitFor(() =>
        expect(wrapper.find('[data-testid="file-unlock"]').exists()).toBe(true)
      );
      expect(drawn(wrapper)).toBeUndefined();
      expect(wrapper.html()).not.toContain(url!);

      await wrapper.find('[data-testid="file-unlock"]').trigger('click');
      expect(useUnlockPrompt().open.value).toBe(true);

      await unlockWith(key);
      await vi.waitFor(() => expect(drawn(wrapper)).toMatch(/^blob:/));
    });

    it('asks for nothing extra in a workspace that was never encrypted', async () => {
      signIn({ [ORG]: false });
      const { url } = server.put(PNG, 'a.png', 'image/png', false).info;
      const wrapper = view(url!);
      await flushPromises();
      expect(drawn(wrapper)).toBe(url);
      expect(server.downloadUpload).not.toHaveBeenCalled();
    });
  });

  it('tells an unlocked member without the key so, and offers no unlock', async () => {
    signIn({ [ORG]: TURNED_OFF });
    const { url } = await sealed(await unlockWith());
    lockWorkspace();
    await unlockWith();
    vi.mocked(encryptionService.getWorkspaceKeyShare).mockRejectedValue(
      new ApiError('KEY_SHARE_NOT_FOUND', 'none')
    );
    const wrapper = show(ImageNodeView, nodeProps(url!));
    await vi.waitFor(() => expect(wrapper.text()).toContain(NO_KEY_TEXT));
    expect(wrapper.find('[data-testid="file-unlock"]').exists()).toBe(false);
  });

  it('gives a PDF to the reader decrypted, and offers to unlock while locked', async () => {
    signIn({ [ORG]: TURNED_OFF });
    const key = await unlockWith();
    const { id } = await sealed(key, PDF, 'a.pdf', 'application/pdf');
    lockWorkspace();
    const wrapper = showPdf(id);
    await vi.waitFor(() => expect(wrapper.find('[data-testid="file-unlock"]').exists()).toBe(true));
    expect(openPdf).not.toHaveBeenCalled();

    await unlockWith(key);
    await vi.waitFor(() => expect(openPdf).toHaveBeenCalled());
    expect(new Uint8Array(openPdf.mock.calls[0]![0])).toEqual(PDF);
  });

  it.each(['new', 'old'])('saves a cell file in the %s form decrypted', async (form) => {
    signIn({ [ORG]: TURNED_OFF });
    const key = await unlockWith();
    const bytes = form === 'new' ? await sealFile(PDF, key, ORG) : await oldEnvelope(PDF, key);
    const { info } = server.put(bytes, 'a.pdf', 'application/pdf', form === 'new');
    const wrapper = show(CellRenderer, cellProps(info.id, info.url!));
    expect(wrapper.find('a.file-pill').exists()).toBe(false);
    await wrapper.find('button.file-pill').trigger('click');
    await vi.waitFor(() => expect(made).toHaveLength(1));
    expect(new Uint8Array(await made[0]!.arrayBuffer())).toEqual(PDF);
  });

  it('asks to unlock for a cell file while locked, and saves no ciphertext', async () => {
    signIn({ [ORG]: TURNED_OFF });
    const info = await sealed(await unlockWith(), PDF, 'a.pdf', 'application/pdf');
    lockWorkspace();
    const wrapper = show(CellRenderer, cellProps(info.id, info.url!));
    await wrapper.find('button.file-pill').trigger('click');
    await vi.waitFor(() => expect(useUnlockPrompt().open.value).toBe(true));
    expect(made).toEqual([]);
  });

  describe('recovery', () => {
    it('opens an image again when the network is back', async () => {
      signIn();
      const { url } = await sealed(await unlockWith());
      server.downloadUpload.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const wrapper = show(ImageNodeView, nodeProps(url!));
      await vi.waitFor(() => expect(wrapper.text()).toContain('This file is not available.'));

      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(wrapper.find('img').exists()).toBe(true));
    });

    it('asks again for no file that shows, is broken or is gone from the page', async () => {
      signIn();
      const key = await unlockWith();
      const good = show(ImageNodeView, nodeProps((await sealed(key)).url!));
      const damaged = await sealFile(PNG, key, ORG);
      damaged[damaged.length - 1]! ^= 1;
      const broken = show(
        ImageNodeView,
        nodeProps(server.put(damaged, 'b.png', 'image/png', true).info.url!)
      );
      await vi.waitFor(() => {
        expect(good.find('img').exists()).toBe(true);
        expect(broken.text()).toContain('This file cannot be decrypted.');
      });
      server.downloadUpload.mockRejectedValueOnce(new FileDownloadError(500));
      const gone = mount(ImageNodeView, { props: nodeProps((await sealed(key)).url!) as never });
      await vi.waitFor(() => expect(gone.text()).toContain('This file is not available.'));
      gone.unmount();
      server.downloadUpload.mockClear();
      window.dispatchEvent(new Event('online'));
      await flushPromises();
      expect(server.downloadUpload).not.toHaveBeenCalled();
    });
  });

  it('measures a decrypted image again after each resize, for its annotations', async () => {
    const observed: Element[] = [];
    const disconnect = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = (element: Element) => observed.push(element);
        disconnect = disconnect;
      }
    );
    signIn();
    const key = await unlockWith();
    const wrapper = show(ImageNodeView, nodeProps((await sealed(key)).url!));
    expect(wrapper.find('img').exists()).toBe(false);
    await vi.waitFor(() => expect(wrapper.find('img').exists()).toBe(true));
    await flushPromises();
    expect(observed).toEqual([wrapper.find('img').element]);

    // A lock takes the image away; the unlock draws a new element
    lockWorkspace();
    await vi.waitFor(() => expect(wrapper.find('img').exists()).toBe(false));
    expect(disconnect).toHaveBeenCalled();
    await unlockWith(key);
    await vi.waitFor(() => expect(wrapper.find('img').exists()).toBe(true));
    await flushPromises();
    expect(observed[1]).toBe(wrapper.find('img').element);
  });
});
