import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import PdfNodeView from '../PdfNodeView.vue';
import { FileDownloadError } from '@/services/files.service';
import type * as FilesServiceModule from '@/services/files.service';
import { useAuthStore } from '@/stores/auth';
import { annotationEntryKey } from '@/components/annotations/useAnnotationSync';

// ---- PDF.js stand-in: the loader is the only module that touches PDF.js ----

const A4 = { width: 595, height: 842 };
const getPage = vi.fn();
const renderCalls: number[] = [];
const destroy = vi.fn(async () => {});
const openPdf = vi.fn();

function fakeDoc(numPages: number) {
  getPage.mockImplementation(async (pageNumber: number) => ({
    getViewport: ({ scale }: { scale: number }) => ({
      width: A4.width * scale,
      height: A4.height * scale,
    }),
    render: () => {
      renderCalls.push(pageNumber);
      return { promise: Promise.resolve(), cancel: vi.fn() };
    },
  }));
  return { numPages, getPage };
}

vi.mock('../pdfLoader', () => ({
  openPdf: (...args: unknown[]) => openPdf(...args),
  isRenderCancelled: () => false,
}));

const downloadFile = vi.fn();
const listFiles = vi.fn();
const uploadFile = vi.fn();
vi.mock('@/services/files.service', async (importOriginal) => {
  const actual = await importOriginal<typeof FilesServiceModule>();
  return {
    ...actual,
    filesService: {
      downloadFile: (...args: unknown[]) => downloadFile(...args),
      listFiles: (...args: unknown[]) => listFiles(...args),
      uploadFile: (...args: unknown[]) => uploadFile(...args),
    },
  };
});

vi.mock('vue-konva', () => ({ __esModule: true, default: { install: vi.fn() } }));
const konvaStubs = {
  'v-stage': { template: '<div class="v-stage"><slot /></div>', props: ['config'] },
  'v-layer': { template: '<div class="v-layer"><slot /></div>' },
  'v-line': { template: '<div class="v-line" />', props: ['config'] },
  'v-rect': { template: '<div class="v-rect" />', props: ['config'] },
  'v-ellipse': { template: '<div class="v-ellipse" />', props: ['config'] },
  'v-arrow': { template: '<div class="v-arrow" />', props: ['config'] },
  'v-text': { template: '<div class="v-text" />', props: ['config'] },
  'v-circle': { template: '<div class="v-circle" />', props: ['config'] },
  'v-group': { template: '<div class="v-group"><slot /></div>', props: ['config'] },
};

class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

// happy-dom does no layout: give the scroll window a size (column = one A4 width)
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => A4.width,
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 800,
  });
});
afterAll(() => {
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight;
});

