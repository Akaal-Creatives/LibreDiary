import { describe, it, expect, beforeEach, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import * as Y from 'yjs';
import { annotationEntryKey, useAnnotationSync } from '../useAnnotationSync';
import type { Annotation } from '../types';

function withSetup<T>(composableFn: () => T): { result: T; unmount: () => void } {
  let result!: T;
  const TestComponent = defineComponent({
    setup() {
      result = composableFn();
      return () => h('div');
    },
  });
  const wrapper = mount(TestComponent);
  return { result, unmount: () => wrapper.unmount() };
}

function freehand(id: string, createdAt = '2026-11-29T10:00:00.000Z'): Annotation {
  return {
    id,
    type: 'freehand',
    x: 0,
    y: 0,
    points: [0.1, 0.2, 0.3, 0.4],
    stroke: '#ff0000',
    strokeWidth: 0.002,
    opacity: 1,
    createdBy: 'user-1',
    createdAt,
    v: 2,
  };
}

/** Two docs that exchange every update, like two clients through the server. */
function connectedDocs(): [Y.Doc, Y.Doc] {
  const a = new Y.Doc();
  const b = new Y.Doc();
  a.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'remote') Y.applyUpdate(b, update, 'remote');
  });
  b.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'remote') Y.applyUpdate(a, update, 'remote');
  });
  return [a, b];
}

