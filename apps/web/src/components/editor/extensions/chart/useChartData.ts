import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import type { Ref } from 'vue';
import { applyViewToRows } from '@librediary/shared';
import type { ChartBlockConfig, DatabaseView, DatabaseWithRelations } from '@librediary/shared';
import { databasesService } from '@/services';
import { ApiError } from '@/services/api';
import { useDatabasesStore } from '@/stores/databases';

/** How often a visible chart reloads its database to pick up edits by other people. */
const CHART_REFRESH_MS = 30_000;

type ChartStatus =
  | 'unconfigured'
  | 'loading'
  | 'ready'
  | 'no-access'
  | 'database-missing'
  | 'view-missing'
  | 'error';

const NO_ACCESS_CODES = new Set(['UNAUTHORIZED', 'NOT_ORG_MEMBER', 'ORG_NOT_FOUND', 'FORBIDDEN']);

/**
 * One request per database at a time, shared by every chart on the page, so several
 * charts on one database (or a burst of refresh ticks) cost one API call.
 */
const inflight = new Map<string, Promise<{ database: DatabaseWithRelations }>>();

function fetchDatabaseShared(org: string, databaseId: string) {
  const key = `${org}:${databaseId}`;
  let request = inflight.get(key);
  if (!request) {
    request = databasesService.getDatabase(org, databaseId).finally(() => inflight.delete(key));
    inflight.set(key, request);
  }
  return request;
}

function statusForError(err: unknown): ChartStatus {
  if (err instanceof ApiError) {
    if (err.code === 'DATABASE_NOT_FOUND') return 'database-missing';
    if (NO_ACCESS_CODES.has(err.code)) return 'no-access';
  }
  return 'error';
}

/**
 * Load the database a chart block points at, apply the view's filters and sorts,
 * and keep it current. Data lives only in memory; the node stores ids, never rows.
 */
export function useChartData(config: Ref<ChartBlockConfig | null>, orgId: Ref<string | null>) {
  const databasesStore = useDatabasesStore();
  const database = shallowRef<DatabaseWithRelations | null>(null);
  const loadStatus = ref<ChartStatus>('unconfigured');
  const refreshFailed = ref(false);
  let requestSeq = 0;

  function setEmpty(next: ChartStatus) {
    database.value = null;
    loadStatus.value = next;
  }

  function onLoadError(err: unknown, silent: boolean) {
    const next = statusForError(err);
    if (next !== 'error') return setEmpty(next);
    console.error('Chart block: could not load database', err);
    // A failed background refresh keeps the last good data and says so.
    if (silent) refreshFailed.value = true;
    else setEmpty('error');
  }

  /** What to fetch, or the status to show when there is nothing to fetch. */
  function loadTarget(): { org: string; databaseId: string } | ChartStatus {
    const databaseId = config.value?.databaseId;
    if (!databaseId) return 'unconfigured';
    // A configured chart seen outside an organisation (a share-link reader): no data.
    return orgId.value ? { org: orgId.value, databaseId } : 'no-access';
  }

  async function fetchInto(org: string, databaseId: string, seq: number, silent: boolean) {
    try {
      const data = await fetchDatabaseShared(org, databaseId);
      if (seq !== requestSeq) return; // A newer request owns the state.
      database.value = data.database;
      loadStatus.value = 'ready';
      refreshFailed.value = false;
    } catch (err) {
      if (seq === requestSeq) onLoadError(err, silent);
    }
  }

  async function load(options: { silent?: boolean } = {}): Promise<void> {
    const seq = ++requestSeq;
    const target = loadTarget();
    if (typeof target === 'string') return setEmpty(target);
    const silent = options.silent === true && database.value?.id === target.databaseId;
    if (!silent) loadStatus.value = 'loading';
    await fetchInto(target.org, target.databaseId, seq, silent);
  }

  const view = computed<DatabaseView | null>(() => {
    const db = database.value;
    const viewId = config.value?.viewId;
    if (!db || !viewId) return null;
    return db.views.find((v) => v.id === viewId) ?? null;
  });

  const status = computed<ChartStatus>(() => {
    if (loadStatus.value !== 'ready') return loadStatus.value;
    if (!config.value?.viewId) return 'unconfigured';
    return view.value ? 'ready' : 'view-missing';
  });

  const rows = computed(() =>
    database.value && view.value ? applyViewToRows(database.value.rows, view.value.config) : []
  );

  // Reload when the block points at another database.
  watch(
    () => [config.value?.databaseId ?? null, orgId.value] as const,
    () => void load(),
    { immediate: true }
  );

  // Same-tab edits: the database store holds the open database; follow its changes.
  // Watch only the store's data, so a store copy left over from an earlier visit never
  // replaces a fresh fetch; the ids are compared when something changes.
  watch(
    () => [databasesStore.rows, databasesStore.views, databasesStore.properties] as const,
    ([liveRows, liveViews, liveProperties]) => {
      const db = database.value;
      if (!db || databasesStore.currentDatabaseId !== db.id) return;
      database.value = { ...db, rows: liveRows, views: liveViews, properties: liveProperties };
    },
    { deep: 3 }
  );

  let timer: ReturnType<typeof setInterval> | null = null;
  function onVisibility() {
    if (document.visibilityState === 'visible') void load({ silent: true });
  }
  onMounted(() => {
    timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load({ silent: true });
    }, CHART_REFRESH_MS);
    document.addEventListener('visibilitychange', onVisibility);
  });
  onBeforeUnmount(() => {
    if (timer) clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibility);
    requestSeq++; // Drop any reply still on its way.
  });

  return { database, view, rows, status, refreshFailed, reload: () => load() };
}
