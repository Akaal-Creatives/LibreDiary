import { describe, it, expect, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { i18n } from '@/i18n';
import CopyPrompt from '../CopyPrompt.vue';

const entry = (text: string) => ({
  key: JSON.stringify({ type: 'paragraph', content: [{ type: 'text', text }] }),
  json: JSON.stringify({ type: 'paragraph', content: [{ type: 'text', text }] }),
});

function mountPrompt(apply = vi.fn().mockResolvedValue({ done: true })) {
  const page = [entry('Same'), entry('Page only')];
  const copy = [entry('Same'), entry('Device only')];
  const wrapper = mount(CopyPrompt, {
    props: {
      bannerText: 'This device holds text that is not on this page.',
      copyLabel: 'On this device',
      copy,
      pageNow: () => page,
      notes: ['It may be only a part of the page.'],
      omitShortcut: 'second',
      apply,
    },
    global: { plugins: [i18n], stubs: { Teleport: true } },
    attachTo: document.body,
  });
  return { wrapper, apply, page, copy };
}

describe('CopyPrompt', () => {
  it('shows a notice first, and changes nothing until the member applies a choice', async () => {
    const { wrapper, apply } = mountPrompt();
    expect(wrapper.text()).toContain('This device holds text that is not on this page.');
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('opens the compare screen with the page against the copy, and a note', async () => {
    const { wrapper } = mountPrompt();
    await wrapper.get('[data-test="open-compare"]').trigger('click');
    await flushPromises();
    const dialog = wrapper.get('[role="dialog"]');
    expect(dialog.text()).toContain('The page now');
    expect(dialog.text()).toContain('On this device');
    expect(dialog.text()).toContain('It may be only a part of the page.');
    wrapper.unmount();
  });

  it('does not offer to keep everything from a copy that may be only a part', async () => {
    const { wrapper } = mountPrompt();
    await wrapper.get('[data-test="open-compare"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="shortcut-second"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="shortcut-first"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('gives the chosen blocks, the blocks of the page when it opened, and every node to apply', async () => {
    const { wrapper, apply, page, copy } = mountPrompt();
    await wrapper.get('[data-test="open-compare"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="shortcut-both"]').trigger('click');
    await wrapper.get('[data-test="apply"]').trigger('click');
    await flushPromises();
    const [chosen, compared, originals] = apply.mock.calls[0]!;
    expect(compared).toEqual(page.map((e) => e.key));
    expect(chosen).toContain(copy[1]!.key);
    expect(chosen).toContain(page[1]!.key);
    expect((originals as Map<string, string>).get(copy[1]!.key)).toBe(copy[1]!.json);
    wrapper.unmount();
  });

  it('keeps the screen open and says so when the apply fails', async () => {
    const { wrapper } = mountPrompt(vi.fn().mockRejectedValue(new Error('x')));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await wrapper.get('[data-test="open-compare"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="shortcut-both"]').trigger('click');
    await wrapper.get('[data-test="apply"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="message"]').text()).toContain('Your copy is still safe');
    wrapper.unmount();
  });
});
