import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync, strToU8, type Zippable } from 'fflate';

export const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

/** Every file under a fixture folder, keyed by its path inside the zip. */
function fixtureEntries(folder: string): Record<string, Uint8Array> {
  const root = path.join(FIXTURES, folder);
  const out: Record<string, Uint8Array> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out[path.relative(root, full).split(path.sep).join('/')] = readFileSync(full);
    }
  };
  walk(root);
  return out;
}

export function zipOf(entries: Record<string, Uint8Array | string>): Uint8Array {
  const zippable: Zippable = {};
  for (const [name, data] of Object.entries(entries)) {
    zippable[name] = typeof data === 'string' ? strToU8(data) : data;
  }
  return zipSync(zippable);
}

export const fixtureZip = (folder: string) => zipOf(fixtureEntries(folder));
