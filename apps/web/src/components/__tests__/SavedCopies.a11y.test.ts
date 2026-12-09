// @vitest-environment jsdom
// The saved copies of the version history have no axe violation (LD-37.1)
import { describe, it, expect, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { i18n } from '@/i18n';
import { mount } from '@vue/test-utils';
import VersionList from '../VersionList.vue';
import SavedCopyPreview from '../SavedCopyPreview.vue';
import { checkAccessibility } from '@/test/a11y-helpers';
import type { SavedCopySummary } from '@/services/pages.service';
import * as Y from 'yjs';

// The canvas draws with Konva, which jsdom cannot run: the stub keeps its focusable frame
vi.mock('@/components/canvas/WhiteboardCanvas.vue', () => ({
  __esModule: true,
  default: { template: '<div class="canvas-wrap" tabindex="0"><canvas /></div>' },
}));

const copy: SavedCopySummary = {
  id: 'copy-1',
  kind: 'SERVER_HTML',
  reason: 'CHOICE',
  payloadFormat: 'HTML_PLAIN',
  deviceLabel: null,
  createdAt: '2026-12-06T10:00:00.000Z',
  createdBy: { id: 'user-2', name: 'Asha' },
  size: 12,
};

describe('saved copies accessibility', () => {
  it('has no axe violation in the list', async () => {
    await checkAccessibility(
      mount(VersionList, {
        attachTo: document.body,
        props: { versions: [], copies: [copy], focusId: null },
      })
    );
  });

  it('has no axe violation in the preview with both actions', async () => {
    await checkAccessibility(
      mount(SavedCopyPreview, {
        attachTo: document.body,
        props: {
          copy,
          content: { kind: 'text', text: 'Old words', blocks: [], doc: null, html: null },
          failed: false,
          access: 'ready',
          restoring: false,
        },
      })
    );
  });

  it('has no axe violation in the canvas preview with its action', async () => {
    const doc = new Y.Doc();
    doc.getMap('canvas-elements').set('e1', { id: 'e1', type: 'sticky', x: 0, y: 0 });
    const preview = mount(SavedCopyPreview, {
      attachTo: document.body,
      props: {
        copy,
        content: { kind: 'text', text: '', blocks: null, doc, html: null },
        failed: false,
        access: 'ready',
        restoring: false,
        canvas: true,
      },
    });
    await vi.waitFor(() => expect(preview.find('.canvas-wrap').exists()).toBe(true));
    expect(preview.find('[data-test="add-back"]').exists()).toBe(true);
    await checkAccessibility(preview);
  });

  it('shows the copy in the read-only editor, with the text as a fallback', async () => {
    const props = {
      copy,
      failed: false,
      access: 'ready' as const,
      restoring: false,
    };
    setActivePinia(createPinia());
    const page = mount(SavedCopyPreview, {
      attachTo: document.body,
      global: { plugins: [i18n], stubs: { Teleport: true } },
      props: {
        ...props,
        content: {
          kind: 'text',
          text: 'Old words',
          blocks: [],
          doc: null,
          html: '<p>Old words</p>',
        },
      },
    });
    const region = page.find('[data-test="preview-page"]');
    expect(region.exists()).toBe(true);
    await vi.waitFor(() => expect(region.text()).toContain('Old words'), { timeout: 20_000 });
    expect(region.find('[contenteditable="true"]').exists()).toBe(false);
    page.unmount();

    const plain = mount(SavedCopyPreview, {
      props: {
        ...props,
        content: { kind: 'text', text: 'Old words', blocks: [], doc: null, html: null },
      },
    });
    expect(plain.find('.preview-text').text()).toBe('Old words');
  }, 30_000);
});
