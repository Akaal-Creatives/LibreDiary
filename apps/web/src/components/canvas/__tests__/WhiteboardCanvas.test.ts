import { afterEach, describe, expect, it } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import WhiteboardCanvas from '../WhiteboardCanvas.vue';
import { ELEMENT_DEFAULTS } from '../canvasTypes';

const group = defineComponent({
  setup:
    (_, { slots }) =>
    () =>
      h('div', slots.default?.()),
});
const stage = defineComponent({
  name: 'VStage',
  emits: ['click'],
  setup(_, { slots, expose }) {
    expose({
      getStage: () => ({
        getPointerPosition: () => ({ x: 300, y: 200 }),
        container: () => document.body,
        draw: () => undefined,
      }),
    });
    return () => h('div', slots.default?.());
  },
});
const transformer = defineComponent({
  setup(_, { expose }) {
    expose({ getNode: () => ({ nodes: () => undefined }) });
    return () => h('div');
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

/** A click where there is no element: Konva gives the stage itself as the target. */
function clickEmptyCanvas(props: Record<string, unknown>, button = 0) {
  wrapper = mount(WhiteboardCanvas, {
    props: { elements: {}, activeTool: 'sticky', readOnly: false, ...props } as never,
    global: {
      components: { VStage: stage, VLayer: group, VTransformer: transformer },
    },
  });
  const target = { getStage: () => target };
  return () => wrapper.findComponent(stage).vm.$emit('click', { target, evt: { button } });
}

describe('a click on an empty part of the canvas', () => {
  it.each(Object.keys(ELEMENT_DEFAULTS))('adds a %s around the pointer', (activeTool) => {
    clickEmptyCanvas({ activeTool })();
    const { width, height } = ELEMENT_DEFAULTS[activeTool as keyof typeof ELEMENT_DEFAULTS];
    expect(wrapper.emitted('addElement')).toEqual([
      [
        expect.objectContaining({
          type: activeTool,
          x: 300 - width! / 2,
          y: 200 - height! / 2,
        }),
      ],
    ]);
  });

  it.each([
    ['the select tool', { activeTool: 'select' }],
    ['no tool', { activeTool: 'none' }],
    ['a read-only canvas', { readOnly: true }],
  ])('adds nothing with %s', (_, props) => {
    clickEmptyCanvas(props)();
    expect(wrapper.emitted('addElement')).toBeUndefined();
  });

  it.each([1, 2])('adds nothing with mouse button %i', (button) => {
    clickEmptyCanvas({}, button)();
    expect(wrapper.emitted('addElement')).toBeUndefined();
  });

  it('adds nothing when the click ends a pan', async () => {
    const click = clickEmptyCanvas({});
    await wrapper.trigger('mousedown', { button: 0, altKey: true });
    click();
    expect(wrapper.emitted('addElement')).toBeUndefined();
  });
});
