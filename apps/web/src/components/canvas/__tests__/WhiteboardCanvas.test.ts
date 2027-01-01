import { afterEach, describe, expect, it } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import WhiteboardCanvas from '../WhiteboardCanvas.vue';

const group = defineComponent({
  setup:
    (_, { slots }) =>
    () =>
      h('div', slots.default?.()),
});
const stage = defineComponent({
  setup(_, { slots, expose }) {
    expose({ getStage: () => undefined });
    return () => h('div', slots.default?.());
  },
});
const text = defineComponent({
  name: 'VText',
  emits: ['dblclick'],
  setup: () => () => h('span'),
});
const node = {
  hide: () => undefined,
  show: () => undefined,
  absolutePosition: () => ({ x: 0, y: 0 }),
  width: () => 100,
  height: () => 20,
};

let wrapper: VueWrapper;
afterEach(() => wrapper.unmount());

function openTextField() {
  const element = { id: 't1', type: 'text', x: 0, y: 0, width: 100, height: 20, text: 'before' };
  wrapper = mount(WhiteboardCanvas, {
    props: { elements: { t1: element }, activeTool: 'select', readOnly: false } as never,
    global: {
      components: { VStage: stage, VLayer: group, VGroup: group, VText: text },
      stubs: { VTransformer: true, VRect: true },
    },
  });
  wrapper.findComponent(text).vm.$emit('dblclick', { target: node });
  const field = document.querySelector<HTMLTextAreaElement>('body > textarea')!;
  field.value = 'secret';
  return field;
}

describe('the text field of a canvas', () => {
  it('gives its text and goes away when the canvas takes no more edits', async () => {
    openTextField();
    await wrapper.setProps({ readOnly: true } as never);
    expect(wrapper.emitted('updateElement')).toEqual([['t1', { text: 'secret' }]]);
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('gives its text once when it loses the focus', () => {
    openTextField().dispatchEvent(new Event('blur'));
    expect(wrapper.emitted('updateElement')).toHaveLength(1);
    expect(document.querySelector('textarea')).toBeNull();
  });
});
