import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { ImageUploadExtension } from '../ImageUploadExtension';

const uploadFile = vi.fn();

vi.mock('@/services/files.service', () => ({
  filesService: {
    uploadFile: (...args: unknown[]) => uploadFile(...args),
  },
}));
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    user: { id: 'user-1' },
    organizations: ['org1', 'org2'].map((id) => ({ id, isEncrypted: false })),
  }),
}));

// The node view is not under test here; render a plain element instead.
vi.mock('@tiptap/vue-3', () => ({
  VueNodeViewRenderer: () => () => ({ dom: document.createElement('div') }),
}));

function imageSrcs(editor: Editor): string[] {
  const srcs: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'image') srcs.push(String(node.attrs.src));
  });
  return srcs;
}

describe('ImageUploadExtension.uploadImage', () => {
  let editor: Editor;

  beforeEach(() => {
    uploadFile.mockReset();
    editor = new Editor({
      extensions: [StarterKit, ImageUploadExtension.configure({ orgId: 'org1' })],
      content: '<p>Hello</p>',
    });
  });

  afterEach(() => {
    editor.destroy();
    vi.restoreAllMocks();
  });

  it('inserts the image with the URL from the upload response', async () => {
    uploadFile.mockResolvedValue({ file: { id: 'f1', url: '/uploads/org1/a.png' } });
    const file = new File(['x'], 'a.png', { type: 'image/png' });

    const commands = editor.commands as unknown as {
      uploadImage: (file: File, orgId?: string) => boolean;
    };
    expect(commands.uploadImage(file)).toBe(true);
    await vi.waitFor(() => expect(imageSrcs(editor)).toEqual(['/uploads/org1/a.png']));

    expect(uploadFile).toHaveBeenCalledWith('org1', file, {}, undefined, undefined);
  });

  it('uses the orgId argument over the configured one', async () => {
    uploadFile.mockResolvedValue({ file: { id: 'f2', url: '/uploads/org2/b.png' } });
    const file = new File(['x'], 'b.png', { type: 'image/png' });

    (editor.commands as unknown as { uploadImage: (f: File, o?: string) => boolean }).uploadImage(
      file,
      'org2'
    );
    await vi.waitFor(() => expect(imageSrcs(editor)).toEqual(['/uploads/org2/b.png']));
    expect(uploadFile).toHaveBeenCalledWith('org2', file, {}, undefined, undefined);
  });

  it('inserts nothing and logs when the upload fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    uploadFile.mockRejectedValue(new Error('FILE_TYPE_NOT_ALLOWED'));
    const file = new File(['x'], 'c.png', { type: 'image/png' });

    (editor.commands as unknown as { uploadImage: (f: File) => boolean }).uploadImage(file);
    await vi.waitFor(() => expect(consoleError).toHaveBeenCalled());
    expect(imageSrcs(editor)).toEqual([]);
  });

  it('refuses to upload without an orgId', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    editor.destroy();
    editor = new Editor({ extensions: [StarterKit, ImageUploadExtension], content: '<p></p>' });
    const file = new File(['x'], 'd.png', { type: 'image/png' });

    const result = (
      editor.commands as unknown as { uploadImage: (f: File) => boolean }
    ).uploadImage(file);
    expect(result).toBe(false);
    expect(uploadFile).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith('Image upload failed: no orgId configured');
  });
});
