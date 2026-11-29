import { ref, onUnmounted } from 'vue';
import type * as Y from 'yjs';
import { annotationSchema, ANNOTATION_COORDS_VERSION } from '@librediary/shared';
import type { Annotation, AnnotationSurfaceSize } from './types';
import { migrateLegacyAnnotation } from './annotationCoords';

export interface UseAnnotationSyncOptions {
  ydoc: Y.Doc;
  /** What the annotations belong to: an image src, or `{fileId}:{pageNumber}` for a PDF page. */
  targetKey: string;
}

const ROOT_MAP = 'annotations';
const SEPARATOR = '|';

/** Map key of one annotation. Annotation ids never contain the separator. */
export function annotationEntryKey(targetKey: string, annotationId: string): string {
  if (annotationId.includes(SEPARATOR)) {
    throw new Error(`Annotation id must not contain "${SEPARATOR}": ${annotationId}`);
  }
  return `${targetKey}${SEPARATOR}${annotationId}`;
}

function entryTarget(entryKey: string): string | null {
  const at = entryKey.lastIndexOf(SEPARATOR);
  return at < 0 ? null : entryKey.slice(0, at);
}

/**
 * Syncs the annotations of one target (an image or a PDF page) through the
 * page's Y.Doc, so they persist with the document and reach every client.
 *
 * Storage: one flat map, so two clients that annotate a new target at the same
 * time cannot overwrite each other's container map.
 * ```
 * Y.Doc
 *   └─ Y.Map('annotations')
 *       └─ "{targetKey}|{annotationId}" → JSON string of Annotation
 * ```
 */
export function useAnnotationSync(options: UseAnnotationSyncOptions) {
  const { ydoc, targetKey } = options;
  const annotations = ref<Annotation[]>([]);
  const rootMap = ydoc.getMap<unknown>(ROOT_MAP);

  function readEntry(key: string, value: unknown): Annotation | null {
    if (typeof value !== 'string') {
      console.warn(`[annotations] ignored non-string entry ${key}`);
      return null;
    }
    let json: unknown;
    try {
      json = JSON.parse(value);
    } catch {
      console.warn(`[annotations] ignored entry ${key}: not JSON`);
      return null;
    }
    const parsed = annotationSchema.safeParse(json);
    if (!parsed.success) {
      console.warn(`[annotations] ignored entry ${key}: ${parsed.error.message}`);
      return null;
    }
    return parsed.data;
  }

  function syncFromYjs() {
    const result: Annotation[] = [];
    rootMap.forEach((value, key) => {
      if (entryTarget(key) !== targetKey) return;
      const ann = readEntry(key, value);
      if (ann) result.push(ann);
    });
    // Sort by creation time (then id) for the same order on every client
    result.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    annotations.value = result;
  }

  function write(annotation: Annotation) {
    rootMap.set(annotationEntryKey(targetKey, annotation.id), JSON.stringify(annotation));
  }

  function addAnnotation(annotation: Annotation) {
    write(annotation);
  }

  function updateAnnotation(annotation: Annotation) {
    if (rootMap.has(annotationEntryKey(targetKey, annotation.id))) write(annotation);
  }

  function removeAnnotation(annotationId: string) {
    rootMap.delete(annotationEntryKey(targetKey, annotationId));
  }

  /**
   * Rewrite legacy entries (absolute pixels of the natural size, no version
   * marker) in relative coordinates. Safe to call more than once.
   */
  function migrateLegacy(naturalSize: AnnotationSurfaceSize) {
    const legacy = annotations.value.filter((a) => a.v !== ANNOTATION_COORDS_VERSION);
    if (legacy.length === 0) return;
    ydoc.transact(() => {
      for (const ann of legacy) write(migrateLegacyAnnotation(ann, naturalSize));
    });
  }

  function handleChange(event: Y.YMapEvent<unknown>) {
    for (const key of event.keysChanged) {
      if (entryTarget(key) === targetKey) {
        syncFromYjs();
        return;
      }
    }
  }

  rootMap.observe(handleChange);
  syncFromYjs();

  onUnmounted(() => {
    rootMap.unobserve(handleChange);
  });

  return {
    annotations,
    addAnnotation,
    updateAnnotation,
    removeAnnotation,
    migrateLegacy,
  };
}
