import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

const { mockDatabasesStore, mockOrganizationsStore } = vi.hoisted(() => ({
  mockDatabasesStore: {
    automations: [] as unknown[],
    sortedProperties: [
      { id: 'title', name: 'Title', type: 'TEXT' },
      { id: 'owner', name: 'Owner', type: 'PERSON' },
    ],
    fetchAutomations: vi.fn(),
    createAutomation: vi.fn(),
    updateAutomation: vi.fn(),
    deleteAutomation: vi.fn(),
    fetchAutomationLogs: vi.fn(),
  },
  mockOrganizationsStore: {
    members: [] as unknown[],
    fetchMembers: vi.fn(),
  },
}));

vi.mock('@/stores', () => ({ useDatabasesStore: () => mockDatabasesStore }));
vi.mock('@/stores/organizations', () => ({ useOrganizationsStore: () => mockOrganizationsStore }));

import AutomationPanel from '../AutomationPanel.vue';

const sam = { id: 'm-1', user: { id: 'user-2', name: 'Sam Patel', email: 'sam@example.com' } };

async function openAssignForm() {
  const wrapper = mount(AutomationPanel);
  await flushPromises();
  await wrapper.find('.ap-new-btn').trigger('click');
  await wrapper.find('input.ap-input').setValue('Assign new rows');
  const actionSelect = wrapper
    .findAll('select.ap-select')
    .find((s) => s.findAll('option').some((o) => o.text() === 'Assign a user'));
  await actionSelect!.setValue('ASSIGN_USER');
  return wrapper;
}

describe('AutomationPanel: assign a user', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockOrganizationsStore.members = [sam];
  });

  it('lists only PERSON properties and the members', async () => {
    const wrapper = await openAssignForm();
    const props = wrapper
      .find('#ap-assign-property')
      .findAll('option')
      .map((o) => o.text());
    const users = wrapper
      .find('#ap-assign-user')
      .findAll('option')
      .map((o) => o.text());
    expect(props).toEqual(['Select…', 'Owner']);
    expect(users).toEqual(['Select…', 'Sam Patel']);
  });

  it('sends the property and the user', async () => {
    const wrapper = await openAssignForm();
    await wrapper.find('#ap-assign-property').setValue('owner');
    await wrapper.find('#ap-assign-user').setValue('user-2');
    await wrapper.find('.ap-save-btn').trigger('click');
    await flushPromises();

    expect(mockDatabasesStore.createAutomation).toHaveBeenCalledWith({
      name: 'Assign new rows',
      triggerType: 'ROW_CREATED',
      triggerConfig: undefined,
      actionType: 'ASSIGN_USER',
      actionConfig: { propertyId: 'owner', userId: 'user-2' },
    });
  });

  it('refuses to save without a member', async () => {
    const wrapper = await openAssignForm();
    await wrapper.find('#ap-assign-property').setValue('owner');
    await wrapper.find('.ap-save-btn').trigger('click');
    await flushPromises();

    expect(mockDatabasesStore.createAutomation).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('Choose a person property and a member');
  });

  it('loads the members when the store has none', async () => {
    mockOrganizationsStore.members = [];
    mount(AutomationPanel);
    await flushPromises();
    expect(mockOrganizationsStore.fetchMembers).toHaveBeenCalledTimes(1);
  });
});
