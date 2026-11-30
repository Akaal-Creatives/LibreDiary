import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import type { DatabaseProperty, DatabaseRow } from '@librediary/shared';

const { mockDatabasesService } = vi.hoisted(() => ({
  mockDatabasesService: {
    getDatabase: vi.fn(),
    updateRow: vi.fn(),
    bulkUpdateRows: vi.fn(),
    updateView: vi.fn(),
  },
}));

vi.mock('@/services', () => ({
  databasesService: mockDatabasesService,
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ currentOrganizationId: 'org-1' }),
}));

import GanttView from '../GanttView.vue';
import { useDatabasesStore } from '@/stores/databases';
import { buildGanttSvg } from '../gantt/ganttExport';
import { resolveGanttConfig, buildBars, buildListItems, DAY_WIDTH } from '../gantt/ganttModel';

const properties: DatabaseProperty[] = [
  { id: 'title', databaseId: 'db-1', name: 'Name', type: 'TEXT', position: 0, config: null },
  { id: 'start', databaseId: 'db-1', name: 'Start', type: 'DATE', position: 1, config: null },
  { id: 'end', databaseId: 'db-1', name: 'End', type: 'DATE', position: 2, config: null },
  {
    id: 'deps',
    databaseId: 'db-1',
    name: 'Blocked by',
    type: 'RELATION',
    position: 3,
    config: { targetDatabaseId: 'db-1' },
  },
] as DatabaseProperty[];

function row(
  id: string,
  title: string,
  start: string | null,
  end: string | null,
  deps: string[] = [],
  position = 0
) {
  return {
    id,
    databaseId: 'db-1',
    position,
    cells: { title, start, end, deps },
    createdById: 'u1',
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  } as unknown as DatabaseRow;
}

const CONFIG = {
  startProperty: 'start',
  endProperty: 'end',
  dependencyProperty: 'deps',
  zoom: 'week',
};

function setup(rows: DatabaseRow[], config: Record<string, unknown> | null = CONFIG) {
  const store = useDatabasesStore();
  store.currentDatabaseId = 'db-1';
  store.properties = properties;
  store.views = [
    { id: 'view-g', databaseId: 'db-1', name: 'Plan', type: 'GANTT', position: 0, config },
  ] as typeof store.views;
  store.activeViewId = 'view-g';
  store.rows = rows;
  return store;
}

function plan(): DatabaseRow[] {
  return [
    row('design', 'Design', '2027-01-04', '2027-01-08', [], 0),
    row('build', 'Build', '2027-01-09', '2027-01-15', ['design'], 1),
    row('test', 'Test', '2027-01-16', '2027-01-17', ['build'], 2),
    row('side', 'Side job', '2027-01-04', '2027-01-05', [], 3),
  ];
}

function echoUpdate() {
  mockDatabasesService.bulkUpdateRows.mockImplementation(
    async (
      _org: string,
      _db: string,
      items: Array<{ rowId: string; cells: Record<string, unknown> }>
    ) => {
      const store = useDatabasesStore();
      return {
        rows: items.map(({ rowId, cells }) => {
          const current = store.rows.find((r) => r.id === rowId)!;
          return { ...current, cells: { ...(current.cells as object), ...cells } };
        }),
      };
    }
  );
}

function barOf(wrapper: VueWrapper, title: string) {
  const bar = wrapper
    .findAll('[data-testid="gantt-bar"]')
    .find((b) => b.attributes('aria-label')?.startsWith(title));
  if (!bar) throw new Error(`no bar for ${title}`);
  return bar;
}

/** Cells written per row, by the bulk endpoint (drags) or one row at a time (pickers). */
function writes(): Record<string, Record<string, unknown>> {
  const bulk = mockDatabasesService.bulkUpdateRows.mock.calls.flatMap(([, , items]) =>
    (items as Array<{ rowId: string; cells: Record<string, unknown> }>).map(
      (i) => [i.rowId, i.cells] as const
    )
  );
  const single = mockDatabasesService.updateRow.mock.calls.map(
    ([, , id, input]) =>
      [id as string, (input as { cells: Record<string, unknown> }).cells] as const
  );
  return Object.fromEntries([...bulk, ...single]);
}

