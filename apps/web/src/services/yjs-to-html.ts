/**
 * The saved HTML of a page, made from its Yjs state. For a page that has no
 * saved text: duplicated, templated or imported content exists only as state.
 *
 * The state is read into a detached document, so that no device copy and no
 * editor document is touched. The result is null unless the HTML, parsed as the
 * page view parses it, holds every element, attribute, mark and character of
 * the state.
 */
import * as Y from 'yjs';
import { createDocument, getHTMLFromFragment } from '@tiptap/core';
import type { Node as ProseMirrorNode, Schema } from '@tiptap/pm/model';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { keepsSavedContent } from '@/utils/savedHtml';
import { YJS_FIELD } from '@/utils/seedYDoc';

const EMPTY_BODY = '<p></p>';
// Root types a document page can hold. Anything else (a canvas) is not body text
// The others are marks on images and PDF files, which the state keeps
const KNOWN_ROOTS = new Set([YJS_FIELD, 'annotations', 'pdfHighlights', 'pdfMarginNotes']);

type Attrs = Record<string, unknown>;
type Mark = [name: string, attrs: Attrs];
interface Run {
  text: string;
  marks: Mark[];
}
interface Element {
  name: string;
  attrs: Attrs;
  children: Part[];
}
type Part = Run | Element;

/** The state holds something the editor cannot show as text. */
class Unconvertible extends Error {}

function hasContent(type: Y.Doc['share'] extends Map<string, infer T> ? T : never): boolean {
  for (let item = type._start; item; item = item.right) {
    if (!item.deleted) return true;
  }
  return [...type._map.values()].some((item) => !item.deleted);
}

function readState(state: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  if (doc.store.pendingStructs || doc.store.pendingDs) {
    throw new Unconvertible('A part of the state is missing');
  }
  for (const [name, type] of doc.share) {
    if (!KNOWN_ROOTS.has(name) && hasContent(type)) {
      throw new Unconvertible(`The state holds a "${name}" field`);
    }
  }
  return doc;
}

// y-tiptap adds a hash to the name of a mark that can overlap itself
const markName = (key: string) => key.replace(/--[a-zA-Z0-9+/=]{8}$/, '');

function runsOf(text: Y.XmlText): Run[] {
  const delta = text.toDelta() as { insert: unknown; attributes?: Record<string, Attrs> }[];
  return delta.map(({ insert, attributes = {} }) => {
    if (typeof insert !== 'string') throw new Unconvertible('Text holds an object');
    const marks = Object.entries(attributes)
      .filter(([key]) => key !== 'ychange')
      .map(([key, attrs]): Mark => [markName(key), attrs]);
    return { text: insert, marks };
  });
}

/** What the state holds, as plain data: the conversion may change the document. */
function partsOfState(node: Y.XmlFragment): Part[] {
  return node.toArray().flatMap((child): Part[] => {
    if (child instanceof Y.XmlText) return runsOf(child);
    if (!(child instanceof Y.XmlElement)) throw new Unconvertible('Unknown kind of content');
    const { ychange: _ignored, ...attrs } = child.getAttributes() as Attrs;
    return [{ name: child.nodeName, attrs, children: partsOfState(child) }];
  });
}

function partsOfNode(node: ProseMirrorNode): Part[] {
  const parts: Part[] = [];
  node.forEach((child) => {
    if (child.isText) {
      const marks = child.marks.map((mark): Mark => [mark.type.name, mark.attrs]);
      parts.push({ text: child.text ?? '', marks });
    } else {
      parts.push({ name: child.type.name, attrs: child.attrs, children: partsOfNode(child) });
    }
  });
  return parts;
}

const value = (attr: unknown) => (typeof attr === 'object' ? JSON.stringify(attr) : String(attr));

/** Every attribute that was set is there, unchanged. Others are schema defaults. */
const keepsAttrs = (wanted: Attrs, found: Attrs) =>
  Object.entries(wanted).every(
    ([key, attr]) => attr === null || attr === undefined || value(found[key]) === value(attr)
  );

const markKey = ({ marks }: Run) =>
  marks
    .map(([name]) => name)
    .sort()
    .join();

const sameRuns = (a: Run, b: Run) =>
  markKey(a) === markKey(b) && JSON.stringify(a.marks) === JSON.stringify(b.marks);

function merged(parts: Part[]): Part[] {
  const result: Part[] = [];
  for (const part of parts) {
    const last = result.at(-1);
    if (!('text' in part)) result.push(part);
    else if (last && 'text' in last && sameRuns(last, part)) last.text += part.text;
    else result.push({ ...part });
  }
  return result;
}

/**
 * Join the runs of the same marks. Outside code the HTML parser collapses white
 * space, so only a line break counts there.
 */
function joined(parts: Part[], code: boolean): Part[] {
  const bare = (part: Part) =>
    !code && 'text' in part ? { ...part, text: part.text.replace(/[^\S\n]+/g, '') } : part;
  return merged(parts)
    .map(bare)
    .filter((part) => !('text' in part) || part.text !== '');
}

const keepsMarks = (wanted: Run, found: Run) =>
  markKey(wanted) === markKey(found) &&
  wanted.marks.every(([name, attrs]) =>
    found.marks.some(([other, kept]) => other === name && keepsAttrs(attrs, kept))
  );

function keeps(wanted: Part[], found: Part[], schema: Schema, code = false): boolean {
  const before = joined(wanted, code);
  const after = joined(found, code);
  return (
    before.length === after.length &&
    before.every((part, index) => {
      const other = after[index]!;
      if ('text' in part) {
        return 'text' in other && part.text === other.text && keepsMarks(part, other);
      }
      return (
        !('text' in other) &&
        part.name === other.name &&
        keepsAttrs(part.attrs, other.attrs) &&
        keeps(part.children, other.children, schema, !!schema.nodes[part.name]?.spec.code)
      );
    })
  );
}

function convert(state: Uint8Array, schema: Schema): string {
  const doc = readState(state);
  try {
    const fragment = doc.getXmlFragment(YJS_FIELD);
    const wanted = partsOfState(fragment);
    if (wanted.length === 0) return EMPTY_BODY;

    const root = yXmlFragmentToProseMirrorRootNode(fragment, schema);
    root.check();
    const html = getHTMLFromFragment(root.content, schema);
    const reopened = createDocument(html, schema);
    if (
      !keeps(wanted, partsOfNode(reopened), schema) ||
      !keepsSavedContent(html, getHTMLFromFragment(reopened.content, schema))
    ) {
      throw new Unconvertible('The editor does not hold all of the state');
    }
    return html;
  } finally {
    doc.destroy();
  }
}

/** Null: the state cannot be saved as text without a loss. Nothing is changed. */
export function yjsStateToHtml(state: Uint8Array, schema: Schema): string | null {
  try {
    return convert(state, schema);
  } catch (error) {
    // Unreadable bytes and content outside the schema are both bad input
    console.warn('The state of a page cannot be converted to text:', error);
    return null;
  }
}
