import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import * as Y from 'yjs';
import ImageNodeView from '../ImageNodeView.vue';
import { annotationEntryKey } from '../useAnnotationSync';

const { previewUrl } = vi.hoisted(() => ({ previewUrl: vi.fn() }));
vi.mock('@/stores/uploads', () => ({ useUploadsStore: () => ({ previewUrl }) }));

// Mock vue-konva (AnnotationLayer uses it)
vi.mock('vue-konva', () => ({
  __esModule: true,
  default: { install: vi.fn() },
}));

// Stub Konva components used by AnnotationLayer
const konvaStubs = {
  'v-stage': { template: '<div class="v-stage"><slot /></div>', props: ['config'] },
  'v-layer': { template: '<div class="v-layer"><slot /></div>' },
  'v-line': { template: '<div class="v-line" />', props: ['config'] },
  'v-rect': { template: '<div class="v-rect" />', props: ['config'] },
  'v-ellipse': { template: '<div class="v-ellipse" />', props: ['config'] },
  'v-arrow': { template: '<div class="v-arrow" />', props: ['config'] },
  'v-text': { template: '<div class="v-text" />', props: ['config'] },
  'v-circle': { template: '<div class="v-circle" />', props: ['config'] },
  'v-group': { template: '<div class="v-group"><slot /></div>', props: ['config'] },
};

function createMockNode(attrs: Record<string, unknown> = {}) {
  return {
    attrs: {
      src: 'https://example.com/image.png',
      alt: 'Test image',
      title: null,
      ...attrs,
    },
  };
}

// jsdom does no layout; give images a displayed size
const sizeDescriptors = ['clientWidth', 'clientHeight'] as const;
beforeAll(() => {
  Object.defineProperty(HTMLImageElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 400,
  });
  Object.defineProperty(HTMLImageElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 300,
  });
});
afterAll(() => {
  for (const name of sizeDescriptors)
    delete (HTMLImageElement.prototype as unknown as Record<string, unknown>)[name];
});

function mountNodeView(
  overrides: Record<string, unknown> = {},
  options: { ydoc?: Y.Doc | null; isEditable?: boolean } = {}
) {
  return mount(ImageNodeView, {
    props: {
      node: createMockNode(overrides),
      updateAttributes: vi.fn(),
      editor: { isEditable: options.isEditable ?? true },
      extension: { options: { ydoc: options.ydoc ?? null } },
    },
    global: {
      stubs: konvaStubs,
    },
  });
}

