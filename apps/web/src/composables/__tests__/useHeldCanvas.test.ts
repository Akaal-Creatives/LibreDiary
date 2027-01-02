import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as Y from 'yjs';

const service = vi.hoisted(() => ({ storeDeviceCopy: vi.fn() }));
const device = vi.hoisted(() => ({ readOld: vi.fn(), removeOld: vi.fn() }));
vi.mock('@/services/pages.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  pagesService: service,
}));
vi.mock('../useDeviceCopy', () => ({ useDeviceCopy: () => device }));
vi.mock('@/stores', () => ({
  useAuthStore: () => ({ currentOrganizationId: 'org-1', user: { id: 'u1' } }),
}));
const key = vi.hoisted(() => ({
  state: { kind: 'plain' } as { kind: string },
  hook: null as null | (() => void),
}));
vi.mock('../useWorkspaceCipher', async (original) =>
  (await import('@/test/cipher-mocks')).cipherMocks(original, () => {
    key.calls += 1;
    key.hook?.();
    return key.state as WorkspaceKeyState;
  })
);
const held = vi.hoisted(() => ({ mark: vi.fn(), unmark: vi.fn() }));
vi.mock('@/services/held-index', () => ({
  markHeldCopy: held.mark,
  unmarkHeldCopy: held.unmark,
}));

import { useHeldCanvas } from '../useHeldCanvas';
import type { WorkspaceKeyState } from '../useWorkspaceCipher';

const sticky = (id: string, text = 'a') => ({
  id,
  type: 'sticky',
  x: 1,
  y: 2,
  width: 3,
  height: 4,
  text,
});

function docWith(elements: Record<string, unknown>): Y.Doc {
  const doc = new Y.Doc();
  for (const [id, value] of Object.entries(elements)) doc.getMap('canvas-elements').set(id, value);
  return doc;
}

beforeEach(() => {
  vi.clearAllMocks();
  key.state = { kind: 'plain' };
  key.hook = null;
  key.calls = 0;
  service.storeDeviceCopy.mockResolvedValue({ stored: true });
  device.removeOld.mockResolvedValue(true);
});

function setup(live: Y.Doc, canEdit = true) {
  return useHeldCanvas({ canvasId: () => 'c1', liveDoc: () => live, canEdit: () => canEdit });
}

