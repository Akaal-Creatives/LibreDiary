import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as Y from 'yjs';
import { ApiError } from '../api';

const service = vi.hoisted(() => ({ getContentState: vi.fn(), adoptPage: vi.fn() }));
vi.mock('../pages.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  pagesService: service,
}));

import { adoptCanvasOnOpen } from '../canvas-adoption';
import { resetAdoptionOff, toBase64 } from '../page-adoption';

const context = { orgId: 'o', pageId: 'p', revision: 3 };

function stateWith(elements: Record<string, unknown>): string {
  const doc = new Y.Doc();
  for (const [key, value] of Object.entries(elements))
    doc.getMap('canvas-elements').set(key, value);
  return toBase64(Y.encodeStateAsUpdate(doc));
}

const row = (yjsState: string | null, revision = 3) => ({
  syncState: 'LEGACY',
  contentRevision: revision,
  yjsLineage: null,
  yjsState,
  stateDigest: yjsState ? 'sd' : 'none',
  htmlDigest: 'none',
});

beforeEach(() => {
  vi.clearAllMocks();
  resetAdoptionOff();
  service.adoptPage.mockResolvedValue({
    syncState: 'SYNCED',
    yjsLineage: 'L1',
    contentRevision: 4,
  });
});

describe('adoptCanvasOnOpen', () => {
  it('adopts a canvas whose state holds elements as it is', async () => {
    service.getContentState.mockResolvedValue(row(stateWith({ a: { id: 'a' } })));
    const result = await adoptCanvasOnOpen(context);
    expect(result).toMatchObject({ kind: 'adopted', lineage: 'L1', outcome: 'ONLY_YJS' });
    const request = service.adoptPage.mock.calls[0]![2];
    expect(request).toMatchObject({ outcome: 'ONLY_YJS', expectedRevision: 3, stateDigest: 'sd' });
    // The server state is the canvas: the browser sends no state of its own
    expect(request).not.toHaveProperty('yjsState');
  });

  it('adopts a canvas with no state as empty', async () => {
    service.getContentState.mockResolvedValue(row(null));
    expect(await adoptCanvasOnOpen(context)).toMatchObject({
      kind: 'adopted',
      outcome: 'BOTH_EMPTY',
    });
    expect(service.adoptPage.mock.calls[0]![2]).toMatchObject({ outcome: 'BOTH_EMPTY' });
  });

  it('asks for a new read when the page changed between the two reads', async () => {
    service.getContentState.mockResolvedValue(row(null, 9));
    expect(await adoptCanvasOnOpen(context)).toEqual({ kind: 'conflict' });
    expect(service.adoptPage).not.toHaveBeenCalled();
  });

  it('asks for a new read when another member adopted first', async () => {
    service.getContentState.mockResolvedValue(row(null));
    service.adoptPage.mockRejectedValue(new ApiError('CONTENT_CHANGED', 'changed'));
    expect(await adoptCanvasOnOpen(context)).toEqual({ kind: 'conflict' });
  });

  it('changes nothing and asks no more when the server has adoption off', async () => {
    service.getContentState.mockRejectedValue(new ApiError('ADOPTION_OFF', 'off'));
    expect(await adoptCanvasOnOpen(context)).toEqual({ kind: 'skipped', reason: 'off' });
    expect(await adoptCanvasOnOpen(context)).toEqual({ kind: 'skipped', reason: 'off' });
    expect(service.getContentState).toHaveBeenCalledTimes(1);
  });

  it('leaves a canvas that the server does not take as it is', async () => {
    service.getContentState.mockResolvedValue(row(null));
    service.adoptPage.mockRejectedValue(new ApiError('PAGE_NOT_ADOPTABLE', 'no'));
    expect(await adoptCanvasOnOpen(context)).toEqual({ kind: 'skipped', reason: 'not-adoptable' });
  });
});
