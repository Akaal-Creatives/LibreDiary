/**
 * Annotation data model for image and PDF page annotations. The stored shape
 * (and its schema) lives in @librediary/shared; see useAnnotationSync for storage.
 */

import type { Annotation } from '@librediary/shared';

export type AnnotationTool =
  'select' | 'freehand' | 'rectangle' | 'ellipse' | 'arrow' | 'text' | 'pin';

export type { Annotation };

export type FreehandAnnotation = Extract<Annotation, { type: 'freehand' }>;

/** Width and height in CSS pixels of the surface an annotation layer covers. */
export interface AnnotationSurfaceSize {
  width: number;
  height: number;
}

export interface AnnotationToolState {
  activeTool: AnnotationTool;
  strokeColour: string;
  strokeWidth: number;
  fontSize: number;
  fillColour: string;
  fillOpacity: number;
}

export const DEFAULT_TOOL_STATE: AnnotationToolState = {
  activeTool: 'select',
  strokeColour: '#ef4444',
  strokeWidth: 2,
  fontSize: 16,
  fillColour: '#ef4444',
  fillOpacity: 0.1,
};
