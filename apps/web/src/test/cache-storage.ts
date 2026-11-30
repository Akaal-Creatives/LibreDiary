/**
 * Minimal Cache API stand-in: happy-dom has no CacheStorage.
 */
export function createCacheStorage(): CacheStorage {
  const stores = new Map<string, Map<string, Response>>();
  const open = async (name: string): Promise<Cache> => {
    let store = stores.get(name);
    if (!store) {
      store = new Map();
      stores.set(name, store);
    }
    const s = store;
    const key = (req: RequestInfo | URL) =>
      typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
    return {
      match: async (req: RequestInfo | URL) => s.get(key(req))?.clone(),
      put: async (req: RequestInfo | URL, res: Response) => {
        s.set(key(req), res.clone());
      },
      delete: async (req: RequestInfo | URL) => s.delete(key(req)),
      keys: async () => [...s.keys()].map((k) => new Request(k)),
    } as unknown as Cache;
  };
  return {
    open,
    has: async (name: string) => stores.has(name),
    delete: async (name: string) => stores.delete(name),
    keys: async () => [...stores.keys()],
    match: async (req: RequestInfo | URL, options?: MultiCacheQueryOptions) => {
      const names = options?.cacheName ? [options.cacheName] : [...stores.keys()];
      for (const name of names) {
        if (!stores.has(name)) continue;
        const hit = await (await open(name)).match(req);
        if (hit) return hit;
      }
      return undefined;
    },
  } as unknown as CacheStorage;
}
