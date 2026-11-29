import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';

const { mockDatabasesService } = vi.hoisted(() => ({
  mockDatabasesService: {
    listDatabases: vi.fn(),
    getDatabase: vi.fn(),
    createDatabase: vi.fn(),
    updateDatabase: vi.fn(),
    deleteDatabase: vi.fn(),
    createProperty: vi.fn(),
    updateProperty: vi.fn(),
    deleteProperty: vi.fn(),
    reorderProperties: vi.fn(),
    createRow: vi.fn(),
    updateRow: vi.fn(),
    deleteRow: vi.fn(),
    reorderRows: vi.fn(),
    bulkDeleteRows: vi.fn(),
    createView: vi.fn(),
    updateView: vi.fn(),
    deleteView: vi.fn(),
    reorderViews: vi.fn(),
  },
}));

vi.mock('@/services', () => ({
  databasesService: mockDatabasesService,
}));

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({
    currentOrganizationId: 'org-1',
  }),
}));

import PropertyConfigPanel from '../PropertyConfigPanel.vue';
import { useDatabasesStore } from '@/stores/databases';

describe('PropertyConfigPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
  });

  function setupStore() {
    const store = useDatabasesStore();
    store.currentDatabaseId = 'db-1';
    store.properties = [
      {
        id: 'prop-1',
        databaseId: 'db-1',
        name: 'Title',
        type: 'TEXT',
        position: 0,
        config: null,
      },
    ];
    store.views = [
      {
        id: 'view-1',
        databaseId: 'db-1',
        name: 'Table view',
        type: 'TABLE',
        position: 0,
        config: null,
      },
    ];
    store.activeViewId = 'view-1';
    return store;
  }

  const textProperty = {
    id: 'prop-1',
    databaseId: 'db-1',
    name: 'Title',
    type: 'TEXT' as const,
    position: 0,
    config: null,
  };

  const selectProperty = {
    id: 'prop-2',
    databaseId: 'db-1',
    name: 'Status',
    type: 'SELECT' as const,
    position: 1,
    config: { options: [{ label: 'Done', colour: '#22c55e' }, { label: 'Todo' }] },
  };

  const numberProperty = {
    id: 'prop-3',
    databaseId: 'db-1',
    name: 'Score',
    type: 'NUMBER' as const,
    position: 2,
    config: { format: 'number' },
  };

  it('renders property name input', () => {
    setupStore();
    const wrapper = mount(PropertyConfigPanel, {
      props: { property: textProperty },
    });
    const input = wrapper.find('.config-name-input');
    expect(input.exists()).toBe(true);
    expect((input.element as HTMLInputElement).value).toBe('Title');
  });

  it('renders property type selector', () => {
    setupStore();
    const wrapper = mount(PropertyConfigPanel, {
      props: { property: textProperty },
    });
    const select = wrapper.find('.config-type-select');
    expect(select.exists()).toBe(true);
    expect((select.element as HTMLSelectElement).value).toBe('TEXT');
  });

  it('saves name on blur', async () => {
    setupStore();
    mockDatabasesService.updateProperty.mockResolvedValue({
      property: { ...textProperty, name: 'New Name' },
    });

    const wrapper = mount(PropertyConfigPanel, {
      props: { property: textProperty },
    });

    const input = wrapper.find('.config-name-input');
    await input.setValue('New Name');
    await input.trigger('blur');
    await flushPromises();

    expect(mockDatabasesService.updateProperty).toHaveBeenCalledWith(
      'org-1',
      'db-1',
      'prop-1',
      expect.objectContaining({ name: 'New Name' })
    );
  });

  it('shows SELECT options editor for SELECT type', () => {
    setupStore();
    const wrapper = mount(PropertyConfigPanel, {
      props: { property: selectProperty },
    });
    expect(wrapper.find('.select-options-editor').exists()).toBe(true);
    expect(wrapper.findAll('.option-row')).toHaveLength(2);
  });

  it('adds a new option to SELECT', async () => {
    setupStore();
    const wrapper = mount(PropertyConfigPanel, {
      props: { property: selectProperty },
    });

    const addBtn = wrapper.find('.add-option-btn');
    await addBtn.trigger('click');

    expect(wrapper.findAll('.option-row')).toHaveLength(3);
  });

  it('removes an option from SELECT', async () => {
    setupStore();
    const wrapper = mount(PropertyConfigPanel, {
      props: { property: selectProperty },
    });

    expect(wrapper.findAll('.option-row')).toHaveLength(2);

    const removeBtns = wrapper.findAll('.remove-option-btn');
    await removeBtns[0]!.trigger('click');
    await flushPromises();

    expect(wrapper.findAll('.option-row')).toHaveLength(1);
  });

  it('shows NUMBER format selector for NUMBER type', () => {
    setupStore();
    const wrapper = mount(PropertyConfigPanel, {
      props: { property: numberProperty },
    });
    expect(wrapper.find('.number-format-select').exists()).toBe(true);
  });

  it('emits close when clicking close button', async () => {
    setupStore();
    const wrapper = mount(PropertyConfigPanel, {
      props: { property: textProperty },
    });

    const closeBtn = wrapper.find('.config-close-btn');
    await closeBtn.trigger('click');

    expect(wrapper.emitted('close')).toBeTruthy();
  });

  it('does not show options editor for non-SELECT types', () => {
    setupStore();
    const wrapper = mount(PropertyConfigPanel, {
      props: { property: textProperty },
    });
    expect(wrapper.find('.select-options-editor').exists()).toBe(false);
  });

  it('does not show number format for non-NUMBER types', () => {
    setupStore();
    const wrapper = mount(PropertyConfigPanel, {
      props: { property: textProperty },
    });
    expect(wrapper.find('.number-format-select').exists()).toBe(false);
  });

  // FILES property type
  describe('FILES type', () => {
    const filesProperty = {
      id: 'prop-4',
      databaseId: 'db-1',
      name: 'Attachments',
      type: 'FILES' as const,
      position: 3,
      config: null,
    };

    const filesPropertyWithMimeTypes = {
      id: 'prop-4',
      databaseId: 'db-1',
      name: 'Attachments',
      type: 'FILES' as const,
      position: 3,
      config: { allowedMimeTypes: ['image/*', 'application/pdf'] },
    };

    it('includes FILES in property type selector', () => {
      setupStore();
      const wrapper = mount(PropertyConfigPanel, {
        props: { property: filesProperty },
      });
      const select = wrapper.find('.config-type-select');
      const options = select.findAll('option');
      const values = options.map((o) => o.attributes('value'));
      expect(values).toContain('FILES');
    });

    it('shows allowed file types input for FILES type', () => {
      setupStore();
      const wrapper = mount(PropertyConfigPanel, {
        props: { property: filesProperty },
      });
      expect(wrapper.text()).toContain('Allowed file types');
      expect(wrapper.find('.config-hint').exists()).toBe(true);
      expect(wrapper.find('.config-hint').text()).toContain('MIME types');
    });

    it('does not show select options editor for FILES type', () => {
      setupStore();
      const wrapper = mount(PropertyConfigPanel, {
        props: { property: filesProperty },
      });
      expect(wrapper.find('.select-options-editor').exists()).toBe(false);
    });

    it('does not show number format for FILES type', () => {
      setupStore();
      const wrapper = mount(PropertyConfigPanel, {
        props: { property: filesProperty },
      });
      expect(wrapper.find('.number-format-select').exists()).toBe(false);
    });

    it('populates allowed MIME types from config', () => {
      setupStore();
      const wrapper = mount(PropertyConfigPanel, {
        props: { property: filesPropertyWithMimeTypes },
      });
      const inputs = wrapper.findAll('.config-name-input');
      // Second config-name-input is the MIME types input (first is the name)
      const mimeInput = inputs[1]!;
      expect((mimeInput.element as HTMLInputElement).value).toBe('image/*, application/pdf');
    });

    it('saves allowed MIME types on blur', async () => {
      const store = setupStore();
      store.properties = [{ ...filesProperty }];
      mockDatabasesService.updateProperty.mockResolvedValue({
        property: { ...filesProperty, config: { allowedMimeTypes: ['image/*'] } },
      });

      const wrapper = mount(PropertyConfigPanel, {
        props: { property: filesProperty },
      });

      const inputs = wrapper.findAll('.config-name-input');
      const mimeInput = inputs[1]!;
      await mimeInput.setValue('image/*');
      await mimeInput.trigger('blur');
      await flushPromises();

      expect(mockDatabasesService.updateProperty).toHaveBeenCalledWith(
        'org-1',
        'db-1',
        'prop-4',
        expect.objectContaining({
          config: expect.objectContaining({ allowedMimeTypes: ['image/*'] }),
        })
      );
    });
  });
});