describe('ImageNodeView', () => {
  describe('an image added offline', () => {
    it('shows the local copy and offers no annotations until it is uploaded', async () => {
      previewUrl.mockReset().mockResolvedValue('blob:local-1');
      const wrapper = mountNodeView({ src: 'pending-upload:img-00000001' });
      await flushPromises();

      expect(previewUrl).toHaveBeenCalledWith('img-00000001');
      expect(wrapper.find('img').attributes('src')).toBe('blob:local-1');
      expect(wrapper.find('[data-testid="annotate-btn"]').exists()).toBe(false);
    });

    it('shows a waiting placeholder when this browser does not hold the image', async () => {
      previewUrl.mockReset().mockResolvedValue(null);
      const wrapper = mountNodeView({ src: 'pending-upload:img-00000002' });
      await flushPromises();

      expect(wrapper.find('img').exists()).toBe(false);
      expect(wrapper.find('[data-testid="image-waiting"]').text()).toBeTruthy();
    });

    it('never puts the placeholder src into an img element', async () => {
      previewUrl.mockReset().mockReturnValue(new Promise(() => {}));
      const wrapper = mountNodeView({ src: 'pending-upload:img-00000003' });
      await flushPromises();
      expect(wrapper.html()).not.toContain('src="pending-upload:');
    });
  });

  describe('rendering', () => {
    it('should render an image with the correct src', () => {
      const wrapper = mountNodeView();
      const img = wrapper.find('img');
      expect(img.exists()).toBe(true);
      expect(img.attributes('src')).toBe('https://example.com/image.png');
    });

    it('should render an image with the correct alt text', () => {
      const wrapper = mountNodeView({ alt: 'My photo' });
      const img = wrapper.find('img');
      expect(img.attributes('alt')).toBe('My photo');
    });

    it('should have the image-node-view wrapper class', () => {
      const wrapper = mountNodeView();
      expect(wrapper.find('.image-node-view').exists()).toBe(true);
    });

    it('should not show annotation layer by default', () => {
      const wrapper = mountNodeView();
      expect(wrapper.find('.annotation-layer').exists()).toBe(false);
    });
  });

  describe('annotation activation', () => {
    it('should show annotate button on hover/focus', () => {
      const wrapper = mountNodeView();
      // The annotate button should exist (visible on hover via CSS)
      expect(wrapper.find('[data-testid="annotate-btn"]').exists()).toBe(true);
    });

    it('should activate annotation layer when annotate button is clicked', async () => {
      const wrapper = mountNodeView();
      const btn = wrapper.find('[data-testid="annotate-btn"]');
      await btn.trigger('click');
      expect(wrapper.find('.annotation-layer').exists()).toBe(true);
    });

    it('should deactivate annotation layer when close button is clicked', async () => {
      const wrapper = mountNodeView();
      // Activate first
      await wrapper.find('[data-testid="annotate-btn"]').trigger('click');
      expect(wrapper.find('.annotation-layer').exists()).toBe(true);

      // Now close
      const closeBtn = wrapper.find('[data-testid="close-annotations-btn"]');
      await closeBtn.trigger('click');
      expect(wrapper.find('.annotation-layer').exists()).toBe(false);
    });
  });

  describe('persistence', () => {
    const SRC = 'https://example.com/image.png';
    const stored = {
      id: 'a1',
      type: 'rectangle',
      x: 0.1,
      y: 0.1,
      width: 0.5,
      height: 0.5,
      fill: '#000000',
      stroke: '#000000',
      strokeWidth: 0.005,
      opacity: 1,
      createdBy: 'u',
      createdAt: '2026-11-29T00:00:00.000Z',
      v: 2,
    };

    it('shows annotations saved in the page doc without entering annotate mode', async () => {
      const ydoc = new Y.Doc();
      ydoc.getMap('annotations').set(annotationEntryKey(SRC, 'a1'), JSON.stringify(stored));
      const wrapper = mountNodeView({}, { ydoc });
      await wrapper.find('img').trigger('load');
      expect(wrapper.find('.annotation-layer').exists()).toBe(true);
      expect(wrapper.find('.annotation-layer').classes()).toContain('annotation-layer--idle');
      expect(wrapper.findAll('.v-rect')).toHaveLength(1);
    });

    it('shows an annotation that another client adds', async () => {
      const ydoc = new Y.Doc();
      const wrapper = mountNodeView({}, { ydoc });
      await wrapper.find('img').trigger('load');
      expect(wrapper.findAll('.v-rect')).toHaveLength(0);

      const remote = new Y.Doc();
      remote.getMap('annotations').set(annotationEntryKey(SRC, 'a1'), JSON.stringify(stored));
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote));
      await wrapper.vm.$nextTick();
      expect(wrapper.findAll('.v-rect')).toHaveLength(1);
    });

    it('hides the annotate button for readers', () => {
      const wrapper = mountNodeView({}, { isEditable: false });
      expect(wrapper.find('[data-testid="annotate-btn"]').exists()).toBe(false);
    });
  });

  describe('accessibility', () => {
    it('should have role="img" on the wrapper when not annotating', () => {
      const wrapper = mountNodeView();
      const imgWrapper = wrapper.find('.image-node-view__image-wrapper');
      expect(imgWrapper.attributes('role')).toBe('img');
    });

    it('annotate button should have aria-label', () => {
      const wrapper = mountNodeView();
      const btn = wrapper.find('[data-testid="annotate-btn"]');
      expect(btn.attributes('aria-label')).toBeDefined();
    });
  });
});