describe('GanttView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-06T12:00:00Z'));
    HTMLElement.prototype.setPointerCapture = vi.fn();
    HTMLElement.prototype.hasPointerCapture = vi.fn(() => false);
    HTMLElement.prototype.releasePointerCapture = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks for a start date property before it draws anything', () => {
    setup(plan(), null);
    const wrapper = mount(GanttView);
    expect(wrapper.text()).toContain('Pick the date property');
    expect(wrapper.findAll('[data-testid="gantt-bar"]')).toHaveLength(0);
  });

  it('draws one bar per dated row and lists undated rows without a bar', async () => {
    setup([...plan(), row('idea', 'Idea', null, null, [], 4)]);
    const wrapper = mount(GanttView);
    await flushPromises();
    expect(wrapper.findAll('[data-testid="gantt-bar"]')).toHaveLength(4);
    expect(wrapper.text()).toContain('Idea');
    expect(wrapper.text()).toContain('No date');
  });

  it('renders only the rows in sight for a 500-row database', async () => {
    const rows = Array.from({ length: 500 }, (_, i) =>
      row(`r${i}`, `Task ${i}`, '2027-01-04', '2027-01-08', i > 0 ? [`r${i - 1}`] : [], i)
    );
    setup(rows);
    const wrapper = mount(GanttView);
    await flushPromises();
    const rendered = wrapper.findAll('[data-testid="gantt-row"]').length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(60);
    expect(wrapper.findAll('.gantt-arrows__line').length).toBeLessThan(60);
  });

  it('moves a dragged bar and pushes its dependents, writing UTC day strings', async () => {
    setup(plan());
    echoUpdate();
    const wrapper = mount(GanttView);
    await flushPromises();

    await barOf(wrapper, 'Design').trigger('pointerdown', {
      button: 0,
      clientX: 100,
      pointerId: 1,
    });
    window.dispatchEvent(
      new PointerEvent('pointermove', { clientX: 100 + 3 * DAY_WIDTH.week, pointerId: 1 })
    );
    await flushPromises();
    // The preview shows the push before the save
    expect(barOf(wrapper, 'Build').classes()).toContain('gantt-bar--moving');
    window.dispatchEvent(
      new PointerEvent('pointerup', { clientX: 100 + 3 * DAY_WIDTH.week, pointerId: 1 })
    );
    await flushPromises();

    expect(writes()).toEqual({
      design: { start: '2027-01-07', end: '2027-01-11' },
      build: { start: '2027-01-12', end: '2027-01-18' },
      test: { start: '2027-01-19', end: '2027-01-20' },
    });
  });

  it('moves a bar a day with the arrow keys and changes the end with Shift', async () => {
    setup(plan());
    echoUpdate();
    const wrapper = mount(GanttView);
    await flushPromises();

    await barOf(wrapper, 'Side job').trigger('keydown', { key: 'ArrowRight' });
    await flushPromises();
    expect(writes()).toEqual({ side: { start: '2027-01-05', end: '2027-01-06' } });

    mockDatabasesService.bulkUpdateRows.mockClear();
    await barOf(wrapper, 'Side job').trigger('keydown', { key: 'ArrowLeft', shiftKey: true });
    await flushPromises();
    expect(writes()).toEqual({ side: { start: '2027-01-05', end: '2027-01-05' } });
    expect(wrapper.text()).toContain('Moved:');
  });

  it('reloads the rows and says so when a save fails', async () => {
    setup(plan());
    mockDatabasesService.bulkUpdateRows.mockRejectedValue(new Error('offline'));
    mockDatabasesService.getDatabase.mockResolvedValue({ database: { rows: plan() } });
    const wrapper = mount(GanttView);
    await flushPromises();

    await barOf(wrapper, 'Design').trigger('keydown', { key: 'ArrowRight' });
    await flushPromises();
    expect(mockDatabasesService.getDatabase).toHaveBeenCalledWith('org-1', 'db-1');
  });

  it('saves a 150-row cascade in one request, in dependency order', async () => {
    const rows = Array.from({ length: 150 }, (_, i) => {
      const day = new Date(Date.UTC(2027, 0, 4 + i)).toISOString().slice(0, 10);
      return row(`c${i}`, `Step ${i}`, day, day, i ? [`c${i - 1}`] : [], i);
    });
    setup(rows);
    echoUpdate();
    const wrapper = mount(GanttView);
    await flushPromises();

    await barOf(wrapper, 'Step 0').trigger('keydown', { key: 'ArrowRight' });
    await flushPromises();
    expect(mockDatabasesService.bulkUpdateRows).toHaveBeenCalledTimes(1);
    const items = mockDatabasesService.bulkUpdateRows.mock.calls[0]![2] as Array<{ rowId: string }>;
    expect(items).toHaveLength(150);
    expect(items[0]!.rowId).toBe('c0');
    expect(mockDatabasesService.updateRow).not.toHaveBeenCalled();
  });

  it('sends a cascade longer than the bulk limit in chunks and stops after a failed chunk', async () => {
    const rows = Array.from({ length: 450 }, (_, i) => {
      const day = new Date(Date.UTC(2027, 0, 4 + i)).toISOString().slice(0, 10);
      return row(`c${i}`, `Step ${i}`, day, day, i ? [`c${i - 1}`] : [], i);
    });
    setup(rows);
    mockDatabasesService.bulkUpdateRows
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(new Error('rate limited'));
    mockDatabasesService.getDatabase.mockResolvedValue({ database: { rows } });
    const wrapper = mount(GanttView);
    await flushPromises();

    await barOf(wrapper, 'Step 0').trigger('keydown', { key: 'ArrowRight' });
    await vi.waitFor(() => expect(mockDatabasesService.getDatabase).toHaveBeenCalled());
    const calls = mockDatabasesService.bulkUpdateRows.mock.calls;
    expect(calls).toHaveLength(2);
    expect((calls[0]![2] as unknown[]).length).toBe(200);
    expect((calls[1]![2] as Array<{ rowId: string }>)[0]!.rowId).toBe('c200');
  });

  it('highlights the critical path', async () => {
    setup(plan());
    const wrapper = mount(GanttView);
    await flushPromises();
    for (const title of ['Design', 'Build', 'Test']) {
      expect(barOf(wrapper, title).classes()).toContain('gantt-bar--critical');
    }
    expect(barOf(wrapper, 'Side job').classes()).not.toContain('gantt-bar--critical');
    expect(wrapper.findAll('.gantt-arrows__line--critical')).toHaveLength(2);
  });

  it('shows a loop already in the data, hides the critical path and does not cascade', async () => {
    const rows = plan();
    (rows[0]!.cells as Record<string, unknown>).deps = ['test'];
    setup(rows);
    echoUpdate();
    const wrapper = mount(GanttView);
    await flushPromises();

    const banner = wrapper.find('.gantt-banner');
    expect(banner.exists()).toBe(true);
    for (const title of ['Design', 'Build', 'Test']) expect(banner.text()).toContain(title);
    expect(wrapper.findAll('.gantt-bar--critical')).toHaveLength(0);

    await barOf(wrapper, 'Design').trigger('keydown', { key: 'ArrowRight' });
    await flushPromises();
    expect(Object.keys(writes())).toEqual(['design']);
  });

  it('refuses a dependency that would close a loop, with a clear message', async () => {
    setup(plan());
    echoUpdate();
    const wrapper = mount(GanttView);
    await flushPromises();

    const designRow = wrapper
      .findAll('[data-testid="gantt-row"]')
      .find((r) => r.text().startsWith('Design'))!;
    await designRow.find('.gantt-row__deps').trigger('click');
    const picker = wrapper.find('.gantt-picker');
    expect(picker.exists()).toBe(true);

    const testOption = picker.findAll('.gantt-picker__option').find((o) => o.text() === 'Test')!;
    await testOption.find('input').trigger('change');
    const refusal = picker.find('[role="alert"]');
    expect(refusal.text()).toContain('this makes a loop');
    expect(refusal.text()).toContain('Design');

    const sideOption = picker
      .findAll('.gantt-picker__option')
      .find((o) => o.text() === 'Side job')!;
    await sideOption.find('input').trigger('change');
    await picker.find('.btn-quiet--primary').trigger('click');
    await flushPromises();
    expect(writes()).toEqual({ design: { deps: ['side'] } });
  });

  it('saves the zoom in the view config and keeps the other settings', async () => {
    const store = setup(plan(), {
      ...CONFIG,
      filters: [{ propertyId: 'title', operator: 'contains', value: 'a' }],
    });
    mockDatabasesService.updateView.mockImplementation(
      async (_o: string, _d: string, id: string, input: { config: unknown }) => ({
        view: { ...store.views[0], id, config: input.config },
      })
    );
    const wrapper = mount(GanttView);
    await flushPromises();
    const month = wrapper.findAll('.gantt-zoom__btn').find((b) => b.text() === 'Month')!;
    await month.trigger('click');
    await flushPromises();
    expect(mockDatabasesService.updateView).toHaveBeenCalledWith('org-1', 'db-1', 'view-g', {
      config: expect.objectContaining({
        zoom: 'month',
        filters: expect.any(Array),
        startProperty: 'start',
      }),
    });
  });
});

