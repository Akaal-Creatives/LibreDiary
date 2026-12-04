import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { shallowMount, flushPromises, enableAutoUnmount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { defineComponent, h, onMounted } from 'vue';
import { signIn } from '@/test/unlock-fixtures';
import { i18n } from '@/i18n';
import AppLayout from '../AppLayout.vue';
import UnlockWorkspaceDialog from '@/components/UnlockWorkspaceDialog.vue';
import EncryptionRecoveryModal from '@/components/EncryptionRecoveryModal.vue';
import { useUnlockPrompt } from '@/composables/useUnlockPrompt';
import { viewEpoch } from '@/composables/viewEpoch';
import { useAuthStore } from '@/stores/auth';
import { encryptionService } from '@/services/encryption.service';

enableAutoUnmount(afterEach);

const mounted = vi.hoisted(() => ({ views: 0 }));

vi.mock('@/services/encryption.service', () => ({
  encryptionService: { getStatus: vi.fn() },
}));
vi.mock('@/composables', () => ({ useTheme: () => ({}) }));
vi.mock('vue-router', () => ({
  RouterView: defineComponent({
    name: 'RouterView',
    setup() {
      onMounted(() => mounted.views++);
      return () => h('div');
    },
  }),
}));

describe('AppLayout: unlock', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.resetAllMocks();
    mounted.views = 0;
    vi.mocked(encryptionService.getStatus).mockResolvedValue({ isSetUp: true });
  });

  afterEach(() => {
    useAuthStore().user = null;
  });

  const mountLayout = () =>
    shallowMount(AppLayout, {
      global: { plugins: [i18n], stubs: { RouterView: false } },
    });

  it('mounts the dialog once and opens it after sign-in', async () => {
    signIn();
    const wrapper = mountLayout();
    await flushPromises();

    expect(wrapper.findAllComponents(UnlockWorkspaceDialog)).toHaveLength(1);
    expect(useUnlockPrompt().open.value).toBe(true);
  });

  it('opens it after a switch to a locked encrypted workspace', async () => {
    const auth = signIn([false, true]);
    mountLayout();
    await flushPromises();
    expect(useUnlockPrompt().open.value).toBe(false);

    auth.currentOrganizationId = 'org-2';
    await flushPromises();

    expect(useUnlockPrompt().open.value).toBe(true);
  });

  it('remounts the view when the epoch changes', async () => {
    signIn([false]);
    mountLayout();
    await flushPromises();
    expect(mounted.views).toBe(1);

    viewEpoch.value++;
    await flushPromises();

    expect(mounted.views).toBe(2);
  });

  it('opens the recovery flow, and treats a recovery as an unlock', async () => {
    signIn();
    const wrapper = mountLayout();
    await flushPromises();
    const recovery = wrapper.findComponent(EncryptionRecoveryModal);
    const before = viewEpoch.value;

    wrapper.findComponent(UnlockWorkspaceDialog).vm.$emit('forgot');
    await flushPromises();
    expect(recovery.props('open')).toBe(true);
    expect(useUnlockPrompt().open.value).toBe(false);

    recovery.vm.$emit('recovered');
    recovery.vm.$emit('close');
    await flushPromises();

    expect(recovery.props('open')).toBe(false);
    expect(useUnlockPrompt().open.value).toBe(false);
    expect(viewEpoch.value).toBe(before + 1);
  });

  it('returns to the dialog when the recovery flow is cancelled', async () => {
    signIn();
    const wrapper = mountLayout();
    await flushPromises();
    wrapper.findComponent(UnlockWorkspaceDialog).vm.$emit('forgot');
    await flushPromises();

    wrapper.findComponent(EncryptionRecoveryModal).vm.$emit('close');
    await flushPromises();

    expect(useUnlockPrompt().open.value).toBe(true);
  });
});
