import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { createPinia, setActivePinia } from 'pinia';
import { ApiError } from '@/services/api';
import { closeLocalDb } from '@/services/local-db';
import { listUploads } from '@/services/upload-offline';

const { uploadFile } = vi.hoisted(() => ({ uploadFile: vi.fn() }));
vi.mock('@/services/files.service', () => ({ filesService: { uploadFile } }));
vi.mock('@/services', () => ({ filesService: { uploadFile } }));
vi.mock('@tiptap/vue-3', () => ({
  VueNodeViewRenderer: () => () => ({ dom: document.createElement('div') }),
}));
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    user: { id: 'user-1' },
    currentOrganizationId: 'org1',
    currentOrganization: { id: 'org1', isEncrypted: false },
  }),
}));
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ warning: vi.fn() }) }));
vi.mock('@/composables/useWorkspaceCipher', () => ({ workspaceCipher: async () => null }));

import { ImageUploadExtension } from '../ImageUploadExtension';
import { useUploadsStore } from '@/stores/uploads';

function imageSrcs(editor: Editor): string[] {
  const srcs: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'image') srcs.push(String(node.attrs.src));
  });
  return srcs;
}

function upload(editor: Editor, file: File): boolean {
  return (editor.commands as unknown as { uploadImage: (f: File) => boolean }).uploadImage(file);
}

describe('ImageUploadExtension offline', () => {
  let editor: Editor;
  let online: boolean;

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    setActivePinia(createPinia());
    uploadFile.mockReset();
    online = false;
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
    editor = new Editor({
      extensions: [StarterKit, ImageUploadExtension.configure({ orgId: 'org1' })],
      content: '<p>Notes</p>',
    });
  });

  afterEach(async () => {
    editor.destroy();
    useUploadsStore().reset();
    await closeLocalDb();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows an image added offline in the page after reconnect', async () => {
    const file = new File(['png-bytes'], 'whiteboard.png', { type: 'image/png' });

    expect(upload(editor, file)).toBe(true);

    // Offline: the page holds a placeholder src and the bytes wait locally
    await vi.waitFor(() => expect(imageSrcs(editor)).toHaveLength(1));
    const [src] = imageSrcs(editor);
    expect(src).toMatch(/^pending-upload:/);
    const [entry] = await listUploads('user-1');
    expect(entry).toMatchObject({ orgId: 'org1', name: 'whiteboard.png', encrypted: false });
    expect(src).toBe(`pending-upload:${entry!.id}`);
    expect(uploadFile).not.toHaveBeenCalled();

    // Reconnect: the queue uploads with its id as the key, the page gets the URL
    online = true;
    uploadFile.mockResolvedValue({ file: { id: 'f1', url: '/uploads/org1/whiteboard.png' } });
    await useUploadsStore().sync();

    expect(uploadFile).toHaveBeenCalledWith(
      'org1',
      expect.objectContaining({ name: 'whiteboard.png' }),
      undefined,
      undefined,
      entry!.id
    );
    await vi.waitFor(() => expect(imageSrcs(editor)).toEqual(['/uploads/org1/whiteboard.png']));
    await vi.waitFor(async () => expect(await listUploads('user-1')).toEqual([]));
  });

  it.each([
    ['cannot reach the server', 'NETWORK_ERROR'],
    ['is refused by the rate limit', 'RATE_LIMIT_EXCEEDED'],
  ])('queues the image when the browser says online but the upload %s', async (_name, code) => {
    online = true;
    // Also for the replay that the queue starts at once
    uploadFile.mockRejectedValue(new ApiError(code, 'no'));

    upload(editor, new File(['x'], 'a.png', { type: 'image/png' }));

    await vi.waitFor(() => expect(imageSrcs(editor)[0]).toMatch(/^pending-upload:/));
    expect(await listUploads('user-1')).toHaveLength(1);
  });

  it('does not queue an image the server refused', async () => {
    online = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    uploadFile.mockRejectedValue(new ApiError('FILE_TYPE_NOT_ALLOWED', 'no'));

    upload(editor, new File(['x'], 'a.png', { type: 'image/png' }));

    await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
    expect(imageSrcs(editor)).toEqual([]);
    expect(await listUploads('user-1')).toEqual([]);
  });

  it('swaps the src when the page content arrives after the upload finished', async () => {
    upload(editor, new File(['x'], 'late.png', { type: 'image/png' }));
    await vi.waitFor(() => expect(imageSrcs(editor)).toHaveLength(1));
    const [src] = imageSrcs(editor);

    // Another editor of the same page, opened before the content synced in
    editor.destroy();
    editor = new Editor({
      extensions: [StarterKit, ImageUploadExtension.configure({ orgId: 'org1' })],
      content: '<p></p>',
    });
    online = true;
    uploadFile.mockResolvedValue({ file: { id: 'f2', url: '/uploads/org1/late.png' } });
    await useUploadsStore().sync();
    expect(useUploadsStore().readyUrls.size).toBe(1);

    editor.commands.setContent(`<img src="${src}" alt="late.png">`, { emitUpdate: true });

    await vi.waitFor(() => expect(imageSrcs(editor)).toEqual(['/uploads/org1/late.png']));
  });
});
