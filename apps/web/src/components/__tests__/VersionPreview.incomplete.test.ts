import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import { i18n } from '@/i18n';
import VersionPreview from '../VersionPreview.vue';
import type { PageVersion } from '@/services';
import type { VersionContent } from '@/services/version-content';

function preview(incomplete: boolean) {
  const content: VersionContent = {
    kind: 'text',
    text: 'The rest',
    restorable: false,
    ...(incomplete && { incomplete }),
    blocks: null,
    doc: null,
  };
  const version = { id: 'v', version: 1, title: 'T', hasSavedText: false } as PageVersion;
  return mount(VersionPreview, {
    props: { version, content, failed: false, access: 'ready', restoring: false },
    global: { plugins: [i18n] },
  });
}

describe('VersionPreview', () => {
  it.each([
    [true, 'could not be read'],
    [false, 'The editor cannot hold'],
  ])('says why a version cannot come back (incomplete: %s)', (incomplete, reason) => {
    const wrapper = preview(incomplete);
    expect(wrapper.text()).toContain('The rest');
    expect(wrapper.text()).toContain(reason);
    expect(wrapper.find('[data-test="restore"]').exists()).toBe(false);
  });
});
