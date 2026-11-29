import { ANNOTATION_COORDS_VERSION } from '@librediary/shared';
import type { Annotation, AnnotationSurfaceSize } from './types';

/**
 * Stored annotations use page-relative coordinates: x values (and widths,
 * stroke widths, font sizes) are fractions of the surface width, y values are
 * fractions of the surface height. This keeps them aligned at every zoom level
 * and on every screen size. The layer converts to CSS pixels only to draw.
 */

function assertSize(size: AnnotationSurfaceSize): void {
  if (!(size.width > 0) || !(size.height > 0)) {
    throw new Error(`Annotation surface size must be positive, got ${size.width}x${size.height}`);
  }
}

/** Multiply every coordinate and size of an annotation by sx (horizontal) and sy (vertical). */
function scaleAnnotation(ann: Annotation, sx: number, sy: number): Annotation {
  const base = { ...ann, x: ann.x * sx, y: ann.y * sy, strokeWidth: ann.strokeWidth * sx };
  switch (ann.type) {
    case 'freehand':
    case 'arrow':
      return {
        ...base,
        type: ann.type,
        points: ann.points.map((p, i) => p * (i % 2 === 0 ? sx : sy)),
      } as Annotation;
    case 'rectangle':
      return {
        ...base,
        type: 'rectangle',
        width: ann.width * sx,
        height: ann.height * sy,
      } as Annotation;
    case 'ellipse':
      return {
        ...base,
        type: 'ellipse',
        radiusX: ann.radiusX * sx,
        radiusY: ann.radiusY * sy,
      } as Annotation;
    case 'text':
      return { ...base, type: 'text', fontSize: ann.fontSize * sx } as Annotation;
    case 'pin':
      return { ...base, type: 'pin' } as Annotation;
    default: {
      const unknown: never = ann;
      throw new Error(`Unknown annotation type: ${JSON.stringify(unknown)}`);
    }
  }
}

/** CSS pixels on a surface of `size` -> stored page-relative coordinates. */
export function toRelative(ann: Annotation, size: AnnotationSurfaceSize): Annotation {
  assertSize(size);
  return { ...scaleAnnotation(ann, 1 / size.width, 1 / size.height), v: ANNOTATION_COORDS_VERSION };
}

/** Stored page-relative coordinates -> CSS pixels on a surface of `size`. */
export function toAbsolute(ann: Annotation, size: AnnotationSurfaceSize): Annotation {
  assertSize(size);
  if (ann.v !== ANNOTATION_COORDS_VERSION) {
    throw new Error(`Annotation ${ann.id} is not in relative coordinates; migrate it first`);
  }
  const { v: _v, ...rest } = scaleAnnotation(ann, size.width, size.height);
  return rest as Annotation;
}

/**
 * Migrate a legacy entry (no version marker, absolute pixels of the natural
 * image size) to relative coordinates. Returns relative entries unchanged.
 */
export function migrateLegacyAnnotation(
  ann: Annotation,
  naturalSize: AnnotationSurfaceSize
): Annotation {
  return ann.v === ANNOTATION_COORDS_VERSION ? ann : toRelative(ann, naturalSize);
}
