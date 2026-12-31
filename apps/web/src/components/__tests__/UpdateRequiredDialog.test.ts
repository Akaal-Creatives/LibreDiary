import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { checkAccessibility } from '@/test/a11y-helpers';
import { updateApp, updateRequired } from '@/services/client-version';
import UpdateRequiredDialog from '../UpdateRequiredDialog.vue';

vi.mock('@/services/client-version', async () => {
  const { ref } = await import('vue');
  return { updateRequired: ref(false), updateApp: vi.fn(async () => undefined) };
});

const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
const button = () => dialog()!.querySelector('button')!;

describe('UpdateRequiredDialog', () => {
  let wrapper: VueWrapper;

  beforeEach(() => {
    updateRequired.value = false;
    vi.mocked(updateApp).mockClear();
    wrapper = mount(UpdateRequiredDialog, {
      attachTo: document.body,
    });
  });

  afterEach(() => wrapper.unmount());

  it('is absent while this version can use the keys', () => {
    expect(dialog()).toBeNull();
  });

  it('cannot be dismissed, and holds the focus', async () => {
    updateRequired.value = true;
    await flushPromises();
    expect(dialog()!.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(button());
    dialog()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    dialog()!.click();
    await flushPromises();
    expect(dialog()).not.toBeNull();
    expect(dialog()!.querySelectorAll('button')).toHaveLength(1);
  });

  it('updates the app one time', async () => {
    updateRequired.value = true;
    await flushPromises();
    button().click();
    button().click();
    await flushPromises();
    expect(updateApp).toHaveBeenCalledTimes(1);
  });

  it('has no axe violation', async () => {
    updateRequired.value = true;
    await flushPromises();
    await checkAccessibility({
      element: document.body.querySelector('[role="dialog"]'),
    } as unknown as VueWrapper);
  });
});