describe('useAnnotationSync', () => {
  let ydoc: Y.Doc;

  beforeEach(() => {
    ydoc = new Y.Doc();
  });

  it('starts empty', () => {
    const { result, unmount } = withSetup(() => useAnnotationSync({ ydoc, targetKey: 'img-1' }));
    expect(result.annotations.value).toEqual([]);
    unmount();
  });

  it('adds, updates and removes an annotation through the Y.Doc', () => {
    const { result, unmount } = withSetup(() => useAnnotationSync({ ydoc, targetKey: 'img-1' }));

    result.addAnnotation(freehand('a1'));
    expect(result.annotations.value).toHaveLength(1);
    expect(ydoc.getMap('annotations').has(annotationEntryKey('img-1', 'a1'))).toBe(true);

    result.updateAnnotation({ ...freehand('a1'), stroke: '#00ff00' });
    expect(result.annotations.value[0]!.stroke).toBe('#00ff00');

    result.removeAnnotation('a1');
    expect(result.annotations.value).toHaveLength(0);
    unmount();
  });

  it('does not create an entry on update of an unknown id', () => {
    const { result, unmount } = withSetup(() => useAnnotationSync({ ydoc, targetKey: 'img-1' }));
    result.updateAnnotation(freehand('missing'));
    expect(result.annotations.value).toHaveLength(0);
    unmount();
  });

  it('keeps targets apart, including keys that share a prefix', () => {
    const one = withSetup(() => useAnnotationSync({ ydoc, targetKey: 'file-1:1' }));
    const eleven = withSetup(() => useAnnotationSync({ ydoc, targetKey: 'file-1:11' }));

    one.result.addAnnotation(freehand('a1'));
    eleven.result.addAnnotation(freehand('a2'));

    expect(one.result.annotations.value.map((a) => a.id)).toEqual(['a1']);
    expect(eleven.result.annotations.value.map((a) => a.id)).toEqual(['a2']);
    one.unmount();
    eleven.unmount();
  });

  it('loads annotations that are already in the doc', () => {
    ydoc
      .getMap('annotations')
      .set(annotationEntryKey('img-1', 'a1'), JSON.stringify(freehand('a1')));
    const { result, unmount } = withSetup(() => useAnnotationSync({ ydoc, targetKey: 'img-1' }));
    expect(result.annotations.value.map((a) => a.id)).toEqual(['a1']);
    unmount();
  });

  it('survives a reload: state saved from one doc restores in a new doc', () => {
    const first = withSetup(() => useAnnotationSync({ ydoc, targetKey: 'img-1' }));
    first.result.addAnnotation(freehand('a1'));
    first.unmount();

    // The server stores the whole doc state (Y.encodeStateAsUpdate) and sends it back
    const reloaded = new Y.Doc();
    Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(ydoc));
    const second = withSetup(() => useAnnotationSync({ ydoc: reloaded, targetKey: 'img-1' }));
    expect(second.result.annotations.value).toEqual([freehand('a1')]);
    second.unmount();
  });

  it('syncs between two clients', () => {
    const [docA, docB] = connectedDocs();
    const a = withSetup(() => useAnnotationSync({ ydoc: docA, targetKey: 'img-1' }));
    const b = withSetup(() => useAnnotationSync({ ydoc: docB, targetKey: 'img-1' }));

    a.result.addAnnotation(freehand('a1'));
    expect(b.result.annotations.value.map((x) => x.id)).toEqual(['a1']);

    b.result.removeAnnotation('a1');
    expect(a.result.annotations.value).toHaveLength(0);
    a.unmount();
    b.unmount();
  });

  it('keeps both annotations when two offline clients annotate the same new target', () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const a = withSetup(() => useAnnotationSync({ ydoc: docA, targetKey: 'img-1' }));
    const b = withSetup(() => useAnnotationSync({ ydoc: docB, targetKey: 'img-1' }));

    a.result.addAnnotation(freehand('from-a', '2026-11-29T10:00:00.000Z'));
    b.result.addAnnotation(freehand('from-b', '2026-11-29T10:00:01.000Z'));

    // Exchange state after both wrote
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB));

    expect(a.result.annotations.value.map((x) => x.id)).toEqual(['from-a', 'from-b']);
    expect(b.result.annotations.value.map((x) => x.id)).toEqual(['from-a', 'from-b']);
    a.unmount();
    b.unmount();
  });

  it('drops entries that fail the schema, and says so', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const map = ydoc.getMap('annotations');
    map.set(annotationEntryKey('img-1', 'bad-json'), '{not json');
    map.set(annotationEntryKey('img-1', 'bad-shape'), JSON.stringify({ id: 'x', type: 'blob' }));
    map.set(annotationEntryKey('img-1', 'good'), JSON.stringify(freehand('good')));

    const { result, unmount } = withSetup(() => useAnnotationSync({ ydoc, targetKey: 'img-1' }));
    expect(result.annotations.value.map((a) => a.id)).toEqual(['good']);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
    unmount();
  });

  it('refuses an annotation id that contains the key separator', () => {
    expect(() => annotationEntryKey('img-1', 'a|b')).toThrow();
  });

  it('migrates legacy pixel entries to relative coordinates once', () => {
    const legacy = { ...freehand('old'), points: [100, 50, 200, 100], strokeWidth: 4 };
    delete (legacy as { v?: number }).v;
    ydoc.getMap('annotations').set(annotationEntryKey('img-1', 'old'), JSON.stringify(legacy));

    const { result, unmount } = withSetup(() => useAnnotationSync({ ydoc, targetKey: 'img-1' }));
    result.migrateLegacy({ width: 400, height: 200 });

    expect(result.annotations.value[0]).toMatchObject({
      v: 2,
      points: [0.25, 0.25, 0.5, 0.5],
      strokeWidth: 0.01,
    });

    // A second call changes nothing
    const before = Y.encodeStateVector(ydoc);
    result.migrateLegacy({ width: 400, height: 200 });
    expect(Y.encodeStateVector(ydoc)).toEqual(before);
    unmount();
  });

  it('stops listening after unmount', () => {
    const { result, unmount } = withSetup(() => useAnnotationSync({ ydoc, targetKey: 'img-1' }));
    unmount();
    ydoc
      .getMap('annotations')
      .set(annotationEntryKey('img-1', 'a1'), JSON.stringify(freehand('a1')));
    expect(result.annotations.value).toHaveLength(0);
  });
});
