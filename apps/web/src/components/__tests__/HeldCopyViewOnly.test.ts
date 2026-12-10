import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { i18n } from '@/i18n';
import HeldCopyViewOnly from '../HeldCopyViewOnly.vue';

function copies() {
  return [{ id: 'device', download: vi.fn(), remove: vi.fn().mockResolvedValue(undefined) }];
}

const mountWith = (list = copies()) =>
  mount(HeldCopyViewOnly, {
    props: { copies: list },
    global: { plugins: [i18n] },
    attachTo: document.body,
  });

describe('HeldCopyViewOnly', () => {
  it('says the copy is safe and offers a download', async () => {
    const list = copies();
    const wrapper = mountWith(list);
    expect(wrapper.text()).toContain(
      'You can no longer edit this page. Your copy from this device is safe.'
    );
    await wrapper.get('[data-test="download-copy"]').trigger('click');
    expect(list[0]!.download).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  it('deletes nothing until the member confirms', async () => {
    const list = copies();
    const wrapper = mountWith(list);
    await wrapper.get('[data-test="delete-copy"]').trigger('click');
    expect(list[0]!.remove).not.toHaveBeenCalled();
    const question = wrapper.get('[data-test="confirm-text"]');
    expect(question.text()).toContain('You cannot get it back');
    const confirm = wrapper.get('[data-test="confirm-delete"]');
    // The question is the description of the button that gets the focus
    expect(confirm.attributes('aria-describedby')).toBe(question.attributes('id'));
    expect(document.activeElement).toBe(confirm.element);
    await confirm.trigger('click');
    expect(list[0]!.remove).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  it('keeps the copy when the member changes their mind', async () => {
    const list = copies();
    const wrapper = mountWith(list);
    await wrapper.get('[data-test="delete-copy"]').trigger('click');
    await wrapper.get('[data-test="keep-copy"]').trigger('click');
    expect(list[0]!.remove).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="download-copy"]').exists()).toBe(true);
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(wrapper.get('[data-test="delete-copy"]').element)
    );
    wrapper.unmount();
  });

  it('says so when the copy could not be deleted, and keeps asking nothing more', async () => {
    const list = copies();
    list[0]!.remove.mockRejectedValue(new Error('disk'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const wrapper = mountWith(list);
    await wrapper.get('[data-test="delete-copy"]').trigger('click');
    await wrapper.get('[data-test="confirm-delete"]').trigger('click');
    await vi.waitFor(() => expect(wrapper.text()).toContain('could not be deleted'));
    wrapper.unmount();
  });
});
