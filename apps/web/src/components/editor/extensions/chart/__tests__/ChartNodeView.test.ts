import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { DatabaseWithRelations } from '@librediary/shared';
import { defineComponent, h } from 'vue';
import { EditorContent, useEditor } from '@tiptap/vue-3';
import StarterKit from '@tiptap/starter-kit';
import ChartNodeView from '../ChartNodeView.vue';
import { ChartExtension } from '../../ChartExtension';
import { ApiError } from '@/services/api';
import { useAuthStore } from '@/stores/auth';
import { useDatabasesStore } from '@/stores/databases';

const getDatabase = vi.fn();
const listDatabases = vi.fn();

vi.mock('@/services', () => ({
  databasesService: {
    getDatabase: (...args: unknown[]) => getDatabase(...args),
    listDatabases: (...args: unknown[]) => listDatabases(...args),
  },
}));

const mountChart = vi.fn(() => ({
  update: vi.fn(),
  resize: vi.fn(),
  toSvg: vi.fn(() => '<svg/>'),
  dispose: vi.fn(),
}));
vi.mock('../chartRenderer', () => ({
  mountChart: (...args: unknown[]) => mountChart(...(args as [])),
}));

class FakeResizeObserver {
  observe() {}
  disconnect() {}
}

function makeDatabase(): DatabaseWithRelations {
  const base = { databaseId: 'db1', position: 0 };
  return {
    id: 'db1',
    name: 'Sprint tasks',
    organizationId: 'org1',
    properties: [
      {
        ...base,
        id: 'status',
        name: 'Status',
        type: 'SELECT',
        config: { options: [{ label: 'To do' }, { label: 'Done' }] },
      },
      { ...base, id: 'points', name: 'Points', type: 'NUMBER', config: null },
    ],
    views: [
      { ...base, id: 'all', name: 'All tasks', type: 'TABLE', config: null },
      {
        ...base,
        id: 'big',
        name: 'Big tasks',
        type: 'TABLE',
        config: { filters: [{ propertyId: 'points', operator: 'gte', value: 5 }] },
      },
    ],
    rows: [
      row('r1', 1, { status: 'Done', points: 3 }),
      row('r2', 2, { status: 'To do', points: 5 }),
      row('r3', 3, { status: 'Done', points: 8 }),
    ],
  } as unknown as DatabaseWithRelations;
}

function row(id: string, position: number, cells: Record<string, unknown>) {
  return {
    id,
    databaseId: 'db1',
    position,
    cells,
    createdById: 'u1',
    createdAt: '2026-11-01T09:00:00.000Z',
    updatedAt: '2026-11-01T09:00:00.000Z',
    recurrenceRule: null,
    recurrenceStatus: null,
    nextOccurrenceAt: null,
    recurrenceParentId: null,
  };
}

function attrs(overrides: Record<string, unknown> = {}) {
  return {
    databaseId: 'db1',
    viewId: 'all',
    chartType: 'bar',
    groupByPropertyId: 'status',
    aggregation: 'count',
    valuePropertyId: null,
    datePropertyId: null,
    ...overrides,
  };
}

function mountView(nodeAttrs: Record<string, unknown>, isEditable = false) {
  return mount(ChartNodeView, {
    props: {
      node: { attrs: nodeAttrs },
      updateAttributes: vi.fn(),
      editor: { isEditable },
    },
  });
}

/** The table view shows the same numbers as the chart; read them as label -> value. */
async function readTable(wrapper: ReturnType<typeof mountView>) {
  const toggle = wrapper.findAll('button').find((b) => b.text() === 'Table');
  expect(toggle, 'table toggle').toBeDefined();
  await toggle!.trigger('click');
  return Object.fromEntries(
    wrapper.findAll('tbody tr').map((tr) => [tr.find('th').text(), Number(tr.find('td').text())])
  );
}

