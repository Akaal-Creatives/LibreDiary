/**
 * LD-23.1 (GitHub #379): every place that uploads or shows a file, against real encryption.
 * Only the requests are replaced: the server keeps the bytes it gets (test/encrypted-workspace).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { defineComponent, h, ref, type Component } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { Editor, EditorContent } from '@tiptap/vue-3';
import StarterKit from '@tiptap/starter-kit';
import { isSealedFile } from '@librediary/shared/utils';
import { generateKey, sealFile } from '@librediary/shared/crypto';
import PageCoverImage from '../PageCoverImage.vue';
import WorkspaceImage from '../WorkspaceImage.vue';
import { CellEditor, CellRenderer } from '../database/cells';
import PdfFilePicker from '../editor/extensions/pdf/PdfFilePicker.vue';
import { ImageUploadExtension } from '../editor/extensions/ImageUploadExtension';
import { usePdfDocument } from '../editor/extensions/pdf/usePdfDocument';
import { closeLocalDb } from '@/services/local-db';
import { listUploads } from '@/services/upload-offline';
import { clearFileCache, resetUploadLimit } from '@/services/secure-files';
import { filesService } from '@/services/files.service';
import { usePagesStore } from '@/stores/pages';
import { useUploadsStore } from '@/stores/uploads';
import {
  fakeFileServer,
  fileOf,
  lockWorkspace,
  oldEnvelope,
  ORG,
  PDF,
  PNG,
  signIn,
  unlockWith,
  USER,
} from '@/test/encrypted-workspace';

const openPdf = vi.hoisted(() => vi.fn());
vi.mock('../editor/extensions/pdf/pdfLoader', () => ({ openPdf }));
vi.mock('vue-konva', () => ({ __esModule: true, default: { install: vi.fn() } }));

const toast = vi.hoisted(() => ({ error: vi.fn(), warning: vi.fn(), success: vi.fn() }));
vi.mock('@/composables/useToast', () => ({ useToast: () => toast }));

const LOCKED_TEXT = 'Unlock the workspace to see this file.';
const BROKEN_TEXT = 'This file cannot be decrypted.';

/** The bytes behind each blob URL that is alive. */
const blobs = new Map<string, Blob>();
const bytesAt = async (url: string) => new Uint8Array(await blobs.get(url)!.arrayBuffer());

async function choose(wrapper: VueWrapper, file: File) {
  // A cell shows its input one tick after it mounts
  await flushPromises();
  const input = wrapper.find('input[type="file"]');
  Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
  await input.trigger('change');
}

