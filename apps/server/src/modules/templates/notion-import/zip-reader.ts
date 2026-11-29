/**
 * Read a Notion export zip into memory, with guards against hostile archives.
 *
 * Nothing is written to disk. Every entry is inflated through fflate's streaming
 * API so the byte limits count real output, not the sizes the zip header claims.
 */
import { Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';

export interface ZipLimits {
  /** Most entries allowed, folders included. */
  maxEntries: number;
  /** Most inflated bytes for one entry. */
  maxEntryBytes: number;
  /** Most inflated bytes for the whole archive, nested zip included. */
  maxTotalBytes: number;
}

const NOTION_ZIP_LIMITS: ZipLimits = {
  maxEntries: 2000,
  maxEntryBytes: 20 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
};

export type ZipErrorCode = 'NOT_A_ZIP' | 'ZIP_UNSAFE_PATH' | 'ZIP_TOO_LARGE' | 'ZIP_TOO_MANY_FILES';

export class ZipImportError extends Error {
  constructor(
    public readonly code: ZipErrorCode,
    message: string
  ) {
    super(message);
    this.name = code;
  }
}

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const EMPTY_ZIP_MAGIC = [0x50, 0x4b, 0x05, 0x06];

function startsWith(buf: Uint8Array, magic: number[]): boolean {
  return magic.every((byte, i) => buf[i] === byte);
}

/**
 * Refuse any name that could leave the archive root if someone extracted it:
 * absolute paths, drive letters, backslashes, NUL bytes and `..` segments.
 */
export function assertSafeEntryName(name: string): void {
  const unsafe =
    name.length === 0 ||
    name.includes('\0') ||
    name.includes('\\') ||
    name.startsWith('/') ||
    /^[a-zA-Z]:/.test(name) ||
    name.split('/').some((segment) => segment === '..');
  if (unsafe) {
    throw new ZipImportError('ZIP_UNSAFE_PATH', `Unsafe path in zip: ${JSON.stringify(name)}`);
  }
}

interface Budget {
  entries: number;
  bytes: number;
}

function inflateAll(buf: Uint8Array, limits: ZipLimits, budget: Budget): Map<string, Uint8Array> {
  if (!startsWith(buf, ZIP_MAGIC) && !startsWith(buf, EMPTY_ZIP_MAGIC)) {
    throw new ZipImportError('NOT_A_ZIP', 'The file is not a zip archive');
  }

  const files = new Map<string, Uint8Array>();
  let failure: Error | null = null;

  const unzip = new Unzip((entry) => {
    if (failure) return;
    try {
      assertSafeEntryName(entry.name);
      budget.entries += 1;
      if (budget.entries > limits.maxEntries) {
        throw new ZipImportError(
          'ZIP_TOO_MANY_FILES',
          `The zip holds more than ${limits.maxEntries} files`
        );
      }
    } catch (error) {
      failure = error as Error;
      entry.terminate();
      return;
    }

    if (entry.name.endsWith('/')) return; // folder entry: nothing to read

    const chunks: Uint8Array[] = [];
    let entryBytes = 0;
    entry.ondata = (err, chunk, final) => {
      if (failure) return;
      if (err) {
        failure = new ZipImportError('NOT_A_ZIP', `Could not read ${entry.name} from the zip`);
        return;
      }
      entryBytes += chunk.length;
      budget.bytes += chunk.length;
      if (entryBytes > limits.maxEntryBytes || budget.bytes > limits.maxTotalBytes) {
        failure = new ZipImportError('ZIP_TOO_LARGE', 'The zip unpacks to more data than allowed');
        entry.terminate();
        return;
      }
      chunks.push(chunk);
      if (final) files.set(entry.name, concat(chunks, entryBytes));
    };
    entry.start();
  });
  unzip.register(UnzipInflate);
  unzip.register(UnzipPassThrough);

  try {
    unzip.push(buf, true);
  } catch (error) {
    if (failure) throw failure;
    if (error instanceof ZipImportError) throw error;
    throw new ZipImportError('NOT_A_ZIP', 'The zip archive is damaged or uses an unknown format');
  }
  if (failure) throw failure;
  return files;
}

function concat(chunks: Uint8Array[], length: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Entries Notion or the OS add that carry no content. */
function isJunk(name: string): boolean {
  return name.startsWith('__MACOSX/') || name.split('/').pop() === '.DS_Store';
}

/**
 * Inflate the export. Notion wraps large exports in a zip of zips
 * (`Export-…-Part-1.zip`): when the outer archive holds only zips, each inner
 * zip is read one level deep, sharing the same byte and entry budget.
 */
export function readNotionZip(
  buf: Uint8Array,
  limits: ZipLimits = NOTION_ZIP_LIMITS
): Map<string, Uint8Array> {
  const budget: Budget = { entries: 0, bytes: 0 };
  const outer = inflateAll(buf, limits, budget);
  for (const name of outer.keys()) if (isJunk(name)) outer.delete(name);

  const names = [...outer.keys()];
  const allZips = names.length > 0 && names.every((n) => n.toLowerCase().endsWith('.zip'));
  if (!allZips) return outer;

  const merged = new Map<string, Uint8Array>();
  for (const name of names.sort()) {
    const inner = inflateAll(outer.get(name)!, limits, budget);
    for (const [innerName, data] of inner) {
      if (isJunk(innerName)) continue;
      if (innerName.toLowerCase().endsWith('.zip')) {
        throw new ZipImportError('NOT_A_ZIP', 'Zip files nested more than one level are refused');
      }
      merged.set(innerName, data);
    }
  }
  return merged;
}
