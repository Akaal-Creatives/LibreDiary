import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import type {
  Database,
  DatabaseProperty,
  DatabaseView,
  DatabaseRow,
  DatabaseWithRelations,
  RecurrenceStatus,
  Automation,
  AutomationLog,
} from '@librediary/shared';
import { applyViewToRows } from '@librediary/shared';
import { databasesService } from '@/services';
import { ApiError } from '@/services/api';
import {
  applyOutbox,
  enqueueChange,
  listConflicts,
  listOutbox,
  countOfflineState,
  loadDatabaseSnapshot,
  newClientId,
  removeConflict,
  replayOutbox,
  saveDatabaseSnapshot,
  type DbConflictRecord,
  type NewDbOutboxEntry,
  type ReplayResult,
} from '@/services/database-offline';
import { canSaveLater } from '@/services/offline-errors';
import { getTemplate } from '@/components/database/databaseTemplates';
import type {
  CreateDatabaseServiceInput,
  UpdateDatabaseServiceInput,
  CreatePropertyServiceInput,
  UpdatePropertyServiceInput,
  CreateRowServiceInput,
  UpdateRowServiceInput,
  CreateViewServiceInput,
  UpdateViewServiceInput,
  CreateAutomationServiceInput,
  UpdateAutomationServiceInput,
} from '@/services';
import { useAuthStore } from './auth';
import { useToast } from '@/composables/useToast';
import { i18n } from '@/i18n';

/** First wait before a stopped replay tries again; it doubles up to the maximum. */
export const OUTBOX_RETRY_BASE_MS = 5_000;
const OUTBOX_RETRY_MAX_MS = 60_000;

