import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Schema } from '@tiptap/pm/model';

const create = vi.hoisted(() => vi.fn());
vi.mock('../versions.service', () => ({ versionsService: { createVersion: create } }));

import { snapshotBeforeReplacing } from '../live-snapshot';
import { blockEntriesOfDocument } from '../content-merge';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*', toDOM: () => ['p', 0] },
    text: {},
  },
});
const doc = (...texts: string[]) =>
  schema.node(
    'doc',
    null,
    texts.map((t) => schema.node('paragraph', null, [schema.text(t)]))
  );

beforeEach(() => {
  create.mockReset().mockResolvedValue({});
});

describe('snapshotBeforeReplacing', () => {
  it('makes no version when the choice only adds text', async () => {
    const page = doc('A');
    const keys = blockEntriesOfDocument(page).map((e) => e.key);
    await snapshotBeforeReplacing('o', 'p', page, [...keys, 'new']);
    expect(create).not.toHaveBeenCalled();
  });

  it('makes a version when the choice leaves out a block of the page', async () => {
    await snapshotBeforeReplacing('o', 'p', doc('A', 'B'), ['other']);
    expect(create).toHaveBeenCalledWith('o', 'p');
  });

  it('throws when the version was not made, so that nothing is replaced', async () => {
    create.mockRejectedValue(new Error('offline'));
    await expect(snapshotBeforeReplacing('o', 'p', doc('A'), [])).rejects.toThrow('offline');
  });
});
