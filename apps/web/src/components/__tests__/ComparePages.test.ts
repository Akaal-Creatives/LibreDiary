import { describe, it, expect } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import ComparePages from '../ComparePages.vue';
import { checkAccessibility } from '@/test/a11y-helpers';

const para = (text: string) =>
  JSON.stringify({ type: 'paragraph', content: [{ type: 'text', text }] });

const SAVED = {
  label: 'Saved text (4 December, by Asha)',
  blocks: [para('a'), para('b'), para('c'), para('d')],
};
const OLDER = {
  label: 'The text from live editing',
  blocks: [para('a'), para('X'), para('c'), para('Y'), para('Z')],
};

function mountScreen(props: Record<string, unknown> = {}) {
  return mount(ComparePages, {
    props: { first: SAVED, second: OLDER, ...props },
    attachTo: document.body,
  });
}

const groups = (wrapper: VueWrapper) => wrapper.findAll('[data-test="difference"]');
const radio = (wrapper: VueWrapper, difference: number, value: string) =>
  groups(wrapper)[difference]!.find(`input[value="${value}"]`);
const applyButton = (wrapper: VueWrapper) => wrapper.find('[data-test="apply"]');

async function choose(wrapper: VueWrapper, difference: number, value: string) {
  await radio(wrapper, difference, value).setValue(true);
}