beforeEach(() => {
  setActivePinia(createPinia());
  useAuthStore().currentOrganizationId = 'org1';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  getPage.mockReset();
  openPdf.mockReset();
  destroy.mockClear();
  downloadFile.mockReset();
  listFiles.mockReset();
  uploadFile.mockReset();
  renderCalls.length = 0;
  downloadFile.mockResolvedValue(new Blob(['%PDF-1.7']));
  listFiles.mockResolvedValue({ files: [] });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function mountView(
  attrs: Record<string, unknown>,
  options: { isEditable?: boolean; ydoc?: Y.Doc | null } = {}
) {
  const updateAttributes = vi.fn();
  const wrapper = mount(PdfNodeView, {
    props: {
      node: { attrs },
      updateAttributes,
      editor: { isEditable: options.isEditable ?? false },
      extension: { options: { ydoc: options.ydoc ?? null } },
    },
    global: { stubs: { ...konvaStubs, NodeViewWrapper: { template: '<div><slot /></div>' } } },
  });
  return { wrapper, updateAttributes };
}

const FILE = { fileId: 'file-1', fileName: 'Lease.pdf' };

function readyWith(numPages: number) {
  openPdf.mockResolvedValue({ doc: fakeDoc(numPages), destroy });
}

const storedRect = {
  id: 'a1',
  type: 'rectangle',
  x: 0.1,
  y: 0.1,
  width: 0.5,
  height: 0.25,
  fill: '#000000',
  stroke: '#000000',
  strokeWidth: 0.004,
  opacity: 1,
  createdBy: 'u',
  createdAt: '2026-11-29T00:00:00.000Z',
  v: 2,
};

describe('PdfNodeView', () => {
  it('downloads the file through the files API and renders it', async () => {
    readyWith(3);
    const { wrapper } = mountView(FILE);
    await flushPromises();

    expect(downloadFile).toHaveBeenCalledWith('org1', 'file-1');
    expect(wrapper.text()).toContain('Lease.pdf');
    expect(wrapper.text()).toContain('of 3');
    expect(wrapper.findAll('.pdf-slot')).toHaveLength(3);
  });

  it('opens a 200-page PDF without rendering every page', async () => {
    readyWith(200);
    const { wrapper } = mountView(FILE);
    await flushPromises();

    expect(wrapper.findAll('.pdf-slot')).toHaveLength(200);
    const rendered = wrapper.findAll('.pdf-page');
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered.length).toBeLessThanOrEqual(3);
    expect(new Set(renderCalls).size).toBeLessThanOrEqual(3);
    // Page 1 for the size, then only the rendered pages
    expect(getPage.mock.calls.length).toBeLessThan(10);
  });

  it('renders the pages around the target after a jump', async () => {
    readyWith(200);
    const { wrapper } = mountView(FILE);
    await flushPromises();

    const input = wrapper.find('.pdf-page-input');
    await input.setValue('150');
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();

    const pages = wrapper.findAll('.pdf-page').map((p) => Number(p.attributes('data-page')));
    expect(pages).toContain(150);
    expect(pages).not.toContain(1);
    expect(pages.length).toBeLessThanOrEqual(3);
  });

  it('refuses a page number that is not in the document', async () => {
    readyWith(10);
    const { wrapper } = mountView(FILE);
    await flushPromises();
    const input = wrapper.find('.pdf-page-input');
    await input.setValue('11');
    await input.trigger('keydown', { key: 'Enter' });
    expect(input.attributes('aria-invalid')).toBe('true');
  });

  it('shows annotations from another client on the right page, aligned at every zoom', async () => {
    readyWith(5);
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    docA.on('update', (u: Uint8Array) => Y.applyUpdate(docB, u));

    const { wrapper } = mountView(FILE, { ydoc: docB });
    await flushPromises();
    expect(wrapper.findAll('.v-rect')).toHaveLength(0);

    // Client A draws on page 1
    docA
      .getMap('annotations')
      .set(annotationEntryKey('file-1:1', 'a1'), JSON.stringify(storedRect));
    await flushPromises();

    const rect = () => wrapper.findComponent('.v-rect').props('config') as Record<string, number>;
    expect(wrapper.findAll('.v-rect')).toHaveLength(1);
    expect(wrapper.find('[data-page="1"] .v-rect').exists()).toBe(true);

    // At zoom 1 the page is one A4 width wide: 595 x 842 CSS px
    expect(rect().x).toBeCloseTo(59.5);
    expect(rect().width).toBeCloseTo(297.5);
    expect(rect().height).toBeCloseTo(210.5);

    const zoomIn = wrapper.find('[aria-label="Zoom in"]');
    await zoomIn.trigger('click'); // 125%
    await zoomIn.trigger('click'); // 150%
    await flushPromises();
    expect(rect().x).toBeCloseTo(59.5 * 1.5);
    expect(rect().width).toBeCloseTo(297.5 * 1.5);
    expect(rect().height).toBeCloseTo(210.5 * 1.5);
    expect(rect().strokeWidth).toBeCloseTo(0.004 * 595 * 1.5);
  });

  it('frees the PDF when the block goes away', async () => {
    readyWith(2);
    const { wrapper } = mountView(FILE);
    await flushPromises();
    wrapper.unmount();
    await flushPromises();
    expect(destroy).toHaveBeenCalled();
  });

  it.each([
    [403, 'You do not have access to this PDF.'],
    [401, 'You do not have access to this PDF.'],
    [404, 'This PDF was deleted.'],
    [500, 'The PDF did not load.'],
  ])('shows the right state when the download fails with %s', async (status, message) => {
    downloadFile.mockRejectedValue(new FileDownloadError(status));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { wrapper } = mountView(FILE);
    await flushPromises();
    expect(wrapper.text()).toContain(message);
    expect(openPdf).not.toHaveBeenCalled();
  });

  it('says so when the file is not a valid PDF', async () => {
    openPdf.mockRejectedValue(Object.assign(new Error('bad'), { name: 'InvalidPDFException' }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { wrapper } = mountView(FILE);
    await flushPromises();
    expect(wrapper.text()).toContain('This file cannot be opened as a PDF.');
  });

  it('shows no access without an organisation (share-link reader)', async () => {
    useAuthStore().currentOrganizationId = null;
    const { wrapper } = mountView(FILE);
    await flushPromises();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('You do not have access to this PDF.');
  });

  it('ignores node attrs that fail the schema', async () => {
    const { wrapper } = mountView({ fileId: 42, fileName: null });
    await flushPromises();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('No PDF chosen yet.');
  });

  describe('editing', () => {
    it('lets an editor upload a PDF and stores only its id and name', async () => {
      uploadFile.mockResolvedValue({ file: { id: 'file-9', originalName: 'Plan.pdf' } });
      const { wrapper, updateAttributes } = mountView(
        { fileId: null, fileName: null },
        { isEditable: true }
      );
      await flushPromises();

      const input = wrapper.find('[data-testid="pdf-upload-input"]');
      const file = new File(['%PDF-1.7'], 'Plan.pdf', { type: 'application/pdf' });
      Object.defineProperty(input.element, 'files', { value: [file] });
      await input.trigger('change');
      await flushPromises();

      expect(uploadFile).toHaveBeenCalledWith('org1', file);
      expect(updateAttributes).toHaveBeenCalledWith({ fileId: 'file-9', fileName: 'Plan.pdf' });
    });

    it('refuses a file that is not a PDF before uploading', async () => {
      const { wrapper } = mountView({ fileId: null, fileName: null }, { isEditable: true });
      await flushPromises();
      const input = wrapper.find('[data-testid="pdf-upload-input"]');
      const file = new File(['hi'], 'notes.txt', { type: 'text/plain' });
      Object.defineProperty(input.element, 'files', { value: [file] });
      await input.trigger('change');
      await flushPromises();
      expect(uploadFile).not.toHaveBeenCalled();
      expect(wrapper.text()).toContain('That file is not a PDF.');
    });

    it('lists only PDFs from the organisation files to pick from', async () => {
      listFiles.mockResolvedValue({
        files: [
          { id: 'f1', originalName: 'Report.pdf', mimeType: 'application/pdf' },
          { id: 'f2', originalName: 'Photo.png', mimeType: 'image/png' },
        ],
      });
      const { wrapper, updateAttributes } = mountView(
        { fileId: null, fileName: null },
        { isEditable: true }
      );
      await flushPromises();
      const options = wrapper.findAll('option').map((o) => o.text());
      expect(options).toContain('Report.pdf');
      expect(options).not.toContain('Photo.png');

      await wrapper.find('select').setValue('f1');
      await wrapper
        .findAll('button')
        .find((b) => b.text() === 'Use file')!
        .trigger('click');
      expect(updateAttributes).toHaveBeenCalledWith({ fileId: 'f1', fileName: 'Report.pdf' });
    });

    it('hides annotate for readers and shows it for editors', async () => {
      readyWith(1);
      const reader = mountView(FILE).wrapper;
      await flushPromises();
      expect(reader.find('[data-testid="pdf-annotate"]').exists()).toBe(false);

      const editor = mountView(FILE, { isEditable: true }).wrapper;
      await flushPromises();
      await editor.find('[data-testid="pdf-annotate"]').trigger('click');
      expect(editor.find('.pdf-annotation-bar').exists()).toBe(true);
      expect(editor.find('.annotation-layer').exists()).toBe(true);
    });
  });
});
