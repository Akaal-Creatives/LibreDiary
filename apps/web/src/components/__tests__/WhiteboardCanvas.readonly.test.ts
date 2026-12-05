// @vitest-environment jsdom
// A read-only canvas ignores the gestures that would change an element.
import { describe, it, expect, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import WhiteboardCanvas from '../canvas/WhiteboardCanvas.vue';

const note = { id: 'n1', type: 'sticky' as const, x: 0, y: 0, width: 100, height: 80, text: 'a' };

interface Gestures {
  selectedId: string | null;
  handleStageClick: (e: unknown) => void;
  handleKeyDown: (e: unknown) => void;
  handleTextDblClick: (id: string, e: unknown) => void;
}

function mountBoard(readOnly: boolean, activeTool: string) {
  return mount(WhiteboardCanvas, {
    props: { elements: { n1: note }, activeTool, readOnly },
    shallow: true,
    global: {
      stubs: {
        'v-stage': {
          template: '<div />',
          methods: {
            getStage: () => ({ getPointerPosition: () => ({ x: 10, y: 10 }) }),
          },
        },
      },
    },
  });
}

describe('WhiteboardCanvas read-only', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it.each([
    [true, 0],
    [false, 1],
  ])('readOnly %s lets %i delete and add through', (readOnly, count) => {
    const wrapper = mountBoard(readOnly, 'sticky');
    const board = wrapper.vm as unknown as Gestures;

    board.selectedId = 'n1';
    board.handleKeyDown({ key: 'Delete', target: document.body });
    board.handleStageClick({ target: { getStage: () => null } });

    expect(wrapper.emitted('deleteElement') ?? []).toHaveLength(count);
    expect(wrapper.emitted('addElement') ?? []).toHaveLength(count);
  });

  it('opens no text editor on a read-only canvas', () => {
    const board = mountBoard(true, 'select').vm as unknown as Gestures;

    board.handleTextDblClick('n1', { target: { hide: () => undefined } });

    expect(document.querySelector('textarea')).toBeNull();
  });
});
