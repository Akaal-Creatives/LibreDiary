// @vitest-environment jsdom
/**
 * SPIKE (LD-19.1), never merged. The Tiptap collaboration extension binds to the INNER doc,
 * unchanged, and two editors converge through the envelope bridge and a real server.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import {
  type Client,
  type SpikeServer,
  connectClient,
  contains,
  randomKey,
  startServer,
} from './harness.js';

const MARKER = 'TIPTAP-MARKER-91c2';
let srv: SpikeServer;
const clients: Client[] = [];
const editors: Editor[] = [];

beforeEach(async () => {
  srv = await startServer();
});
afterEach(async () => {
  editors.splice(0).forEach((e) => e.destroy());
  clients.splice(0).forEach((c) => c.destroy());
  await srv.close();
});

function editorOn(client: Client): Editor {
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: [
      StarterKit.configure({ undoRedo: false }),
      Collaboration.configure({ document: client.inner, field: 'default' }),
    ],
  });
  editors.push(editor);
  return editor;
}

it('two Tiptap editors on inner docs converge; the server holds no text', async () => {
  const key = randomKey();
  const a = await connectClient(srv, { key, batchMs: 20 });
  const b = await connectClient(srv, { key, batchMs: 20 });
  clients.push(a, b);
  await vi.waitFor(() => expect(a.provider.isSynced && b.provider.isSynced).toBe(true));
  const ea = editorOn(a);
  const eb = editorOn(b);

  ea.commands.insertContent(`<h2>Title ${MARKER}</h2><p>First from A</p>`);
  await vi.waitFor(() => expect(eb.getHTML()).toContain('First from A'), { timeout: 5000 });
  eb.commands.focus('end');
  eb.commands.insertContent('<p>Then from B</p>');
  ea.commands.focus('start');
  ea.commands.insertContent('Start ');
  await vi.waitFor(
    () => {
      expect(ea.getHTML()).toBe(eb.getHTML());
      expect(ea.getHTML()).toContain('Then from B');
      expect(ea.getHTML()).toContain('Start ');
    },
    { timeout: 5000 }
  );
  // No loop with live batch timers: the entry count holds still after convergence.
  await new Promise((r) => setTimeout(r, 200));
  const length = a.bridge.array.length;
  const sealed = a.bridge.stats.sealed + b.bridge.stats.sealed;
  await new Promise((r) => setTimeout(r, 500));
  expect(a.bridge.array.length).toBe(length);
  expect(b.bridge.array.length).toBe(length);
  expect(a.bridge.stats.sealed + b.bridge.stats.sealed).toBe(sealed);
  const doc = srv.server.hocuspocus.documents.values().next().value!;
  const { encodeStateAsUpdate } = await import('yjs');
  expect(contains(encodeStateAsUpdate(doc), MARKER)).toBe(false);
  expect(contains(encodeStateAsUpdate(a.inner), MARKER)).toBe(true); // control: the marker is real
});
