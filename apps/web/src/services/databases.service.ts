import { api } from './api';
import type {
  Database,
  DatabaseProperty,
  DatabaseView,
  DatabaseRow,
  DatabaseWithRelations,
  PropertyType,
  ViewType,
  RecurrenceStatus,
  Automation,
  AutomationLog,
  AutomationTriggerType,
  AutomationActionType,
} from '@librediary/shared';

// ===========================================
// TYPES
// ===========================================

export interface CreateDatabaseInput {
  name: string;
  pageId?: string;
}

export interface UpdateDatabaseInput {
  name?: string;
  pageId?: string | null;
}

export interface CreatePropertyInput {
  name: string;
  type: PropertyType;
  config?: Record<string, unknown>;
}

export interface UpdatePropertyInput {
  name?: string;
  type?: PropertyType;
  config?: Record<string, unknown> | null;
}

export interface CreateRowInput {
  cells?: Record<string, unknown>;
}

export interface UpdateRowInput {
  cells?: Record<string, unknown>;
}

export interface CreateViewInput {
  name: string;
  type: ViewType;
  config?: Record<string, unknown>;
}

export interface UpdateViewInput {
  name?: string;
  type?: ViewType;
  config?: Record<string, unknown> | null;
}

export interface SetRecurrenceInput {
  recurrenceRule: string;
}

export interface SetRecurrenceStatusInput {
  status: RecurrenceStatus;
}

export interface CreateAutomationInput {
  name: string;
  triggerType: AutomationTriggerType;
  triggerConfig?: { propertyId?: string; matchValue?: string; daysBeforeDate?: number };
  actionType: AutomationActionType;
  actionConfig?: { propertyId?: string; value?: unknown; message?: string; pageTitle?: string };
}

export interface UpdateAutomationInput {
  name?: string;
  isEnabled?: boolean;
  triggerType?: AutomationTriggerType;
  triggerConfig?: { propertyId?: string; matchValue?: string; daysBeforeDate?: number } | null;
  actionType?: AutomationActionType;
  actionConfig?: {
    propertyId?: string;
    value?: unknown;
    message?: string;
    pageTitle?: string;
  } | null;
}

// ===========================================
// SERVICE
// ===========================================

