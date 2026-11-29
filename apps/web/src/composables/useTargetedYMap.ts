import { ref, onUnmounted } from 'vue';
import type { Ref } from 'vue';
import type * as Y from 'yjs';

/** The part of a zod schema this composable needs. */
interface EntrySchema<T> {
  safeParse(
    value: unknown
  ): { success: true; data: T } | { success: false; error: { message: string } };
}

export interface UseTargetedYMapOptions<T> {
  ydoc: Y.Doc;
  /** Name of the flat root map in the Y.Doc. */
  mapName: string;
  /** What the entries belong to, such as an image src or `{fileId}:{pageNumber}`. */
  targetKey: string;
  /** Entries come from the shared document, so each one is parsed before use. */
  schema: EntrySchema<T>;
}

const SEPARATOR = '|';

/** Map key of one entry. Entry ids never contain the separator. */
export function targetedEntryKey(targetKey: string, entryId: string): string {
  if (entryId.includes(SEPARATOR)) {
    throw new Error(`Entry id must not contain "${SEPARATOR}": ${entryId}`);
  }
  return `${targetKey}${SEPARATOR}${entryId}`;
}

function entryTarget(entryKey: string): string | null {
  const at = entryKey.lastIndexOf(SEPARATOR);
  return at < 0 ? null : entryKey.slice(0, at);
}

/**
 * The entries of one target in a flat Y.Map, kept in sync with every client.
 *
 * One flat map per kind of entry, so two clients that add the first entry of
 * a new target at the same time cannot overwrite each other's container map.
 * ```
 * Y.Doc
 *   └─ Y.Map(mapName)
 *       └─ "{targetKey}|{entryId}" → JSON string of the entry
 * ```
 * Entries that do not parse are left out with a console warning.
 */
export function useTargetedYMap<T extends { id: string; createdAt: string }>(
  options: UseTargetedYMapOptions<T>
) {
  const { ydoc, mapName, targetKey, schema } = options;
  const items = ref<T[]>([]) as Ref<T[]>;
  const rootMap = ydoc.getMap<unknown>(mapName);

  function readEntry(key: string, value: unknown): T | null {
    if (typeof value !== 'string') {
      console.warn(`[${mapName}] ignored non-string entry ${key}`);
      return null;
    }
    let json: unknown;
    try {
      json = JSON.parse(value);
    } catch {
      console.warn(`[${mapName}] ignored entry ${key}: not JSON`);
      return null;
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      console.warn(`[${mapName}] ignored entry ${key}: ${parsed.error.message}`);
      return null;
    }
    return parsed.data;
  }

  function syncFromYjs() {
    const result: T[] = [];
    rootMap.forEach((value, key) => {
      if (entryTarget(key) !== targetKey) return;
      const entry = readEntry(key, value);
      if (entry) result.push(entry);
    });
    // Creation time, then id: the same order on every client
    result.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    items.value = result;
  }

  function set(entry: T) {
    rootMap.set(targetedEntryKey(targetKey, entry.id), JSON.stringify(entry));
  }

  /** Write an entry only if it still exists; another client may have deleted it. */
  function update(entry: T) {
    if (rootMap.has(targetedEntryKey(targetKey, entry.id))) set(entry);
  }

  function remove(entryId: string) {
    rootMap.delete(targetedEntryKey(targetKey, entryId));
  }

  function handleChange(event: Y.YMapEvent<unknown>) {
    for (const key of event.keysChanged) {
      if (entryTarget(key) === targetKey) {
        syncFromYjs();
        return;
      }
    }
  }

  rootMap.observe(handleChange);
  syncFromYjs();

  onUnmounted(() => {
    rootMap.unobserve(handleChange);
  });

  return { items, set, update, remove };
}
