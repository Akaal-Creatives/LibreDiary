// Small Yjs pages for tests of the offline check: one paragraph for each text.
import * as Y from 'yjs';

export const body = (doc: Y.Doc) => doc.getXmlFragment('default');

export function paragraph(text: string): Y.XmlElement {
  const element = new Y.XmlElement('paragraph');
  element.insert(0, [new Y.XmlText(text)]);
  return element;
}

export function pageOf(texts: string[]): Y.Doc {
  const doc = new Y.Doc();
  body(doc).insert(0, texts.map(paragraph));
  return doc;
}

export function copyOf(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

export function edit(doc: Y.Doc, index: number, text: string): void {
  const block = body(doc).get(index) as Y.XmlElement;
  const run = block.get(0) as Y.XmlText;
  run.delete(0, run.length);
  run.insert(0, text);
}

/** The base, a device that edited it offline, and the server that others edited. */
export function trio(start: string[]) {
  const base = pageOf(start);
  return { base, device: copyOf(base), server: copyOf(base) };
}