export const databasesService = {
  // --- Database CRUD ---

  async createDatabase(
    orgId: string,
    input: CreateDatabaseInput
  ): Promise<{ database: DatabaseWithRelations }> {
    return api.post<{ database: DatabaseWithRelations }>(
      `/organizations/${orgId}/databases`,
      input
    );
  },

  async listDatabases(orgId: string): Promise<{ databases: Database[] }> {
    return api.get<{ databases: Database[] }>(`/organizations/${orgId}/databases`);
  },

  async getDatabase(
    orgId: string,
    databaseId: string
  ): Promise<{ database: DatabaseWithRelations }> {
    return api.get<{ database: DatabaseWithRelations }>(
      `/organizations/${orgId}/databases/${databaseId}`
    );
  },

  async updateDatabase(
    orgId: string,
    databaseId: string,
    input: UpdateDatabaseInput
  ): Promise<{ database: Database }> {
    return api.patch<{ database: Database }>(
      `/organizations/${orgId}/databases/${databaseId}`,
      input
    );
  },

  async deleteDatabase(orgId: string, databaseId: string): Promise<{ message: string }> {
    return api.delete<{ message: string }>(`/organizations/${orgId}/databases/${databaseId}`);
  },

  // --- Property Management ---

  async createProperty(
    orgId: string,
    databaseId: string,
    input: CreatePropertyInput
  ): Promise<{ property: DatabaseProperty }> {
    return api.post<{ property: DatabaseProperty }>(
      `/organizations/${orgId}/databases/${databaseId}/properties`,
      input
    );
  },

  async updateProperty(
    orgId: string,
    databaseId: string,
    propertyId: string,
    input: UpdatePropertyInput
  ): Promise<{ property: DatabaseProperty }> {
    return api.patch<{ property: DatabaseProperty }>(
      `/organizations/${orgId}/databases/${databaseId}/properties/${propertyId}`,
      input
    );
  },

  async deleteProperty(
    orgId: string,
    databaseId: string,
    propertyId: string
  ): Promise<{ message: string }> {
    return api.delete<{ message: string }>(
      `/organizations/${orgId}/databases/${databaseId}/properties/${propertyId}`
    );
  },

  async reorderProperties(
    orgId: string,
    databaseId: string,
    orderedIds: string[]
  ): Promise<{ message: string }> {
    return api.post<{ message: string }>(
      `/organizations/${orgId}/databases/${databaseId}/properties/reorder`,
      { orderedIds }
    );
  },

  // --- Row CRUD ---

  async createRow(
    orgId: string,
    databaseId: string,
    input: CreateRowInput
  ): Promise<{ row: DatabaseRow }> {
    return api.post<{ row: DatabaseRow }>(
      `/organizations/${orgId}/databases/${databaseId}/rows`,
      input
    );
  },

  async updateRow(
    orgId: string,
    databaseId: string,
    rowId: string,
    input: UpdateRowInput
  ): Promise<{ row: DatabaseRow }> {
    return api.patch<{ row: DatabaseRow }>(
      `/organizations/${orgId}/databases/${databaseId}/rows/${rowId}`,
      input
    );
  },

  /** Update several rows in one transaction: all are saved or none is. */
  async bulkUpdateRows(
    orgId: string,
    databaseId: string,
    rows: ReadonlyArray<{ rowId: string; cells: Record<string, unknown> }>
  ): Promise<{ rows: DatabaseRow[] }> {
    return api.patch<{ rows: DatabaseRow[] }>(
      `/organizations/${orgId}/databases/${databaseId}/rows`,
      { rows }
    );
  },

  async deleteRow(orgId: string, databaseId: string, rowId: string): Promise<{ message: string }> {
    return api.delete<{ message: string }>(
      `/organizations/${orgId}/databases/${databaseId}/rows/${rowId}`
    );
  },

  async reorderRows(
    orgId: string,
    databaseId: string,
    orderedIds: string[]
  ): Promise<{ message: string }> {
    return api.post<{ message: string }>(
      `/organizations/${orgId}/databases/${databaseId}/rows/reorder`,
      { orderedIds }
    );
  },

  async bulkDeleteRows(
    orgId: string,
    databaseId: string,
    rowIds: string[]
  ): Promise<{ count: number; message: string }> {
    return api.post<{ count: number; message: string }>(
      `/organizations/${orgId}/databases/${databaseId}/rows/bulk-delete`,
      { rowIds }
    );
  },

  // --- View Management ---

  async createView(
    orgId: string,
    databaseId: string,
    input: CreateViewInput
  ): Promise<{ view: DatabaseView }> {
    return api.post<{ view: DatabaseView }>(
      `/organizations/${orgId}/databases/${databaseId}/views`,
      input
    );
  },

  async updateView(
    orgId: string,
    databaseId: string,
    viewId: string,
    input: UpdateViewInput
  ): Promise<{ view: DatabaseView }> {
    return api.patch<{ view: DatabaseView }>(
      `/organizations/${orgId}/databases/${databaseId}/views/${viewId}`,
      input
    );
  },

  async deleteView(
    orgId: string,
    databaseId: string,
    viewId: string
  ): Promise<{ message: string }> {
    return api.delete<{ message: string }>(
      `/organizations/${orgId}/databases/${databaseId}/views/${viewId}`
    );
  },

  async reorderViews(
    orgId: string,
    databaseId: string,
    orderedIds: string[]
  ): Promise<{ message: string }> {
    return api.post<{ message: string }>(
      `/organizations/${orgId}/databases/${databaseId}/views/reorder`,
      { orderedIds }
    );
  },

  // --- Recurrence ---

  async setRowRecurrence(
    orgId: string,
    databaseId: string,
    rowId: string,
    input: SetRecurrenceInput
  ): Promise<{ row: DatabaseRow }> {
    return api.patch<{ row: DatabaseRow }>(
      `/organizations/${orgId}/databases/${databaseId}/rows/${rowId}/recurrence`,
      input
    );
  },

  async skipRowOccurrence(
    orgId: string,
    databaseId: string,
    rowId: string
  ): Promise<{ row: DatabaseRow }> {
    return api.post<{ row: DatabaseRow }>(
      `/organizations/${orgId}/databases/${databaseId}/rows/${rowId}/recurrence/skip`,
      {}
    );
  },

  async setRowRecurrenceStatus(
    orgId: string,
    databaseId: string,
    rowId: string,
    input: SetRecurrenceStatusInput
  ): Promise<{ row: DatabaseRow }> {
    return api.patch<{ row: DatabaseRow }>(
      `/organizations/${orgId}/databases/${databaseId}/rows/${rowId}/recurrence/status`,
      input
    );
  },

  // --- Automations ---

  async listAutomations(orgId: string, databaseId: string): Promise<{ data: Automation[] }> {
    return api.get<{ data: Automation[] }>(
      `/organizations/${orgId}/databases/${databaseId}/automations`
    );
  },

  async createAutomation(
    orgId: string,
    databaseId: string,
    input: CreateAutomationInput
  ): Promise<{ data: Automation }> {
    return api.post<{ data: Automation }>(
      `/organizations/${orgId}/databases/${databaseId}/automations`,
      input
    );
  },

  async updateAutomation(
    orgId: string,
    databaseId: string,
    automationId: string,
    input: UpdateAutomationInput
  ): Promise<{ data: Automation }> {
    return api.patch<{ data: Automation }>(
      `/organizations/${orgId}/databases/${databaseId}/automations/${automationId}`,
      input
    );
  },

  async deleteAutomation(orgId: string, databaseId: string, automationId: string): Promise<void> {
    return api.delete<void>(
      `/organizations/${orgId}/databases/${databaseId}/automations/${automationId}`
    );
  },

  async getAutomationLogs(
    orgId: string,
    databaseId: string,
    automationId: string,
    limit = 50
  ): Promise<{ data: AutomationLog[] }> {
    return api.get<{ data: AutomationLog[] }>(
      `/organizations/${orgId}/databases/${databaseId}/automations/${automationId}/logs?limit=${limit}`
    );
  },
};