describe('ComparePages', () => {
  it('keeps the choices and marks nothing new when the parent builds its props again', async () => {
    const wrapper = mountScreen();
    await choose(wrapper, 0, 'second');
    // The parent re-renders after every click and passes new objects with the same blocks
    await wrapper.setProps({ first: { ...SAVED }, second: { ...OLDER } });
    await wrapper.setProps({ remembered: new Map([['x', 'first' as const]]) });
    expect((radio(wrapper, 0, 'second').element as HTMLInputElement).checked).toBe(true);
    expect(wrapper.text()).not.toContain('New since you started');
    expect(wrapper.find('[data-test="status"]').text()).toContain('1 difference left to choose');
    wrapper.unmount();
  });

  it('lists only the differences, in page order, each as a numbered group', () => {
    const wrapper = mountScreen();
    const found = groups(wrapper);
    expect(found).toHaveLength(2);
    expect(found[0]!.text()).toContain('Difference 1 of 2');
    expect(found[1]!.text()).toContain('Difference 2 of 2');
    expect(found[0]!.text()).toContain('b');
    expect(found[0]!.text()).toContain('X');
    wrapper.unmount();
  });

  it('names each copy by its label and says how big it is', () => {
    const wrapper = mountScreen();
    expect(wrapper.text()).toContain('Saved text (4 December, by Asha)');
    expect(wrapper.text()).toContain('The text from live editing');
    expect(wrapper.text()).toContain('About 4 words');
    expect(wrapper.text()).toContain('About 5 words');
    wrapper.unmount();
  });

  it('preselects nothing, and holds back Apply until every difference has a choice', async () => {
    const wrapper = mountScreen();
    expect(wrapper.findAll('input[type="radio"]:checked')).toHaveLength(0);
    expect(applyButton(wrapper).attributes('disabled')).toBeDefined();
    expect(wrapper.find('[role="status"]').text()).toContain('2 differences left to choose');

    await choose(wrapper, 0, 'first');
    expect(wrapper.find('[role="status"]').text()).toContain('1 difference left to choose');
    expect(applyButton(wrapper).attributes('disabled')).toBeDefined();

    await choose(wrapper, 1, 'both');
    expect(wrapper.find('[role="status"]').text()).toContain('Every difference has a choice');
    expect(applyButton(wrapper).attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });

  it('applies exactly the blocks that were chosen, and every unchanged block once', async () => {
    const wrapper = mountScreen();
    await choose(wrapper, 0, 'second');
    await choose(wrapper, 1, 'both');
    await applyButton(wrapper).trigger('click');
    expect(wrapper.emitted('apply')).toEqual([
      [[para('a'), para('X'), para('c'), para('d'), para('Y'), para('Z')]],
    ]);
    wrapper.unmount();
  });

  it('gives the blocks of each whole-page shortcut', async () => {
    const wrapper = mountScreen();
    await wrapper.find('[data-test="shortcut-first"]').trigger('click');
    await applyButton(wrapper).trigger('click');
    await wrapper.find('[data-test="shortcut-second"]').trigger('click');
    await applyButton(wrapper).trigger('click');
    await wrapper.find('[data-test="shortcut-both"]').trigger('click');
    await applyButton(wrapper).trigger('click');
    const sent = wrapper.emitted('apply')!.map(([blocks]) => blocks);
    expect(sent[0]).toEqual(SAVED.blocks);
    expect(sent[1]).toEqual(OLDER.blocks);
    expect(sent[2]).toEqual([
      para('a'),
      para('b'),
      para('X'),
      para('c'),
      para('d'),
      para('Y'),
      para('Z'),
    ]);
    wrapper.unmount();
  });

  it('says what a shortcut leaves out before it is used', () => {
    const wrapper = mountScreen();
    expect(wrapper.find('[data-test="shortcut-first"]').text()).toContain('Saved text');
    expect(wrapper.find('[data-test="shortcut-first-note"]').text()).toBe(
      'This leaves out 3 parts that are only in the other copy.'
    );
    expect(wrapper.find('[data-test="shortcut-second-note"]').text()).toBe(
      'This leaves out 2 parts that are only in the other copy.'
    );
    expect(wrapper.find('[data-test="shortcut-both-note"]').text()).toBe(
      'This leaves out nothing.'
    );
    wrapper.unmount();
  });

  it('changes nothing on cancel', async () => {
    const wrapper = mountScreen();
    await choose(wrapper, 0, 'first');
    await wrapper.find('[data-test="cancel"]').trigger('click');
    expect(wrapper.emitted('cancel')).toHaveLength(1);
    expect(wrapper.emitted('apply')).toBeUndefined();
    await wrapper.find('[role="dialog"]').trigger('keydown', { key: 'Escape' });
    expect(wrapper.emitted('cancel')).toHaveLength(2);
    wrapper.unmount();
  });

  it('refuses a choice that would leave the page empty', async () => {
    const wrapper = mountScreen({
      first: { label: 'One', blocks: [para('a')] },
      second: { label: 'Two', blocks: [] },
    });
    await choose(wrapper, 0, 'second');
    expect(applyButton(wrapper).attributes('disabled')).toBeDefined();
    expect(wrapper.text()).toContain('These choices would leave the page empty');
    await choose(wrapper, 0, 'first');
    expect(applyButton(wrapper).attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });

  it('shows the page that the choices make, only when every difference has a choice', async () => {
    const wrapper = mountScreen();
    await wrapper.find('[data-test="toggle-preview"]').trigger('click');
    expect(wrapper.find('[data-test="preview"]').text()).toContain('Choose for every difference');
    await choose(wrapper, 0, 'second');
    await choose(wrapper, 1, 'first');
    await nextTick();
    const preview = wrapper.find('[data-test="preview"]').text();
    expect(preview).toContain('X');
    expect(preview).not.toContain('Y');
    wrapper.unmount();
  });

  it('marks the words that only one copy has, with text as well as colour', () => {
    const wrapper = mountScreen({
      first: { label: 'One', blocks: [para('the red cat')] },
      second: { label: 'Two', blocks: [para('the blue cat')] },
    });
    const marks = wrapper.findAll('mark');
    expect(marks.map((mark) => mark.text())).toEqual([
      'Only in this copy: red',
      'Only in this copy: blue',
    ]);
    wrapper.unmount();
  });

  it('shows 200 differences a page at a time, and still asks for every choice', async () => {
    const first = Array.from({ length: 200 }, (_, i) => [
      para(`same ${i}`),
      para(`one ${i}`),
    ]).flat();
    const second = Array.from({ length: 200 }, (_, i) => [
      para(`same ${i}`),
      para(`two ${i}`),
    ]).flat();
    const wrapper = mountScreen({
      first: { label: 'One', blocks: first },
      second: { label: 'Two', blocks: second },
    });
    expect(groups(wrapper).length).toBeLessThan(200);
    expect(wrapper.find('[role="status"]').text()).toContain('200 differences left to choose');
    await wrapper.find('[data-test="show-more"]').trigger('click');
    expect(groups(wrapper).length).toBeGreaterThan(25);
    await wrapper.find('[data-test="shortcut-first"]').trigger('click');
    expect(applyButton(wrapper).attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });

  it('keeps a remembered choice for a difference that did not change, and marks new ones', async () => {
    const first = mountScreen();
    await choose(first, 0, 'second');
    const [remembered] = first.emitted('choices-change')!.slice(-1) as [Map<string, string>][];
    first.unmount();
    const again = mountScreen({
      second: { ...OLDER, blocks: [para('a'), para('X'), para('c'), para('Q'), para('Z')] },
      remembered: remembered![0],
    });
    expect((radio(again, 0, 'second').element as HTMLInputElement).checked).toBe(true);
    expect((radio(again, 1, 'first').element as HTMLInputElement).checked).toBe(false);
    expect(groups(again)[1]!.text()).toContain('New since you started');
    again.unmount();
  });

  it('moves the focus to the heading and gives the dialog a name', async () => {
    const wrapper = mountScreen();
    await flushPromises();
    const dialog = wrapper.find('[role="dialog"]');
    expect(dialog.attributes('aria-modal')).toBe('true');
    const name = document.getElementById(dialog.attributes('aria-labelledby')!);
    expect(name?.textContent).toBe('Two copies of this page');
    expect(document.activeElement).toBe(name);
    wrapper.unmount();
  });

  it('uses no jargon', () => {
    const wrapper = mountScreen();
    expect(wrapper.text()).not.toMatch(/yjs|revision|lineage|conflict|merge|sync/i);
    wrapper.unmount();
  });

  it('has no axe violation', async () => {
    const wrapper = mountScreen();
    await choose(wrapper, 0, 'first');
    await checkAccessibility(wrapper);
    wrapper.unmount();
  });

  it('shows the result of a request that fails, and lets the member go on', async () => {
    const wrapper = mountScreen({ busy: true, message: 'Your choice could not be saved.' });
    expect(applyButton(wrapper).attributes('disabled')).toBeDefined();
    expect(wrapper.text()).toContain('Your choice could not be saved.');
    wrapper.unmount();
  });
});
