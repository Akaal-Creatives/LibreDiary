import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ApiError } from '@/services/api';

const { importFromNotion } = vi.hoisted(() => ({ importFromNotion: vi.fn() }));
vi.mock('@/stores/templates', () => ({ useTemplatesStore: () => ({ importFromNotion }) }));

import NotionImportPanel from '../NotionImportPanel.vue';

function zipFile(size = 10) {
  const file = new File([new Uint8Array(Math.min(size, 10))], 'Export-1.zip', {
    type: 'application/zip',
  });
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

async function pick(wrapper: ReturnType<typeof mount>, file: File) {
  const input = wrapper.get('[data-testid="notion-import-input"]');
  Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
  await input.trigger('change');
  await flushPromises();
}

const result = {
  templates: [
    { id: 't1', name: 'Weekly Plan' },
    { id: 't2', name: 'Meeting Notes' },
  ],
  summary: { pages: 2, images: 3, tables: 1, skipped: { 'sub-page': 2, 'raw HTML block': 1 } },
};

beforeEach(() => {
  importFromNotion.mockReset();
});

describe('NotionImportPanel', () => {
  it('imports the chosen zip and shows what was added and left out', async () => {
    importFromNotion.mockImplementation(async (_f, _k, onProgress) => {
      onProgress(5, 10);
      return result;
    });
    const wrapper = mount(NotionImportPanel);
    await pick(wrapper, zipFile());

    const [file, key] = importFromNotion.mock.calls[0]!;
    expect(file.name).toBe('Export-1.zip');
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    const status = wrapper.get('[role="status"]').text();
    expect(status).toContain('Templates added: 2.');
    expect(status).toContain('Images: 3. Tables: 1.');
    expect(status).toContain('Left out: 3');
  });

  it('shows a clean message for a refused zip and retries with the same key', async () => {
    importFromNotion.mockRejectedValueOnce(new ApiError('ZIP_UNSAFE_PATH', 'Unsafe path'));
    const wrapper = mount(NotionImportPanel);
    await pick(wrapper, zipFile());

    expect(wrapper.get('[role="alert"]').text()).toContain('points outside the archive');

    importFromNotion.mockResolvedValueOnce(result);
    await wrapper.get('[role="alert"] button').trigger('click');
    await flushPromises();
    expect(importFromNotion).toHaveBeenCalledTimes(2);
    expect(importFromNotion.mock.calls[1]![1]).toBe(importFromNotion.mock.calls[0]![1]);
  });

  it('uses a new key for a newly chosen file', async () => {
    importFromNotion.mockResolvedValue(result);
    const wrapper = mount(NotionImportPanel);
    await pick(wrapper, zipFile());
    await pick(wrapper, zipFile());
    expect(importFromNotion.mock.calls[1]![1]).not.toBe(importFromNotion.mock.calls[0]![1]);
  });

  it('refuses a zip over 25 MB before uploading it', async () => {
    const wrapper = mount(NotionImportPanel);
    await pick(wrapper, zipFile(25 * 1024 * 1024 + 1));
    expect(importFromNotion).not.toHaveBeenCalled();
    expect(wrapper.get('[role="alert"]').text()).toContain('The zip is too large');
    expect(wrapper.find('[role="alert"] button').exists()).toBe(false);
  });

  it('falls back to a generic message for an unknown error', async () => {
    importFromNotion.mockImplementation(async () => {
      throw new Error('boom');
    });
    const wrapper = mount(NotionImportPanel);
    await pick(wrapper, zipFile());
    expect(wrapper.get('[role="alert"]').text()).toContain('The import failed.');
  });
});