describe('PropertyConfigPanel: repeat on completion', () => {
  const recurrenceProperty = {
    id: 'rec',
    databaseId: 'db-1',
    name: 'Repeat',
    type: 'RECURRENCE' as const,
    position: 3,
    config: null,
  };
  const doneProperty = {
    id: 'done',
    databaseId: 'db-1',
    name: 'Done',
    type: 'CHECKBOX' as const,
    position: 1,
    config: null,
  };
  const statusProperty = {
    id: 'status',
    databaseId: 'db-1',
    name: 'Status',
    type: 'SELECT' as const,
    position: 2,
    config: { options: [{ label: 'To do' }, { label: 'Done' }] },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    const store = useDatabasesStore();
    store.currentDatabaseId = 'db-1';
    store.properties = [doneProperty, statusProperty, recurrenceProperty];
    mockDatabasesService.updateProperty.mockResolvedValue({ property: recurrenceProperty });
  });

  it('offers only checkbox and select properties', () => {
    const wrapper = mount(PropertyConfigPanel, { props: { property: recurrenceProperty } });
    const labels = wrapper
      .find('#recurrence-completion-property')
      .findAll('option')
      .map((o) => o.text());
    expect(labels).toEqual(['On a schedule', 'When "Done" is done', 'When "Status" is done']);
  });

  it('saves a checkbox completion property at once', async () => {
    const wrapper = mount(PropertyConfigPanel, { props: { property: recurrenceProperty } });
    await wrapper.find('#recurrence-completion-property').setValue('done');
    await flushPromises();

    expect(mockDatabasesService.updateProperty).toHaveBeenCalledWith('org-1', 'db-1', 'rec', {
      config: { completionPropertyId: 'done' },
    });
  });

  it('waits for the done option of a select, then saves both', async () => {
    const wrapper = mount(PropertyConfigPanel, { props: { property: recurrenceProperty } });
    await wrapper.find('#recurrence-completion-property').setValue('status');
    await flushPromises();
    expect(mockDatabasesService.updateProperty).not.toHaveBeenCalled();

    await wrapper.find('#recurrence-completion-value').setValue('Done');
    await flushPromises();
    expect(mockDatabasesService.updateProperty).toHaveBeenCalledWith('org-1', 'db-1', 'rec', {
      config: { completionPropertyId: 'status', completionValue: 'Done' },
    });
  });

  it('removes the completion settings for "On a schedule"', async () => {
    const property = {
      ...recurrenceProperty,
      config: { defaultRule: 'FREQ=DAILY', completionPropertyId: 'done' },
    };
    const wrapper = mount(PropertyConfigPanel, { props: { property } });
    await wrapper.find('#recurrence-completion-property').setValue('');
    await flushPromises();

    expect(mockDatabasesService.updateProperty).toHaveBeenCalledWith('org-1', 'db-1', 'rec', {
      config: { defaultRule: 'FREQ=DAILY' },
    });
  });

  it('shows an error when the server refuses the config', async () => {
    mockDatabasesService.updateProperty.mockRejectedValueOnce(new Error('400'));
    const wrapper = mount(PropertyConfigPanel, { props: { property: recurrenceProperty } });
    await wrapper.find('#recurrence-completion-property').setValue('done');
    await flushPromises();

    expect(wrapper.find('[role="alert"]').text()).toContain('Could not save');
  });
});