describe('useHeldCanvas', () => {
  it('keeps the copy on the server, unites it, tells the member, and only then removes it', async () => {
    const live = docWith({ a: sticky('a', 'live') });
    device.readOld.mockResolvedValue(docWith({ a: sticky('a', 'device'), b: sticky('b') }));
    const order: string[] = [];
    service.storeDeviceCopy.mockImplementation(async () => void order.push('keep'));
    device.removeOld.mockImplementation(async () => void order.push('remove'));
    const canvas = setup(live);
    await canvas.run();
    expect(order).toEqual(['keep', 'remove']);
    expect(live.getMap('canvas-elements').size).toBe(3);
    expect(canvas.notice.value).toContain('2');
    expect(canvas.notice.value).toContain('1');
  });

  it('removes a copy with no elements without asking the server', async () => {
    device.readOld.mockResolvedValue(new Y.Doc());
    await setup(new Y.Doc()).run();
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    expect(device.removeOld).toHaveBeenCalled();
  });

  it('keeps the copy and changes nothing when the server does not confirm', async () => {
    const live = docWith({});
    device.readOld.mockResolvedValue(docWith({ b: sticky('b') }));
    service.storeDeviceCopy.mockRejectedValue(new Error('offline'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await setup(live).run();
    expect(live.getMap('canvas-elements').size).toBe(0);
    expect(device.removeOld).not.toHaveBeenCalled();
  });

  it('runs twice and adds nothing the second time', async () => {
    const live = docWith({});
    const copy = docWith({ b: sticky('b') });
    device.readOld.mockResolvedValue(copy);
    const canvas = setup(live);
    await canvas.run();
    device.readOld.mockResolvedValue(docWith({ b: sticky('b') }));
    await canvas.run();
    expect(live.getMap('canvas-elements').size).toBe(1);
    expect(canvas.notice.value).toBeNull();
  });

  it('does not touch the canvas of a member who cannot edit, and offers the copy for download', async () => {
    const live = docWith({});
    device.readOld.mockResolvedValue(docWith({ b: sticky('b') }));
    const canvas = setup(live, false);
    await canvas.run();
    expect(live.getMap('canvas-elements').size).toBe(0);
    expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    expect(device.removeOld).not.toHaveBeenCalled();
    expect(canvas.viewOnly.value).toHaveLength(1);
  });

  it('shows nothing and keeps the copy while the workspace is locked', async () => {
    key.state = { kind: 'locked' };
    device.readOld.mockResolvedValue(docWith({ b: sticky('b') }));
    await setup(new Y.Doc()).run();
    expect(device.readOld).not.toHaveBeenCalled();
    expect(device.removeOld).not.toHaveBeenCalled();
  });

  it('removes and unites nothing when the member goes to another canvas during the upload', async () => {
    const live = docWith({});
    device.readOld.mockResolvedValue(docWith({ b: sticky('b') }));
    let current = 'c1';
    let finish: (value: unknown) => void = () => undefined;
    service.storeDeviceCopy.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const canvas = useHeldCanvas({
      canvasId: () => current,
      liveDoc: () => live,
      canEdit: () => true,
    });
    const running = canvas.run();
    await vi.waitFor(() => expect(service.storeDeviceCopy).toHaveBeenCalled());
    // The copy of c1 went to c1, and the member leaves
    expect(service.storeDeviceCopy.mock.calls[0]![1]).toBe('c1');
    current = 'c2';
    finish({ stored: true });
    await running;
    expect(live.getMap('canvas-elements').size).toBe(0);
    expect(device.removeOld).not.toHaveBeenCalled();
  });

  it('stops when the copy is read again during the upload', async () => {
    const live = docWith({});
    device.readOld.mockResolvedValue(docWith({ b: sticky('b') }));
    let finish: (value: unknown) => void = () => undefined;
    service.storeDeviceCopy.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const canvas = setup(live);
    const running = canvas.run();
    await vi.waitFor(() => expect(service.storeDeviceCopy).toHaveBeenCalled());
    canvas.reset();
    finish({ stored: true });
    await running;
    expect(live.getMap('canvas-elements').size).toBe(0);
    expect(device.removeOld).not.toHaveBeenCalled();
  });

  describe('guards', () => {
    it('reads the canvas it works on before the key wait, and does nothing after a move', async () => {
      const live = docWith({});
      // The copy of this canvas is only in the live canvas already: it would be removed unasked
      device.readOld.mockResolvedValue(docWith({ b: sticky('b') }));
      let current = 'c1';
      key.hook = () => {
        current = 'c2';
      };
      const canvas = useHeldCanvas({
        canvasId: () => current,
        liveDoc: () => live,
        canEdit: () => true,
      });
      await canvas.run();
      expect(device.readOld).not.toHaveBeenCalled();
      expect(device.removeOld).not.toHaveBeenCalled();
      expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    });

    it('does not read the key again when the canvas was left before the upload began', async () => {
      const live = docWith({});
      let current = 'c1';
      device.readOld.mockImplementation(async () => {
        current = 'c2';
        return docWith({ b: sticky('b') });
      });
      const canvas = useHeldCanvas({
        canvasId: () => current,
        liveDoc: () => live,
        canEdit: () => true,
      });
      await canvas.run();
      expect(key.calls).toBe(1);
      expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    });

    it('does not send the copy when the canvas was left while the key was read for it', async () => {
      const live = docWith({});
      device.readOld.mockResolvedValue(docWith({ b: sticky('b') }));
      let current = 'c1';
      key.hook = () => {
        // The first read is the one of the run; the second is the one of the upload
        if (key.calls === 2) current = 'c2';
      };
      const canvas = useHeldCanvas({
        canvasId: () => current,
        liveDoc: () => live,
        canEdit: () => true,
      });
      await canvas.run();
      expect(key.calls).toBe(2);
      expect(service.storeDeviceCopy).not.toHaveBeenCalled();
    });

    it('does nothing when the live canvas is another document after the upload', async () => {
      const live = docWith({});
      device.readOld.mockResolvedValue(docWith({ b: sticky('b') }));
      let doc = live;
      service.storeDeviceCopy.mockImplementationOnce(async () => {
        doc = docWith({});
        return { stored: true };
      });
      const canvas = useHeldCanvas({
        canvasId: () => 'c1',
        liveDoc: () => doc,
        canEdit: () => true,
      });
      await canvas.run();
      expect(live.getMap('canvas-elements').size).toBe(0);
      expect(doc.getMap('canvas-elements').size).toBe(0);
      expect(device.removeOld).not.toHaveBeenCalled();
    });

    it('keeps a copy when the canvas was left during the upload, and unites nothing', async () => {
      const live = docWith({});
      device.readOld.mockResolvedValue(docWith({ b: sticky('b') }));
      let current = 'c1';
      service.storeDeviceCopy.mockImplementationOnce(async () => {
        current = 'c2';
        return { stored: true };
      });
      const canvas = useHeldCanvas({
        canvasId: () => current,
        liveDoc: () => live,
        canEdit: () => true,
      });
      await canvas.run();
      expect(live.getMap('canvas-elements').size).toBe(0);
      expect(device.removeOld).not.toHaveBeenCalled();
    });

    it('does not delete a copy of a canvas that was left, when the old button is pressed', async () => {
      const live = docWith({});
      device.readOld.mockResolvedValue(docWith({ b: sticky('b') }));
      let current = 'c1';
      const canvas = useHeldCanvas({
        canvasId: () => current,
        liveDoc: () => live,
        canEdit: () => false,
      });
      await canvas.run();
      current = 'c2';
      await expect(canvas.viewOnly.value[0]!.remove()).rejects.toThrow();
      expect(device.removeOld).not.toHaveBeenCalled();
    });

    it('deletes the copy of its own canvas', async () => {
      const live = docWith({});
      device.readOld.mockResolvedValue(docWith({ b: sticky('b') }));
      const canvas = useHeldCanvas({
        canvasId: () => 'c1',
        liveDoc: () => live,
        canEdit: () => false,
      });
      await canvas.run();
      await canvas.viewOnly.value[0]!.remove();
      expect(device.removeOld).toHaveBeenCalledWith('c1');
    });
  });
});
