import type * as Y from 'yjs';
import { annotationSchema, ANNOTATION_COORDS_VERSION } from '@librediary/shared';
import { targetedEntryKey, useTargetedYMap } from '@/composables/useTargetedYMap';
import type { Annotation, AnnotationSurfaceSize } from './types';
import { migrateLegacyAnnotation } from './annotationCoords';

export interface UseAnnotationSyncOptions {
  ydoc: Y.Doc;
  /** What the annotations belong to: an image src, or `{fileId}:{pageNumber}` for a PDF page. */
  targetKey: string;
}

/** Map key of one annotation. Annotation ids never contain the separator. */
export const annotationEntryKey = targetedEntryKey;

/**
 * Syncs the annotations of one target (an image or a PDF page) through the
 * page's Y.Doc, in the flat map `annotations`, so they persist with the
 * document and reach every client.
 */
export function useAnnotationSync(options: UseAnnotationSyncOptions) {
  const { ydoc, targetKey } = options;
  const { items, set, update, remove } = useTargetedYMap<Annotation>({
    ydoc,
    mapName: 'annotations',
    targetKey,
    schema: annotationSchema,
  });

  /**
   * Rewrite legacy entries (absolute pixels of the natural size, no version
   * marker) in relative coordinates. Safe to call more than once.
   */
  function migrateLegacy(naturalSize: AnnotationSurfaceSize) {
    const legacy = items.value.filter((a) => a.v !== ANNOTATION_COORDS_VERSION);
    if (legacy.length === 0) return;
    ydoc.transact(() => {
      for (const ann of legacy) set(migrateLegacyAnnotation(ann, naturalSize));
    });
  }

  return {
    annotations: items,
    addAnnotation: set,
    updateAnnotation: update,
    removeAnnotation: remove,
    migrateLegacy,
  };
}