export const useDatabasesStore = defineStore('databases', () => {
  // ===========================================
  // STATE
  // ===========================================

  const databases = ref<Map<string, Database>>(new Map());
  const currentDatabaseId = ref<string | null>(null);
  const properties = ref<DatabaseProperty[]>([]);
  const views = ref<DatabaseView[]>([]);
  const rows = ref<DatabaseRow[]>([]);
  const activeViewId = ref<string | null>(null);
  const loading = ref(false);
  const relatedDatabases = ref<Map<string, DatabaseWithRelations>>(new Map());
  const automations = ref<Automation[]>([]);
  /** Queued offline changes of the current database. */
  const pendingCount = ref(0);
  /** Cell values that offline edits of the current database overwrote (rule D2). */
  const conflicts = ref<DbConflictRecord[]>([]);
  /** The current database came from the local copy, not the server. */
  const fromLocalCopy = ref(false);
  /** Queued changes and conflicts of every database, for the header sync status. */
  const totalPending = ref(0);
  const totalConflicts = ref(0);
  let syncing: Promise<ReplayResult | null> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = OUTBOX_RETRY_BASE_MS;

  // ===========================================
  // GETTERS
  // ===========================================

  const currentDatabase = computed(() =>
    currentDatabaseId.value ? (databases.value.get(currentDatabaseId.value) ?? null) : null
  );

  const databaseList = computed(() => Array.from(databases.value.values()));

  const sortedProperties = computed(() =>
    [...properties.value].sort((a, b) => a.position - b.position)
  );

  const sortedRows = computed(() => [...rows.value].sort((a, b) => a.position - b.position));

  const activeView = computed(() => {
    if (!activeViewId.value) return views.value[0] ?? null;
    return views.value.find((v) => v.id === activeViewId.value) ?? views.value[0] ?? null;
  });

  const filteredAndSortedRows = computed(() =>
    applyViewToRows(rows.value, activeView.value?.config)
  );

  // ===========================================
  // HELPER FUNCTIONS
  // ===========================================

  function getOrgId(): string {
    const authStore = useAuthStore();
    if (!authStore.currentOrganizationId) {
      throw new Error('No organisation selected');
    }
    return authStore.currentOrganizationId;
  }

  function signedInUserId(): string | null {
    return useAuthStore().user?.id ?? null;
  }

  function isNetworkError(error: unknown): boolean {
    return error instanceof ApiError && error.code === 'NETWORK_ERROR';
  }

  /**
   * Show the queued changes and the conflicts of a database over the rows
   * from the server. Without a signed-in user there is no local store.
   */
  async function applyLocalState(orgId: string, databaseId: string): Promise<void> {
    const userId = signedInUserId();
    if (!userId) return;
    const [entries, found] = await Promise.all([
      listOutbox(userId, orgId, databaseId),
      listConflicts(userId, orgId, databaseId),
    ]);
    if (currentDatabaseId.value !== databaseId) return;
    rows.value = applyOutbox(rows.value, entries);
    pendingCount.value = entries.length;
    conflicts.value = found;
  }

  /** Count the queued changes and conflicts of every database again. */
  async function refreshTotals(): Promise<void> {
    const userId = signedInUserId();
    const counts = userId ? await countOfflineState(userId) : { pending: 0, conflicts: 0 };
    totalPending.value = counts.pending;
    totalConflicts.value = counts.conflicts;
  }

  function refreshTotalsInBackground(): void {
    refreshTotals().catch((error: unknown) => {
      console.error('Failed to count the offline database changes:', error);
    });
  }

  /**
   * Queue a change of the current database. When the browser says it is
   * online (the server may still be down), start a replay at once.
   */
  async function queueChange(entry: NewDbOutboxEntry): Promise<void> {
    const userId = signedInUserId();
    if (!userId) throw new Error('Not signed in');
    if (!(await enqueueChange(userId, entry))) throw new Error('Signed out during the change');
    pendingCount.value++;
    totalPending.value++;
    if (navigator.onLine) requestSync();
  }

  function setDatabaseData(db: DatabaseWithRelations) {
    databases.value.set(db.id, db);
    currentDatabaseId.value = db.id;
    properties.value = db.properties;
    views.value = db.views;
    rows.value = db.rows;
    if (!activeViewId.value && db.views.length > 0) {
      activeViewId.value = db.views[0]!.id;
    }
  }

  // ===========================================
  // API ACTIONS - DATABASE CRUD
  // ===========================================

  async function fetchDatabases(): Promise<void> {
    const orgId = getOrgId();
    loading.value = true;
    try {
      const data = await databasesService.listDatabases(orgId);
      databases.value.clear();
      for (const db of data.databases) {
        databases.value.set(db.id, db);
      }
    } finally {
      loading.value = false;
    }
  }

  /**
   * Load a database from the server and keep a local copy of it. With no
   * network, load the local copy instead. Queued changes show on top.
   */
  async function fetchDatabase(databaseId: string): Promise<DatabaseWithRelations> {
    const orgId = getOrgId();
    const userId = signedInUserId();
    loading.value = true;
    try {
      let database: DatabaseWithRelations;
      try {
        database = (await databasesService.getDatabase(orgId, databaseId)).database;
        fromLocalCopy.value = false;
        if (userId) {
          saveDatabaseSnapshot(userId, orgId, database).catch((error: unknown) => {
            console.warn('Failed to keep a local copy of the database:', error);
          });
        }
      } catch (error) {
        if (!isNetworkError(error) || !userId) throw error;
        const copy = await loadDatabaseSnapshot(userId, orgId, databaseId);
        if (!copy) throw error;
        database = copy;
        fromLocalCopy.value = true;
      }
      pendingCount.value = 0;
      conflicts.value = [];
      setDatabaseData(database);
      await applyLocalState(orgId, databaseId);
      if (!fromLocalCopy.value && pendingCount.value > 0) requestSync();
      return database;
    } finally {
      loading.value = false;
    }
  }

  function cancelRetry(): void {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    retryDelay = OUTBOX_RETRY_BASE_MS;
  }

  /** Try a stopped replay again later, waiting longer each time. */
  function scheduleRetry(): void {
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      requestSync();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, OUTBOX_RETRY_MAX_MS);
  }

  /** Tell the user about changes the server refused and values that were overwritten. */
  function reportReplay(result: ReplayResult): void {
    const toast = useToast();
    const { t } = i18n.global;
    if (result.dropped.length > 0) {
      toast.warning(t('databases.offline.dropped', result.dropped.length));
    }
    if (result.conflicts > 0) {
      toast.info(t('databases.offline.conflicts', result.conflicts));
    }
  }

  /** Start a replay in the background. Errors are logged; the retry timer tries again. */
  function requestSync(): void {
    syncOutbox().catch((error: unknown) => {
      console.error('Failed to send the offline database changes:', error);
      scheduleRetry();
    });
  }

  /**
   * Send the queued changes of every database, oldest first, until the
   * outbox is empty (changes queued during a replay go in the next round).
   * Only one replay runs at a time. A replay that stops tries again on a
   * timer. Resolves null when offline or signed out.
   */
  function syncOutbox(): Promise<ReplayResult | null> {
    if (syncing) return syncing;
    syncing = (async () => {
      const userId = signedInUserId();
      if (!userId || !navigator.onLine) return null;
      const total: ReplayResult = { applied: [], dropped: [], conflicts: 0, stopped: false };
      for (;;) {
        const round = await replayOutbox(userId);
        total.applied.push(...round.applied);
        total.dropped.push(...round.dropped);
        total.conflicts += round.conflicts;
        if (round.stopped) {
          total.stopped = true;
          break;
        }
        if (round.applied.length + round.dropped.length === 0) break;
      }
      if (total.stopped) scheduleRetry();
      else cancelRetry();

      const dbId = currentDatabaseId.value;
      const touched = [...total.applied, ...total.dropped.map((d) => d.entry)].some(
        (e) => e.databaseId === dbId
      );
      if (dbId && touched) await reloadRows(dbId);
      reportReplay(total);
      return total;
    })().finally(() => {
      syncing = null;
      refreshTotalsInBackground();
    });
    return syncing;
  }

  /** Forget a conflict: the value that won stays. */
  async function dismissConflict(key: string): Promise<void> {
    const userId = signedInUserId();
    if (!userId) throw new Error('Not signed in');
    await removeConflict(userId, key);
    conflicts.value = conflicts.value.filter((c) => c.key !== key);
    refreshTotalsInBackground();
  }

  /** Put the overwritten value back, then forget the conflict. */
  async function restoreConflict(conflict: DbConflictRecord): Promise<void> {
    await updateRowCell(conflict.rowId, conflict.propertyId, conflict.overwritten);
    await dismissConflict(conflict.key);
  }

  async function fetchRelatedDatabase(databaseId: string): Promise<DatabaseWithRelations> {
    if (relatedDatabases.value.has(databaseId)) {
      return relatedDatabases.value.get(databaseId)!;
    }
    const orgId = getOrgId();
    const data = await databasesService.getDatabase(orgId, databaseId);
    relatedDatabases.value.set(databaseId, data.database);
    return data.database;
  }

  async function createDatabase(input: CreateDatabaseServiceInput): Promise<DatabaseWithRelations> {
    const orgId = getOrgId();
    loading.value = true;
    try {
      const data = await databasesService.createDatabase(orgId, input);
      setDatabaseData(data.database);
      return data.database;
    } finally {
      loading.value = false;
    }
  }

  async function createDatabaseFromTemplate(templateId: string): Promise<DatabaseWithRelations> {
    const template = getTemplate(templateId);
    const name = template && templateId !== 'blank' ? template.name : 'Untitled Database';
    const db = await createDatabase({ name });

    if (template && template.properties.length > 0) {
      const orgId = getOrgId();
      for (const prop of template.properties) {
        const data = await databasesService.createProperty(orgId, db.id, {
          name: prop.name,
          type: prop.type,
          config: prop.config,
        });
        properties.value.push(data.property);
      }
    }

    return db;
  }

  async function updateDatabase(
    databaseId: string,
    input: UpdateDatabaseServiceInput
  ): Promise<Database> {
    const orgId = getOrgId();
    const data = await databasesService.updateDatabase(orgId, databaseId, input);
    databases.value.set(databaseId, data.database);
    return data.database;
  }

  async function deleteDatabase(databaseId: string): Promise<void> {
    const orgId = getOrgId();
    await databasesService.deleteDatabase(orgId, databaseId);
    databases.value.delete(databaseId);
    if (currentDatabaseId.value === databaseId) {
      currentDatabaseId.value = null;
      properties.value = [];
      views.value = [];
      rows.value = [];
      activeViewId.value = null;
    }
  }

  // ===========================================
  // API ACTIONS - PROPERTY MANAGEMENT
  // ===========================================

  async function createProperty(input: CreatePropertyServiceInput): Promise<DatabaseProperty> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    const data = await databasesService.createProperty(orgId, dbId, input);
    properties.value.push(data.property);
    return data.property;
  }

  async function updateProperty(
    propertyId: string,
    input: UpdatePropertyServiceInput
  ): Promise<DatabaseProperty> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    const data = await databasesService.updateProperty(orgId, dbId, propertyId, input);
    const idx = properties.value.findIndex((p) => p.id === propertyId);
    if (idx !== -1) {
      properties.value[idx] = data.property;
    }
    return data.property;
  }

  async function deleteProperty(propertyId: string): Promise<void> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    await databasesService.deleteProperty(orgId, dbId, propertyId);
    properties.value = properties.value.filter((p) => p.id !== propertyId);
    // Strip property from row cells
    for (const row of rows.value) {
      const cells = row.cells as Record<string, unknown>;
      if (propertyId in cells) {
        const { [propertyId]: _, ...rest } = cells;
        row.cells = rest;
      }
    }
  }

  async function reorderProperties(orderedIds: string[]): Promise<void> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    await databasesService.reorderProperties(orgId, dbId, orderedIds);
    // Update local positions
    properties.value = orderedIds
      .map((id, idx) => {
        const prop = properties.value.find((p) => p.id === id);
        return prop ? { ...prop, position: idx } : null;
      })
      .filter((p): p is DatabaseProperty => p !== null);
  }

  // ===========================================
  // API ACTIONS - ROW CRUD
  // ===========================================

  /**
   * Create a row. The row id and the Idempotency-Key are made here, so a
   * retry of a request that reached the server makes no second row. With no
   * network, over the rate limit, or when changes are already queued, the row is queued and shows
   * at once.
   */
  async function createRow(input?: CreateRowServiceInput): Promise<DatabaseRow> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    const id = newClientId();
    const idempotencyKey = newClientId();
    const cells = input?.cells ?? {};
    if (pendingCount.value === 0) {
      try {
        const data = await databasesService.createRow(orgId, dbId, { id, cells }, idempotencyKey);
        rows.value.push(data.row);
        return data.row;
      } catch (error) {
        if (!canSaveLater(error)) throw error;
      }
    }
    const now = new Date().toISOString();
    const row: DatabaseRow = {
      id,
      databaseId: dbId,
      position: rows.value.reduce((max, r) => Math.max(max, r.position), -1) + 1,
      cells,
      version: 0,
      createdById: signedInUserId() ?? '',
      createdAt: now,
      updatedAt: now,
      recurrenceRule: null,
      recurrenceStatus: null,
      nextOccurrenceAt: null,
      recurrenceParentId: null,
    };
    await queueChange({
      kind: 'create',
      orgId,
      databaseId: dbId,
      rowId: id,
      row,
      idempotencyKey,
      queuedAt: now,
    });
    rows.value.push(row);
    return row;
  }

  /** Queue a cell update with the values it started from (rule D2). */
  async function queueRowUpdate(
    orgId: string,
    dbId: string,
    before: DatabaseRow,
    cells: Record<string, unknown>
  ): Promise<DatabaseRow> {
    const baseCells = Object.fromEntries(
      Object.keys(cells).map((k) => [k, (before.cells as Record<string, unknown>)[k] ?? null])
    );
    await queueChange({
      kind: 'update',
      orgId,
      databaseId: dbId,
      rowId: before.id,
      cells,
      baseVersion: before.version ?? 0,
      baseCells,
      queuedAt: new Date().toISOString(),
    });
    const updated = { ...before, cells: { ...before.cells, ...cells } };
    patchRow(updated);
    return updated;
  }

  async function updateRow(rowId: string, input: UpdateRowServiceInput): Promise<DatabaseRow> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    const before = rows.value.find((r) => r.id === rowId);
    const cells = input.cells ?? {};
    if (pendingCount.value > 0) {
      if (!before) throw new Error(`Row ${rowId} is not loaded`);
      return queueRowUpdate(orgId, dbId, before, cells);
    }
    let data;
    try {
      data = await databasesService.updateRow(orgId, dbId, rowId, input);
    } catch (error) {
      if (!canSaveLater(error) || !before) throw error;
      return queueRowUpdate(orgId, dbId, before, cells);
    }
    await applySavedRow(dbId, before, data.row);
    return data.row;
  }

  /** Put a row the server saved into the list. */
  async function applySavedRow(
    dbId: string,
    before: DatabaseRow | undefined,
    saved: DatabaseRow
  ): Promise<void> {
    patchRow(saved);
    // Repeat on completion: the server made the next row and moved the series to it
    if (before?.recurrenceRule && saved.recurrenceRule === null) {
      await reloadRows(dbId);
    }
  }

  /**
   * Update several rows in one request. The server saves all of them or none,
   * so on an error the store keeps its rows unchanged.
   */
  async function bulkUpdateRows(
    items: ReadonlyArray<{ rowId: string; cells: Record<string, unknown> }>
  ): Promise<DatabaseRow[]> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    const data = await databasesService.bulkUpdateRows(orgId, dbId, items);
    let seriesMoved = false;
    for (const updated of data.rows) {
      const idx = rows.value.findIndex((r) => r.id === updated.id);
      if (idx === -1) continue;
      if (rows.value[idx]!.recurrenceRule && updated.recurrenceRule === null) seriesMoved = true;
      rows.value[idx] = updated;
    }
    // Repeat on completion: the server made the next row and moved the series to it
    if (seriesMoved) await reloadRows(dbId);
    return data.rows;
  }

  /** Load the rows again without the loading state of fetchDatabase. */
  async function reloadRows(databaseId: string): Promise<void> {
    const orgId = getOrgId();
    const data = await databasesService.getDatabase(orgId, databaseId);
    if (currentDatabaseId.value !== databaseId) return;
    rows.value = data.database.rows;
    const userId = signedInUserId();
    if (userId) {
      saveDatabaseSnapshot(userId, orgId, data.database).catch((error: unknown) => {
        console.warn('Failed to keep a local copy of the database:', error);
      });
    }
    await applyLocalState(orgId, databaseId);
  }

  async function updateRowCell(
    rowId: string,
    propertyId: string,
    value: unknown
  ): Promise<DatabaseRow> {
    return updateRow(rowId, { cells: { [propertyId]: value } });
  }

  async function deleteRow(rowId: string): Promise<void> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    let queue = pendingCount.value > 0;
    if (!queue) {
      try {
        await databasesService.deleteRow(orgId, dbId, rowId);
      } catch (error) {
        if (!canSaveLater(error)) throw error;
        queue = true;
      }
    }
    if (queue) {
      await queueChange({
        kind: 'delete',
        orgId,
        databaseId: dbId,
        rowId,
        queuedAt: new Date().toISOString(),
      });
    }
    rows.value = rows.value.filter((r) => r.id !== rowId);
  }

  async function reorderRows(orderedIds: string[]): Promise<void> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    await databasesService.reorderRows(orgId, dbId, orderedIds);
    rows.value = orderedIds
      .map((id, idx) => {
        const row = rows.value.find((r) => r.id === id);
        return row ? { ...row, position: idx } : null;
      })
      .filter((r): r is DatabaseRow => r !== null);
  }

  async function bulkDeleteRows(rowIds: string[]): Promise<number> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    const data = await databasesService.bulkDeleteRows(orgId, dbId, rowIds);
    const deleteSet = new Set(rowIds);
    rows.value = rows.value.filter((r) => !deleteSet.has(r.id));
    return data.count;
  }

  function patchRow(updated: DatabaseRow) {
    const idx = rows.value.findIndex((r) => r.id === updated.id);
    if (idx !== -1) rows.value[idx] = updated;
  }

  async function setRowRecurrence(rowId: string, rule: string): Promise<DatabaseRow> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    const data = await databasesService.setRowRecurrence(orgId, dbId, rowId, {
      recurrenceRule: rule,
    });
    patchRow(data.row);
    return data.row;
  }

  async function skipRowOccurrence(rowId: string): Promise<DatabaseRow> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    const data = await databasesService.skipRowOccurrence(orgId, dbId, rowId);
    patchRow(data.row);
    return data.row;
  }

  async function setRowRecurrenceStatus(
    rowId: string,
    status: RecurrenceStatus
  ): Promise<DatabaseRow> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    const data = await databasesService.setRowRecurrenceStatus(orgId, dbId, rowId, { status });
    patchRow(data.row);
    return data.row;
  }

  // ===========================================
  // API ACTIONS - VIEW MANAGEMENT
  // ===========================================

  async function createView(input: CreateViewServiceInput): Promise<DatabaseView> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    const data = await databasesService.createView(orgId, dbId, input);
    views.value.push(data.view);
    return data.view;
  }

  async function updateView(viewId: string, input: UpdateViewServiceInput): Promise<DatabaseView> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    const data = await databasesService.updateView(orgId, dbId, viewId, input);
    const idx = views.value.findIndex((v) => v.id === viewId);
    if (idx !== -1) {
      views.value[idx] = data.view;
    }
    return data.view;
  }

  async function deleteView(viewId: string): Promise<void> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    await databasesService.deleteView(orgId, dbId, viewId);
    views.value = views.value.filter((v) => v.id !== viewId);
    if (activeViewId.value === viewId) {
      activeViewId.value = views.value[0]?.id ?? null;
    }
  }

  async function reorderViews(orderedIds: string[]): Promise<void> {
    const orgId = getOrgId();
    const dbId = currentDatabaseId.value!;
    await databasesService.reorderViews(orgId, dbId, orderedIds);
    views.value = orderedIds
      .map((id, idx) => {
        const view = views.value.find((v) => v.id === id);
        return view ? { ...view, position: idx } : null;
      })
      .filter((v): v is DatabaseView => v !== null);
  }

  function setActiveView(viewId: string) {
    activeViewId.value = viewId;
  }

  // ===========================================
  // AUTOMATIONS
  // ===========================================

  async function fetchAutomations() {
    const orgId = useAuthStore().currentOrganizationId;
    if (!orgId || !currentDatabaseId.value) return;
    const res = await databasesService.listAutomations(orgId, currentDatabaseId.value);
    automations.value = res.data;
  }

  async function createAutomation(input: CreateAutomationServiceInput) {
    const orgId = useAuthStore().currentOrganizationId;
    if (!orgId || !currentDatabaseId.value) return;
    const res = await databasesService.createAutomation(orgId, currentDatabaseId.value, input);
    automations.value.push(res.data);
    return res.data;
  }

  async function updateAutomation(automationId: string, input: UpdateAutomationServiceInput) {
    const orgId = useAuthStore().currentOrganizationId;
    if (!orgId || !currentDatabaseId.value) return;
    const res = await databasesService.updateAutomation(
      orgId,
      currentDatabaseId.value,
      automationId,
      input
    );
    const idx = automations.value.findIndex((a) => a.id === automationId);
    if (idx !== -1) automations.value[idx] = res.data;
    return res.data;
  }

  async function deleteAutomation(automationId: string) {
    const orgId = useAuthStore().currentOrganizationId;
    if (!orgId || !currentDatabaseId.value) return;
    await databasesService.deleteAutomation(orgId, currentDatabaseId.value, automationId);
    automations.value = automations.value.filter((a) => a.id !== automationId);
  }

  async function fetchAutomationLogs(automationId: string, limit = 50): Promise<AutomationLog[]> {
    const orgId = useAuthStore().currentOrganizationId;
    if (!orgId || !currentDatabaseId.value) return [];
    const res = await databasesService.getAutomationLogs(
      orgId,
      currentDatabaseId.value,
      automationId,
      limit
    );
    return res.data;
  }

  // ===========================================
  // RESET
  // ===========================================

  function reset() {
    databases.value.clear();
    currentDatabaseId.value = null;
    properties.value = [];
    views.value = [];
    rows.value = [];
    activeViewId.value = null;
    relatedDatabases.value.clear();
    automations.value = [];
    pendingCount.value = 0;
    conflicts.value = [];
    fromLocalCopy.value = false;
    totalPending.value = 0;
    totalConflicts.value = 0;
    cancelRetry();
  }

  return {
    // State
    databases,
    currentDatabaseId,
    properties,
    views,
    rows,
    activeViewId,
    loading,
    relatedDatabases,
    automations,
    pendingCount,
    conflicts,
    fromLocalCopy,
    totalPending,
    totalConflicts,
    // Getters
    currentDatabase,
    databaseList,
    sortedProperties,
    sortedRows,
    activeView,
    filteredAndSortedRows,
    // API Actions - Database
    fetchDatabases,
    fetchDatabase,
    fetchRelatedDatabase,
    reloadRows,
    createDatabaseFromTemplate,
    createDatabase,
    updateDatabase,
    deleteDatabase,
    // API Actions - Properties
    createProperty,
    updateProperty,
    deleteProperty,
    reorderProperties,
    // API Actions - Rows
    createRow,
    updateRow,
    bulkUpdateRows,
    updateRowCell,
    deleteRow,
    reorderRows,
    bulkDeleteRows,
    setRowRecurrence,
    skipRowOccurrence,
    setRowRecurrenceStatus,
    // Offline
    syncOutbox,
    dismissConflict,
    refreshTotals,
    restoreConflict,
    // API Actions - Views
    createView,
    updateView,
    deleteView,
    reorderViews,
    setActiveView,
    // API Actions - Automations
    fetchAutomations,
    createAutomation,
    updateAutomation,
    deleteAutomation,
    fetchAutomationLogs,
    // Reset
    reset,
  };
});
