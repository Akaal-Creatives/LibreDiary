// @vitest-environment jsdom
// The seed parses HTML with the browser DOM parser. jsdom parses HTML like a
// browser does; happy-dom drops or keeps nodes in ways a browser does not.
import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { Editor, getSchema } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import StarterKit from '@tiptap/starter-kit';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { seedYDocFromHtml, seedClientId, isEmptyHtml, YJS_FIELD } from '../seedYDoc';

const schema = getSchema([StarterKit]);

function textOf(doc: Y.Doc): string {
  return yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment(YJS_FIELD), schema).textContent;
}

describe('isEmptyHtml', () => {
  it.each(['', '   ', '<p></p>', '<p><br></p>', ' <p></p> '])('treats %j as empty', (html) => {
    expect(isEmptyHtml(html)).toBe(true);
  });

  it('treats real content as not empty', () => {
    expect(isEmptyHtml('<p>Hi</p>')).toBe(false);
  });
});

describe('seedClientId', () => {
  it('returns the same uint32 for the same HTML', () => {
    const id = seedClientId('<p>Hello</p>');
    expect(id).toBe(seedClientId('<p>Hello</p>'));
    expect(Number.isInteger(id)).toBe(true);
    expect(id).toBeGreaterThanOrEqual(0);
    expect(id).toBeLessThanOrEqual(0xffffffff);
  });

  it('returns a different value for different HTML', () => {
    expect(seedClientId('<p>A</p>')).not.toBe(seedClientId('<p>B</p>'));
  });
});

describe('seedYDocFromHtml', () => {
  it('writes the HTML into an empty doc', () => {
    const doc = new Y.Doc();
    expect(seedYDocFromHtml(doc, schema, '<h2>Title</h2><p>Body text</p>')).toBe(true);
    expect(textOf(doc)).toBe('TitleBody text');
    expect(doc.getXmlFragment(YJS_FIELD).length).toBe(2);
  });

  it('does not touch a doc that already has content', () => {
    const doc = new Y.Doc();
    seedYDocFromHtml(doc, schema, '<p>First</p>');
    expect(seedYDocFromHtml(doc, schema, '<p>Second</p>')).toBe(false);
    expect(textOf(doc)).toBe('First');
  });

  it('refuses empty HTML', () => {
    const doc = new Y.Doc();
    expect(seedYDocFromHtml(doc, schema, '<p></p>')).toBe(false);
    expect(doc.getXmlFragment(YJS_FIELD).length).toBe(0);
  });

  it('keeps the doc clientID of the caller', () => {
    const doc = new Y.Doc();
    const before = doc.clientID;
    seedYDocFromHtml(doc, schema, '<p>Body</p>');
    expect(doc.clientID).toBe(before);
  });

  it('does not duplicate content when two clients seed the same empty doc', () => {
    const html = '<p>Shared</p><ul><li><p>One</p></li></ul>';
    const a = new Y.Doc();
    const b = new Y.Doc();
    expect(seedYDocFromHtml(a, schema, html)).toBe(true);
    expect(seedYDocFromHtml(b, schema, html)).toBe(true);

    // Exchange updates in both directions, as the sync server does
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));

    expect(textOf(a)).toBe('SharedOne');
    expect(textOf(b)).toBe('SharedOne');
    expect(a.getXmlFragment(YJS_FIELD).length).toBe(2);
  });

  it('survives an encode and reload, as the server stores it', () => {
    const doc = new Y.Doc();
    seedYDocFromHtml(doc, schema, '<p>Persist me</p>');
    const stored = Y.encodeStateAsUpdate(doc);

    const reloaded = new Y.Doc();
    Y.applyUpdate(reloaded, stored);
    expect(textOf(reloaded)).toBe('Persist me');
  });

  it('shows the seed in a collaborative editor bound to the doc', () => {
    const doc = new Y.Doc();
    const editor = new Editor({
      extensions: [
        StarterKit.configure({ undoRedo: false }),
        Collaboration.configure({ document: doc }),
      ],
    });
    try {
      expect(
        seedYDocFromHtml(doc, editor.schema, '<h1>Heading</h1><p><strong>Bold</strong> text</p>')
      ).toBe(true);
      expect(editor.getHTML()).toBe('<h1>Heading</h1><p><strong>Bold</strong> text</p>');
    } finally {
      editor.destroy();
    }
  });
});