beforeEach(() => {
  setActivePinia(createPinia());
  useAuthStore().currentOrganizationId = 'org1';
  getDatabase.mockReset();
  listDatabases.mockReset();
  mountChart.mockClear();
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  document.documentElement.style.setProperty('--color-chart-1', '#257DE0');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ChartNodeView', () => {
  it('loads the view rows, groups them and draws the chart', async () => {
    getDatabase.mockResolvedValue({ database: makeDatabase() });
    const wrapper = mountView(attrs());
    await flushPromises();

    expect(getDatabase).toHaveBeenCalledWith('org1', 'db1');
    expect(mountChart).toHaveBeenCalledTimes(1);
    const [, type, data] = mountChart.mock.calls[0] as unknown as [
      unknown,
      string,
      { labels: string[]; values: number[] },
    ];
    expect(type).toBe('bar');
    expect(data.labels).toEqual(['To do', 'Done']);
    expect(data.values).toEqual([1, 2]);
    expect(wrapper.text()).toContain('Sprint tasks / All tasks');
  });

  it('respects the view filters', async () => {
    getDatabase.mockResolvedValue({ database: makeDatabase() });
    const wrapper = mountView(
      attrs({ viewId: 'big', aggregation: 'sum', valuePropertyId: 'points' })
    );
    await flushPromises();
    expect(await readTable(wrapper)).toEqual({ 'To do': 5, Done: 8 });
  });

  it('follows same-tab row edits through the database store', async () => {
    const db = makeDatabase();
    getDatabase.mockResolvedValue({ database: db });
    const store = useDatabasesStore();
    const wrapper = mountView(attrs());
    await flushPromises();

    // The database page opens the same database and a user edits a row.
    store.currentDatabaseId = 'db1';
    store.properties = db.properties;
    store.views = db.views;
    store.rows = db.rows.map((r) => ({ ...r, cells: { ...r.cells } }));
    await flushPromises();
    store.rows[1]!.cells.status = 'Done';
    await flushPromises();

    expect(await readTable(wrapper)).toEqual({ Done: 3 });
  });

  it('shows a no-access state and no data when the server refuses the database', async () => {
    getDatabase.mockRejectedValue(new ApiError('NOT_ORG_MEMBER', 'Not a member'));
    const wrapper = mountView(attrs());
    await flushPromises();

    expect(wrapper.text()).toContain('You do not have access to the data for this chart.');
    expect(mountChart).not.toHaveBeenCalled();
    expect(wrapper.find('table').exists()).toBe(false);
  });

  it('shows a clear state when the database was deleted', async () => {
    getDatabase.mockRejectedValue(new ApiError('DATABASE_NOT_FOUND', 'Database not found'));
    const wrapper = mountView(attrs());
    await flushPromises();
    expect(wrapper.text()).toContain('The database for this chart no longer exists.');
  });

  it('shows a clear state when the view was deleted', async () => {
    getDatabase.mockResolvedValue({ database: makeDatabase() });
    const wrapper = mountView(attrs({ viewId: 'gone' }));
    await flushPromises();
    expect(wrapper.text()).toContain('The view for this chart no longer exists.');
    expect(mountChart).not.toHaveBeenCalled();
  });

  it('says when no rows match the view', async () => {
    const db = makeDatabase();
    db.rows = [];
    getDatabase.mockResolvedValue({ database: db });
    const wrapper = mountView(attrs());
    await flushPromises();
    expect(wrapper.text()).toContain('No rows match this view.');
    expect(mountChart).not.toHaveBeenCalled();
  });

  it('flags a group-by property that no longer exists', async () => {
    getDatabase.mockResolvedValue({ database: makeDatabase() });
    const wrapper = mountView(attrs({ groupByPropertyId: 'deleted' }));
    await flushPromises();
    expect(wrapper.text()).toContain('The property this chart groups by no longer exists.');
  });

  it('treats invalid attrs from the shared document as not set up, and loads nothing', async () => {
    const wrapper = mountView(attrs({ chartType: 'radar' }));
    await flushPromises();
    expect(wrapper.text()).toContain('This chart is not set up yet.');
    expect(getDatabase).not.toHaveBeenCalled();
  });

  it('opens the form for a new chart in an editable page and saves a valid config', async () => {
    listDatabases.mockResolvedValue({ databases: [{ id: 'db1', name: 'Sprint tasks' }] });
    getDatabase.mockResolvedValue({ database: makeDatabase() });
    const updateAttributes = vi.fn();
    const wrapper = mount(ChartNodeView, {
      props: {
        node: { attrs: attrs({ databaseId: null, viewId: null, groupByPropertyId: null }) },
        updateAttributes,
        editor: { isEditable: true },
      },
    });
    await flushPromises();

    const selects = wrapper.findAll('select');
    await selects[0]!.setValue('db1');
    await flushPromises();
    // The first view is picked for the user.
    expect((wrapper.findAll('select')[1]!.element as HTMLSelectElement).value).toBe('all');
    await wrapper.findAll('select')[3]!.setValue('status');
    await wrapper.find('form').trigger('submit');

    expect(updateAttributes).toHaveBeenCalledWith(
      expect.objectContaining({ databaseId: 'db1', viewId: 'all', groupByPropertyId: 'status' })
    );
  });

  it('keeps the save button off until sum has a number property', async () => {
    listDatabases.mockResolvedValue({ databases: [{ id: 'db1', name: 'Sprint tasks' }] });
    getDatabase.mockResolvedValue({ database: makeDatabase() });
    const wrapper = mountView(attrs({ aggregation: 'sum', databaseId: null, viewId: null }), true);
    await flushPromises();
    await wrapper.findAll('select')[0]!.setValue('db1');
    await flushPromises();
    const save = wrapper.find('button[type="submit"]');
    expect((save.element as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows no data to a share-link reader who has no organisation', async () => {
    useAuthStore().currentOrganizationId = null;
    const wrapper = mountView(attrs());
    await flushPromises();
    expect(wrapper.text()).toContain('You do not have access to the data for this chart.');
    expect(getDatabase).not.toHaveBeenCalled();
  });

  it('makes one request when two charts on a page use the same database', async () => {
    getDatabase.mockResolvedValue({ database: makeDatabase() });
    mountView(attrs());
    mountView(attrs({ chartType: 'pie' }));
    await flushPromises();
    expect(getDatabase).toHaveBeenCalledTimes(1);
  });

  it('shows "not set up" without a form for readers', async () => {
    const wrapper = mountView(attrs({ databaseId: null, viewId: null }), false);
    await flushPromises();
    expect(wrapper.find('form').exists()).toBe(false);
    expect(wrapper.text()).toContain('This chart is not set up yet.');
  });
});

describe('chart block inside a real editor', () => {
  it('renders through VueNodeViewRenderer with i18n and stores, and draws the chart', async () => {
    getDatabase.mockResolvedValue({ database: makeDatabase() });
    const Host = defineComponent({
      setup() {
        const editor = useEditor({
          extensions: [StarterKit, ChartExtension],
          content: { type: 'doc', content: [{ type: 'chartBlock', attrs: attrs() }] },
        });
        return () => (editor.value ? h(EditorContent, { editor: editor.value }) : null);
      },
    });
    const wrapper = mount(Host, { attachTo: document.body });
    await flushPromises();
    await flushPromises();

    expect(wrapper.find('.chart-block').exists()).toBe(true);
    expect(wrapper.text()).toContain('Sprint tasks / All tasks');
    expect(wrapper.text()).toContain('Edit');
    expect(mountChart).toHaveBeenCalledTimes(1);

    // The form opens inside the editor too.
    listDatabases.mockResolvedValue({ databases: [{ id: 'db1', name: 'Sprint tasks' }] });
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Edit')!
      .trigger('click');
    await flushPromises();
    expect(wrapper.find('form.chart-config').exists()).toBe(true);
    wrapper.unmount();
  });
});