describe('files of a workspace', () => {
  let server: ReturnType<typeof fakeFileServer>;
  const open: { unmount: () => void }[] = [];

  function show(component: Component, props: Record<string, unknown>) {
    const wrapper = mount(component, { props, attachTo: document.body });
    open.push(wrapper);
    return wrapper;
  }

  function showEditor(content = '<p>Hello</p>') {
    const editor = new Editor({
      extensions: [StarterKit, ImageUploadExtension.configure({ orgId: ORG })],
      content,
    });
    const wrapper = show(defineComponent({ setup: () => () => h(EditorContent, { editor }) }), {});
    open.push({ unmount: () => editor.destroy() });
    const upload = (file: File) =>
      (editor.commands as unknown as { uploadImage: (f: File) => boolean }).uploadImage(file);
    return { editor, wrapper, upload };
  }

  function showPdf(fileId: string) {
    let result!: ReturnType<typeof usePdfDocument>;
    show(
      defineComponent({
        setup() {
          result = usePdfDocument(ref(fileId), ref(ORG));
          return () => null;
        },
      }),
      {}
    );
    return result;
  }

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('indexedDB', new IDBFactory());
    setActivePinia(createPinia());
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let count = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      const url = `blob:test/${++count}`;
      blobs.set(url, blob as Blob);
      return url;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => void blobs.delete(url));
    openPdf.mockReset().mockImplementation(async () => ({
      doc: { numPages: 1, getPage: async () => ({ getViewport: () => ({ width: 1, height: 1 }) }) },
      destroy: async () => undefined,
    }));
    Object.values(toast).forEach((mock) => mock.mockReset());
    server = fakeFileServer();
    vi.spyOn(filesService, 'listFiles').mockResolvedValue({ files: [] });
    resetUploadLimit();
    clearFileCache();
  });

  afterEach(async () => {
    open.splice(0).forEach((item) => item.unmount());
    useUploadsStore().reset();
    lockWorkspace();
    await closeLocalDb();
    blobs.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** The places that upload a file which must be encrypted. */
  const sites: [string, Uint8Array, (file: File) => Promise<void>][] = [
    ['an image in the editor', PNG, async (file) => void showEditor().upload(file)],
    [
      'an offline image',
      PNG,
      async (file) => {
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        await useUploadsStore().queueImage(file, ORG, null);
        online.mockReturnValue(true);
        await useUploadsStore().sync();
      },
    ],
    [
      'a page cover',
      PNG,
      async (file) => {
        usePagesStore().updatePageData = vi.fn();
        await choose(show(PageCoverImage, { coverUrl: null, pageId: 'p', orgId: ORG }), file);
      },
    ],
    [
      'a PDF',
      PDF,
      async (file) => choose(show(PdfFilePicker, { orgId: ORG, canCancel: false }), file),
    ],
    [
      'a database cell file',
      PDF,
      async (file) => choose(show(CellEditor, { value: [], type: 'FILES' }), file),
    ],
  ];

  describe.each(sites)('upload of %s', (_name, bytes, upload) => {
    const file = () =>
      bytes === PDF ? fileOf(PDF, 'a.pdf', 'application/pdf') : fileOf(PNG, 'a.png');

    it('sends ciphertext in an encrypted workspace', async () => {
      signIn();
      const key = await unlockWith();
      await upload(file());
      await vi.waitFor(() => expect(server.stored).toHaveLength(1));

      const [stored] = server.stored;
      expect(isSealedFile(stored!.bytes)).toBe(true);
      expect(stored!.bytes.slice(0, 4)).not.toEqual(bytes.slice(0, 4));
      expect(stored!.info.encrypted).toBe(true);
      const { openFile } = await import('@librediary/shared/crypto');
      expect(await openFile(stored!.bytes, key, ORG)).toEqual(bytes);
    });

    it('sends the plain bytes in a plain workspace', async () => {
      signIn({ [ORG]: false });
      await upload(file());
      await vi.waitFor(() => expect(server.stored).toHaveLength(1));
      expect(server.stored[0]!.bytes).toEqual(bytes);
      expect(server.stored[0]!.info.encrypted).toBe(false);
    });

    it('sends nothing while the workspace is locked', async () => {
      signIn();
      await upload(file()).catch((error: unknown) =>
        expect((error as Error).name).toBe('WorkspaceLockedError')
      );
      await flushPromises();
      expect(server.uploadFile).not.toHaveBeenCalled();
      expect(server.getLimits).not.toHaveBeenCalled();
      expect(await listUploads(USER)).toEqual([]);
    });
  });

  it.each([
    ['an image', async () => void showEditor().upload(fileOf(PNG))],
    [
      'a cover',
      () => choose(show(PageCoverImage, { coverUrl: null, pageId: 'p', orgId: ORG }), fileOf(PNG)),
    ],
    ['a cell file', () => choose(show(CellEditor, { value: [], type: 'FILES' }), fileOf(PNG))],
  ])('tells the member why %s was not added to a locked workspace', async (_name, upload) => {
    signIn();
    await upload();
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Unlock the workspace, then add the file again.')
    );
  });

  it('keeps the size of the original file in a cell', async () => {
    signIn();
    await unlockWith();
    const wrapper = show(CellEditor, { value: [], type: 'FILES' });
    await choose(wrapper, fileOf(PDF, 'a.pdf', 'application/pdf'));
    await vi.waitFor(() => expect(wrapper.emitted('save')).toHaveLength(1));
    expect(wrapper.emitted('save')![0]![0]).toEqual([
      expect.objectContaining({ id: 'file-1', size: PDF.length }),
    ]);
  });

  /** Put a file on the server: sealed with a key, or as it is. */
  async function store(bytes: Uint8Array, key: Uint8Array | null, name = 'a.png') {
    const type = name.endsWith('.pdf') ? 'application/pdf' : 'image/png';
    const data = key ? await sealFile(bytes, key, ORG) : bytes;
    return server.put(data, name, type, key !== null).info;
  }

  describe('images', () => {
    /** The two places that show an image by its URL, and where the URL and the text are. */
    const views: [string, (url: string) => { src: () => string | null; text: () => string }][] = [
      [
        'the editor',
        (url) => {
          const { wrapper } = showEditor(`<img src="${url}">`);
          return {
            src: () => wrapper.find('img').element?.getAttribute('src') ?? null,
            text: () => wrapper.text(),
          };
        },
      ],
      [
        'the page cover',
        (url) => {
          const wrapper = show(PageCoverImage, { coverUrl: url, pageId: 'p', orgId: ORG });
          return {
            src: () => {
              const cover = wrapper.find('.cover-image');
              if (!cover.exists()) return null;
              return /url\("?([^")]+)"?\)/.exec(cover.attributes('style')!)![1]!;
            },
            text: () => wrapper.text(),
          };
        },
      ],
    ];

    describe.each(views)('in %s', (_name, view) => {
      function srcOf(shown: { src: () => string | null }) {
        try {
          return shown.src();
        } catch {
          // No image element yet
          return null;
        }
      }

      it('shows the decrypted image and never the stored URL', async () => {
        signIn();
        const { url } = await store(PNG, await unlockWith());
        const shown = view(url!);
        expect(srcOf(shown)).toBeNull();
        await vi.waitFor(() => expect(srcOf(shown)).toMatch(/^blob:/));
        expect(await bytesAt(srcOf(shown)!)).toEqual(PNG);
      });

      it('shows a broken file, not ciphertext, with another key', async () => {
        signIn();
        const { url } = await store(PNG, await generateKey());
        await unlockWith();
        const shown = view(url!);
        await vi.waitFor(() => expect(shown.text()).toContain(BROKEN_TEXT));
        expect(srcOf(shown)).toBeNull();
        expect(blobs.size).toBe(0);
      });

      it('still shows a readable image from before the encryption', async () => {
        signIn();
        await unlockWith();
        const { url } = await store(PNG, null);
        const shown = view(url!);
        await vi.waitFor(() => expect(srcOf(shown)).toMatch(/^blob:/));
        expect(await bytesAt(srcOf(shown)!)).toEqual(PNG);
      });

      it('takes the image away at a lock and brings it back at an unlock', async () => {
        signIn();
        const key = await unlockWith();
        const { url } = await store(PNG, key);
        const shown = view(url!);
        await vi.waitFor(() => expect(srcOf(shown)).toMatch(/^blob:/));

        lockWorkspace();
        await vi.waitFor(() => expect(shown.text()).toContain(LOCKED_TEXT));
        expect(blobs.size).toBe(0);

        await unlockWith(key);
        await vi.waitFor(() => expect(srcOf(shown)).toMatch(/^blob:/));
      });

      it('revokes the blob URL when it goes away', async () => {
        signIn();
        const { url } = await store(PNG, await unlockWith());
        const shown = view(url!);
        await vi.waitFor(() => expect(srcOf(shown)).toMatch(/^blob:/));
        open.splice(0).forEach((item) => item.unmount());
        expect(blobs.size).toBe(0);
      });

      it('uses the stored URL itself in a plain workspace, with no request', async () => {
        signIn({ [ORG]: false });
        const { url } = await store(PNG, null);
        const shown = view(url!);
        await flushPromises();
        expect(srcOf(shown)).toBe(url);
        expect(server.downloadUpload).not.toHaveBeenCalled();
      });

      it('uses the URL of another site itself', async () => {
        signIn();
        const shown = view('https://example.com/a.png');
        await flushPromises();
        expect(srcOf(shown)).toBe('https://example.com/a.png');
      });
    });

    it('keeps the server URL in the content of the page', async () => {
      signIn();
      await unlockWith();
      const { editor, upload, wrapper } = showEditor();
      upload(fileOf(PNG));
      await vi.waitFor(() => expect(wrapper.find('img').attributes('src')).toMatch(/^blob:/));
      expect(editor.getHTML()).toContain(`src="${server.stored[0]!.info.url}"`);
      expect(editor.getHTML()).not.toContain('blob:');
    });

    it('shows a gallery cover decrypted, and reports one that does not open', async () => {
      signIn();
      const good = await store(PNG, await unlockWith());
      const bad = await store(PNG, await generateKey());
      const shown = show(WorkspaceImage, { src: good.url, alt: 'a' });
      await vi.waitFor(() => expect(shown.find('img').attributes('src')).toMatch(/^blob:/));
      const broken = show(WorkspaceImage, { src: bad.url, alt: 'b' });
      await vi.waitFor(() => expect(broken.emitted('error')).toHaveLength(1));
      expect(broken.find('img').exists()).toBe(false);
    });
  });

  describe('a PDF', () => {
    it('opens from the decrypted bytes', async () => {
      signIn();
      const { id } = await store(PDF, await unlockWith(), 'a.pdf');
      const { status } = showPdf(id);
      await vi.waitFor(() => expect(status.value).toBe('ready'));
      expect(new Uint8Array(openPdf.mock.calls[0]![0] as ArrayBuffer)).toEqual(PDF);
    });

    it('is broken with another key, and PDF.js gets no ciphertext', async () => {
      signIn();
      const { id } = await store(PDF, await generateKey(), 'a.pdf');
      await unlockWith();
      const { status } = showPdf(id);
      await vi.waitFor(() => expect(status.value).toBe('broken'));
      expect(openPdf).not.toHaveBeenCalled();
    });

    it('goes away at a lock and comes back at an unlock', async () => {
      signIn();
      const key = await unlockWith();
      const { id } = await store(PDF, key, 'a.pdf');
      const { status, doc } = showPdf(id);
      await vi.waitFor(() => expect(status.value).toBe('ready'));
      lockWorkspace();
      await vi.waitFor(() => expect(status.value).toBe('locked'));
      expect(doc.value).toBeNull();
      await unlockWith(key);
      await vi.waitFor(() => expect(status.value).toBe('ready'));
    });

    it('opens as before in a plain workspace', async () => {
      signIn({ [ORG]: false });
      const { id } = await store(PDF, null, 'a.pdf');
      const { status } = showPdf(id);
      await vi.waitFor(() => expect(status.value).toBe('ready'));
      expect(new Uint8Array(openPdf.mock.calls[0]![0] as ArrayBuffer)).toEqual(PDF);
    });
  });

  describe('a database cell file', () => {
    function showCell(info: { id: string; url: string | null }) {
      const item = { id: info.id, name: 'plan.pdf', url: info.url, mimeType: 'application/pdf' };
      return show(CellRenderer, { value: [{ ...item, size: PDF.length }], type: 'FILES' });
    }

    /** Click the file and return the bytes and the name that the browser saves. */
    async function save(wrapper: VueWrapper) {
      const saved: { name: string; blob: Blob }[] = [];
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
        this: HTMLAnchorElement
      ) {
        saved.push({ name: this.download, blob: blobs.get(this.href)! });
      });
      await wrapper.find('.file-pill').trigger('click');
      await vi.waitFor(() =>
        expect(saved.length + toast.error.mock.calls.length).toBeGreaterThan(0)
      );
      return Promise.all(
        saved.map(async ({ name, blob }) => ({
          name,
          bytes: new Uint8Array(await blob.arrayBuffer()),
        }))
      );
    }

    it('saves the decrypted file, with no link to the ciphertext', async () => {
      signIn();
      const wrapper = showCell(await store(PDF, await unlockWith(), 'a.pdf'));
      expect(wrapper.find('a').exists()).toBe(false);
      expect(await save(wrapper)).toEqual([{ name: 'plan.pdf', bytes: PDF }]);
    });

    it('saves a file that an earlier release encrypted', async () => {
      signIn();
      const key = await unlockWith();
      const old = await oldEnvelope(PDF, key);
      const wrapper = showCell(server.put(old, 'a.pdf', 'application/pdf', false).info);
      expect(await save(wrapper)).toEqual([{ name: 'plan.pdf', bytes: PDF }]);
    });

    it('saves nothing with another key and says why', async () => {
      signIn();
      const info = await store(PDF, await generateKey(), 'a.pdf');
      await unlockWith();
      expect(await save(showCell(info))).toEqual([]);
      expect(toast.error).toHaveBeenCalledWith(BROKEN_TEXT);
    });

    it('is the same link as before in a plain workspace', async () => {
      signIn({ [ORG]: false });
      const info = await store(PDF, null, 'a.pdf');
      const link = showCell(info).find('a.file-pill');
      expect(link.attributes()).toMatchObject({
        href: info.url,
        target: '_blank',
        rel: 'noopener',
      });
    });
  });

  it('writes no decrypted byte to IndexedDB or to the service worker cache', async () => {
    const put = vi.fn();
    vi.stubGlobal('caches', { open: async () => ({ put, add: put, addAll: put }) });
    signIn();
    const key = await unlockWith();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { upload, wrapper } = showEditor(`<p>Text</p><img src="${(await store(PNG, key)).url}">`);
    upload(fileOf(PNG));
    await vi.waitFor(async () => expect(await listUploads(USER)).toHaveLength(1));
    await vi.waitFor(() => expect(wrapper.findAll('img')).toHaveLength(2));

    const [entry] = await listUploads(USER);
    expect(isSealedFile(entry!.data)).toBe(true);
    expect(put).not.toHaveBeenCalled();
  });
});
