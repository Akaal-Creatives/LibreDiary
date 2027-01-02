/**
 * Where the bytes of a file are. storagePath is the address of a file, and sealed pages name it,
 * so it never changes. When the bytes are sealed again they go to a new object, and contentPath
 * names that object. replacedPath names the object before it, until that one is deleted.
 */
export function contentPathOf(file: { storagePath: string; contentPath?: string | null }): string {
  return file.contentPath ?? file.storagePath;
}

/** Each object in the storage that belongs to the file. */
export function objectsOf(file: {
  storagePath: string;
  contentPath?: string | null;
  replacedPath?: string | null;
}): string[] {
  return file.replacedPath ? [contentPathOf(file), file.replacedPath] : [contentPathOf(file)];
}

/** For Prisma: an answer of the API does not tell where the bytes moved to. */
export const WITHOUT_OBJECT_PATHS = { contentPath: true, replacedPath: true } as const;