describe('buildGanttSvg', () => {
  it('draws every row, escapes titles and marks the critical path', () => {
    const rows = [
      row('a', 'R&D <draft>', '2027-01-04', '2027-01-08', [], 0),
      row('b', 'Ship', '2027-01-11', '2027-01-11', ['a'], 1),
    ];
    const config = resolveGanttConfig(CONFIG, properties, 'db-1');
    const { bars } = buildBars(rows, config, properties[0]!);
    const items = buildListItems(['a', 'b'], bars, [], null, 'No value');
    const out = buildGanttSvg({
      items,
      range: { start: bars[0]!.start - 7, end: bars[1]!.end + 7 },
      zoom: 'week',
      ticks: { major: [], minor: [] },
      critical: new Set(['a', 'b']),
      colours: {
        background: '#fff',
        surface: '#fafafa',
        text: '#111',
        textSecondary: '#555',
        border: '#ddd',
        accent: '#36c',
        critical: '#c00',
        arrow: '#999',
      },
      fontFamily: 'Inter, "Segoe UI"',
      untitled: 'Untitled',
    });
    expect(out.svg).toContain('R&amp;D &lt;draft&gt;');
    expect(out.svg).not.toContain('<draft>');
    expect(out.svg).toContain('rotate(45');
    expect(out.svg).toContain('stroke="#c00"');
    expect(out.height).toBe(48 + 2 * 36);
    expect(
      new DOMParser().parseFromString(out.svg, 'image/svg+xml').querySelector('parsererror')
    ).toBeNull();
  });
});
