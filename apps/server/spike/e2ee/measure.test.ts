/**
 * SPIKE (LD-19.1), never merged. Size and time of the envelope design.
 * A 50,000-word page, then 10,000 small edits. The outer doc is measured as the server
 * would store it (Y.encodeStateAsUpdate with the default gc on).
 * Results go to .tmp/reports/e2ee-spike-measure.json (path from MEASURE_OUT).
 */
import { it, expect } from 'vitest';
import { writeFileSync } from 'node:fs';
import * as Y from 'yjs';
import { EnvelopeBridge, type CompactionPolicy } from './bridge.js';
import { WorkspaceKey, sealEntry, openEntry, KIND_UPDATE } from './envelope.js';

const WORDS = 50_000;
const EDITS = 10_000;
const WORDS_PER_PARAGRAPH = 10;

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function buildPage(doc: Y.Doc): Y.XmlText[] {
  const fragment = doc.getXmlFragment('default');
  const texts: Y.XmlText[] = [];
  const paragraphs: Y.XmlElement[] = [];
  for (let p = 0; p < WORDS / WORDS_PER_PARAGRAPH; p += 1) {
    const el = new Y.XmlElement('paragraph');
    const words = Array.from({ length: WORDS_PER_PARAGRAPH }, (_, w) => `word${p}_${w}`);
    const text = new Y.XmlText(words.join(' '));
    el.insert(0, [text]);
    paragraphs.push(el);
    texts.push(text);
  }
  doc.transact(() => fragment.insert(0, paragraphs));
  return texts;
}

/** One small edit: insert or delete one character in a random paragraph. */
function edit(doc: Y.Doc, texts: Y.XmlText[], random: () => number): void {
  const text = texts[Math.floor(random() * texts.length)]!;
  doc.transact(() => {
    if (random() < 0.7 || text.length < 2) {
      text.insert(Math.floor(random() * text.length), 'x');
    } else {
      text.delete(Math.floor(random() * (text.length - 1)), 1);
    }
  });
}

interface Run {
  name: string;
  editsPerEntry: number;
  compaction: CompactionPolicy | null;
  storedBytes: number;
  entries: number;
  sealed: number;
  compactions: number;
  sealMsTotal: number;
  openMs: number;
  openEntries: number;
}

async function run(
  name: string,
  editsPerEntry: number,
  compaction: CompactionPolicy | null
): Promise<Run> {
  const key = await WorkspaceKey.import('org1', crypto.getRandomValues(new Uint8Array(32)));
  const outer = new Y.Doc(); // gc on, like the server document
  const inner = new Y.Doc();
  const bridge = new EnvelopeBridge({ outer, inner, key, batchMs: 0, compaction });
  const texts = buildPage(inner);
  await bridge.flush(); // the page as first written: one entry
  const random = rng(42);
  const t0 = performance.now();
  for (let i = 1; i <= EDITS; i += 1) {
    edit(inner, texts, random);
    if (i % editsPerEntry === 0) await bridge.flush();
  }
  await bridge.flush();
  await bridge.idle();
  const sealMsTotal = performance.now() - t0;
  const stored = Y.encodeStateAsUpdate(outer);

  // Time to open: a fresh device gets the stored outer state and rebuilds the inner doc.
  const t1 = performance.now();
  const outer2 = new Y.Doc();
  Y.applyUpdate(outer2, stored);
  const inner2 = new Y.Doc();
  const reader = new EnvelopeBridge({ outer: outer2, inner: inner2, key, batchMs: 0 });
  await reader.idle();
  const openMs = performance.now() - t1;
  expect(inner2.getXmlFragment('default').toString()).toBe(
    inner.getXmlFragment('default').toString()
  );
  const result: Run = {
    name,
    editsPerEntry,
    compaction,
    storedBytes: stored.length,
    entries: bridge.array.length,
    sealed: bridge.stats.sealed,
    compactions: bridge.stats.compactions,
    sealMsTotal: Math.round(sealMsTotal),
    openMs: Math.round(openMs),
    openEntries: reader.stats.opened,
  };
  bridge.destroy();
  reader.destroy();
  return result;
}

it('measures stored size, entry count and open time', async () => {
  // Plain reference: the same page and edits with no envelope.
  const plain = new Y.Doc();
  const texts = buildPage(plain);
  const initialPlain = Y.encodeStateAsUpdate(plain).length;
  const random = rng(42);
  for (let i = 0; i < EDITS; i += 1) edit(plain, texts, random);
  const plainState = Y.encodeStateAsUpdate(plain);
  const tp = performance.now();
  Y.applyUpdate(new Y.Doc(), plainState);
  const plainOpenMs = Math.round(performance.now() - tp);

  // Cost of one entry (HKDF + AES-GCM) for a small update.
  const key = await WorkspaceKey.import('org1', crypto.getRandomValues(new Uint8Array(32)));
  const small = new Uint8Array(40);
  const n = 2000;
  const ts = performance.now();
  for (let i = 0; i < n; i += 1) await sealEntry(key, KIND_UPDATE, small);
  const sealUs = Math.round(((performance.now() - ts) / n) * 1000);
  const entry = await sealEntry(key, KIND_UPDATE, small);
  const to = performance.now();
  for (let i = 0; i < n; i += 1) await openEntry(key, entry);
  const openUs = Math.round(((performance.now() - to) / n) * 1000);

  const runs: Run[] = [];
  runs.push(await run('no compaction, 1 edit per entry (worst case)', 1, null));
  runs.push(await run('no compaction, 10 edits per entry', 10, null));
  runs.push(
    await run('compaction at 100 entries', 1, {
      maxEntries: 100,
      maxBytes: Number.MAX_SAFE_INTEGER,
    })
  );
  runs.push(
    await run('compaction at 500 entries', 1, {
      maxEntries: 500,
      maxBytes: Number.MAX_SAFE_INTEGER,
    })
  );
  runs.push(
    await run('compaction at 2000 entries', 1, {
      maxEntries: 2000,
      maxBytes: Number.MAX_SAFE_INTEGER,
    })
  );
  runs.push(
    await run('compaction at 500 entries or 2x snapshot bytes', 1, {
      maxEntries: 500,
      maxBytes: 2 * initialPlain,
    })
  );

  const result = {
    words: WORDS,
    edits: EDITS,
    plain: { initialBytes: initialPlain, finalBytes: plainState.length, openMs: plainOpenMs },
    entryCost: { sealUs, openUs, overheadBytes: entry.length - small.length },
    runs,
    node: process.version,
  };
  const out = process.env.MEASURE_OUT;
  if (out) writeFileSync(out, JSON.stringify(result, null, 2));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}, 600_000);
