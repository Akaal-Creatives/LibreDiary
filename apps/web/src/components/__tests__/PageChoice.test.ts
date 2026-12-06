import { describe, it, expect, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

const choice = vi.hoisted(() => ({ loadCopies: vi.fn(), applyChoice: vi.fn() }));
vi.mock('@/services/page-choice', () => choice);
const toast = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), success: vi.fn() }));
vi.mock('@/composables/useToast', () => ({ useToast: () => toast }));

import PageChoice, { resetChoiceBanner } from '../PageChoice.vue';
import { resetAdoptionOff } from '@/services/page-adoption';

const para = (text: string) =>
  JSON.stringify({ type: 'paragraph', content: [{ type: 'text', text }] });

const schema = {} as never;
const baseProps = {
  orgId: 'org-1',
  pageId: 'page-1',
  html: '<p>Saved</p>',
  revision: 4,
  schema,
  syncState: 'NEEDS_CHOICE' as const,
  canChoose: true,
  readOnly: false,
  savedAt: '2026-12-04T10:00:00Z',
  savedBy: 'Asha',
};
const mountChoice = (props: Record<string, unknown> = {}) =>
  mount(PageChoice, { props: { ...baseProps, ...props }, attachTo: document.body });

const ready = { kind: 'ready', saved: [para('Saved')], older: [para('Older')] };

async function openScreen(wrapper: ReturnType<typeof mountChoice>) {
  await wrapper.find('[data-test="open-compare"]').trigger('click');
  await flushPromises();
}

beforeEach(() => {
  vi.clearAllMocks();
  resetChoiceBanner();
  resetAdoptionOff();
  choice.loadCopies.mockResolvedValue(ready);
  choice.applyChoice.mockResolvedValue({ kind: 'applied', lineage: 'l1' });
});

