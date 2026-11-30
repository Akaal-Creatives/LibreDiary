import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import type { DbConflictRecord } from '@/services/database-offline';

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ error: toastError }) }));
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ currentOrganizationId: 'org-1', user: { id: 'user-1' } }),
}));

import CellConflictMarker from '../CellConflictMarker.vue';
import { useDatabasesStore } from '@/stores/databases';

const conflict: DbConflictRecord = {
  key: 'org-1/db-1/r1/status',
  database: 'org-1/db-1',
  orgId: 'org-1',
  databaseId: 'db-1',
  rowId: 'r1',
  propertyId: 'status',
  overwritten: 'Blocked by Sam',
  at: '2026-12-01T00:00:00.000Z',
};

function mountMarker() {
  return mount(CellConflictMarker, {
    props: { conflict, type: 'TEXT', config: null },
    attachTo: document.body,
  });
}

describe('CellConflictMarker', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    toastError.mockReset();
  });

  it('is a labelled button that opens a panel with the overwritten value', async () => {
    const wrapper = mountMarker();
    const button = wrapper.get('button.conflict-marker');
    expect(button.attributes('aria-label')).toBeTruthy();
    expect(button.attributes('aria-expanded')).toBe('false');
    expect(!!document.body.querySelector('[role="dialog"]')).toBe(false);

    await button.trigger('click');

    expect(button.attributes('aria-expanded')).toBe('true');
    expect(document.body.querySelector('[role="dialog"]')!.textContent).toContain('Blocked by Sam');
    wrapper.unmount();
  });

  it('restores the overwritten value', async () => {
    const store = useDatabasesStore();
    const restore = vi.spyOn(store, 'restoreConflict').mockResolvedValue();
    const wrapper = mountMarker();
    await wrapper.get('button.conflict-marker').trigger('click');

    document.body.querySelector<HTMLButtonElement>('.conflict-btn--primary')!.click();
    await flushPromises();

    expect(restore).toHaveBeenCalledWith(conflict);
    expect(!!document.body.querySelector('[role="dialog"]')).toBe(false);
    wrapper.unmount();
  });

  it('keeps the current value by dismissing the conflict', async () => {
    const store = useDatabasesStore();
    const dismiss = vi.spyOn(store, 'dismissConflict').mockResolvedValue();
    const wrapper = mountMarker();
    await wrapper.get('button.conflict-marker').trigger('click');

    document.body.querySelectorAll<HTMLButtonElement>('.conflict-btn')[1]!.click();
    await flushPromises();

    expect(dismiss).toHaveBeenCalledWith(conflict.key);
    wrapper.unmount();
  });

  it('keeps the panel open and shows an error when the restore fails', async () => {
    const store = useDatabasesStore();
    vi.spyOn(store, 'restoreConflict').mockRejectedValue(new Error('offline'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const wrapper = mountMarker();
    await wrapper.get('button.conflict-marker').trigger('click');

    document.body.querySelector<HTMLButtonElement>('.conflict-btn--primary')!.click();
    await flushPromises();

    expect(toastError).toHaveBeenCalledTimes(1);
    expect(!!document.body.querySelector('[role="dialog"]')).toBe(true);
    wrapper.unmount();
  });

  it('renders the panel in the body, so a scrolling table cannot clip it', async () => {
    const wrapper = mountMarker();
    await wrapper.get('button.conflict-marker').trigger('click');
    const panel = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(wrapper.element.contains(panel)).toBe(false);
    expect(panel.style.top).toMatch(/px$/);
    wrapper.unmount();
  });

  it('closes when the page scrolls', async () => {
    const wrapper = mountMarker();
    await wrapper.get('button.conflict-marker').trigger('click');
    window.dispatchEvent(new Event('scroll'));
    await flushPromises();
    expect(!!document.body.querySelector('[role="dialog"]')).toBe(false);
    wrapper.unmount();
  });

  it('closes on Escape', async () => {
    const wrapper = mountMarker();
    await wrapper.get('button.conflict-marker').trigger('click');
    document.body
      .querySelector('[role="dialog"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(!!document.body.querySelector('[role="dialog"]')).toBe(false);
    wrapper.unmount();
  });
});
