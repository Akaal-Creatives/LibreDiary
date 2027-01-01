import { afterEach, describe, expect, it } from 'vitest';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { checkAccessibility } from '@/test/a11y-helpers';
import SealedSyncNotices from '../SealedSyncNotices.vue';

enableAutoUnmount(afterEach);

const nothing = { saveProblem: null, unreadable: false, unusedCopy: false };
const show = (props: Partial<InstanceType<typeof SealedSyncNotices>['$props']>) =>
  mount(SealedSyncNotices, {
    props: { ...nothing, ...props },
    attachTo: document.body,
  });

describe('SealedSyncNotices', () => {
  it('shows nothing while all is well', () => {
    expect(show({}).text()).toBe('');
  });

  it.each(['too-large', 'page-full', 'refused'] as const)(
    'says with an alert that the edits are not saved: %s',
    async (saveProblem) => {
      const wrapper = show({ saveProblem });
      const alert = wrapper.get('[role="alert"]');
      expect(alert.text()).toContain('not being saved');
      expect(alert.text()).toContain('Copy the text you need');
      await checkAccessibility(wrapper);
    }
  );

  it('tells quietly about a part that did not open, and about a copy that is not used', () => {
    const wrapper = show({ unreadable: true, unusedCopy: true });
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="unreadable-part"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="unused-copy"]').exists()).toBe(true);
  });
});