describe('PageChoice', () => {
  it('shows nothing to an editable member when the screen may not be used (locked workspace)', () => {
    const wrapper = mountChoice({ canChoose: false, readOnly: false });
    expect(wrapper.text()).toBe('');
    wrapper.unmount();
  });

  it('offers no button when the copies cannot be compared, and a way to close the notice', async () => {
    choice.loadCopies.mockResolvedValue({ kind: 'skipped', reason: 'not-adoptable' });
    const wrapper = mountChoice();
    await openScreen(wrapper);
    expect(wrapper.find('[data-test="open-compare"]').exists()).toBe(false);
    await wrapper.find('[data-test="dismiss"]').trigger('click');
    expect(wrapper.text()).not.toContain('Compare');
    wrapper.unmount();
  });

  it('waits for unsent typing before it reads the copies, and clears its message when the page is live', async () => {
    const prepare = vi.fn().mockResolvedValue(undefined);
    choice.applyChoice.mockResolvedValueOnce({ kind: 'unreadable' });
    const wrapper = mountChoice({ prepare });
    await openScreen(wrapper);
    expect(prepare).toHaveBeenCalledBefore(choice.loadCopies);
    await wrapper.find('[data-test="shortcut-first"]').trigger('click');
    await wrapper.find('[data-test="apply"]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('cannot be shown here');
    await wrapper.setProps({ syncState: 'SYNCED', revision: 6 });
    await flushPromises();
    expect(wrapper.text()).not.toContain('cannot be shown here');
    wrapper.unmount();
  });

  it('asks a member who can edit to compare, and can be closed for the visit', async () => {
    const wrapper = mountChoice();
    expect(wrapper.text()).toContain(
      'This page has two different copies. Compare them and choose what to keep.'
    );
    await wrapper.find('[data-test="dismiss"]').trigger('click');
    expect(wrapper.find('[data-test="open-compare"]').exists()).toBe(false);
    wrapper.unmount();
    // The next time the page opens, the banner is back
    resetChoiceBanner();
    const again = mountChoice();
    expect(again.find('[data-test="open-compare"]').exists()).toBe(true);
    again.unmount();
  });

  it('shows nothing for a page that is not waiting, and no action to a member who cannot edit', () => {
    const live = mountChoice({ syncState: 'SYNCED' });
    expect(live.text()).toBe('');
    live.unmount();

    const viewer = mountChoice({ canChoose: false, readOnly: true });
    expect(viewer.find('button').exists()).toBe(false);
    expect(viewer.text()).toBe('Two copies of this page exist. A member who can edit will choose.');
    viewer.unmount();
  });

  it('shows the compare screen with named copies, and sends the chosen blocks once', async () => {
    const wrapper = mountChoice();
    await openScreen(wrapper);
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('Saved text (');
    expect(wrapper.text()).toContain('by Asha');
    expect(wrapper.text()).toContain('The text from live editing');

    await wrapper.find('[data-test="shortcut-first"]').trigger('click');
    await wrapper.find('[data-test="apply"]').trigger('click');
    await flushPromises();

    expect(choice.applyChoice).toHaveBeenCalledTimes(1);
    expect(choice.applyChoice.mock.calls[0]![1]).toEqual([para('Saved')]);
    expect(wrapper.emitted('applied')).toHaveLength(1);
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('Both original copies'));
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('keeps the screen and the choices when someone else changed the page, and asks for the page again', async () => {
    choice.applyChoice.mockResolvedValueOnce({ kind: 'conflict' });
    const wrapper = mountChoice();
    await openScreen(wrapper);
    await wrapper.find('[data-test="shortcut-first"]').trigger('click');
    await wrapper.find('[data-test="apply"]').trigger('click');
    await flushPromises();
    expect(wrapper.emitted('reload')).toHaveLength(1);
    expect(wrapper.find('[data-test="message"]').text()).toContain(
      'The page changed while you were choosing'
    );

    // The page comes back with a new revision: the copies are read again, the choice stays
    choice.loadCopies.mockResolvedValue({
      kind: 'ready',
      saved: [para('Saved'), para('More')],
      older: [para('Older')],
    });
    await wrapper.setProps({ revision: 5 });
    await flushPromises();
    expect(choice.loadCopies).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('tells a member who lost the race that someone else has chosen, and closes the screen', async () => {
    const wrapper = mountChoice();
    await openScreen(wrapper);
    await wrapper.setProps({ syncState: 'SYNCED', revision: 5 });
    await flushPromises();
    expect(toast.info).toHaveBeenCalledWith(
      'Someone else has just chosen. The page now shows their choice.'
    );
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('says what happened, and changes nothing, when the choice cannot be made', async () => {
    for (const [answer, text] of [
      [{ kind: 'skipped', reason: 'off' }, 'Choosing is not available right now'],
      [{ kind: 'unreadable' }, 'cannot be shown here'],
      [{ kind: 'locked' }, 'Unlock the workspace'],
    ] as const) {
      choice.applyChoice.mockResolvedValueOnce(answer);
      const wrapper = mountChoice();
      await openScreen(wrapper);
      await wrapper.find('[data-test="shortcut-first"]').trigger('click');
      await wrapper.find('[data-test="apply"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="message"]').text()).toContain(text);
      expect(wrapper.emitted('applied')).toBeUndefined();
      wrapper.unmount();
      resetChoiceBanner();
    }
    choice.applyChoice.mockRejectedValueOnce(new Error('network down'));
    const wrapper = mountChoice();
    await openScreen(wrapper);
    await wrapper.find('[data-test="shortcut-first"]').trigger('click');
    await wrapper.find('[data-test="apply"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="message"]').text()).toContain('Nothing was changed');
    wrapper.unmount();
  });

  it('reports a copy that is now the same, with nothing to choose', async () => {
    choice.loadCopies.mockResolvedValue({ kind: 'not-different' });
    const wrapper = mountChoice();
    await openScreen(wrapper);
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('There is nothing left to choose between');
    wrapper.unmount();
  });
});
