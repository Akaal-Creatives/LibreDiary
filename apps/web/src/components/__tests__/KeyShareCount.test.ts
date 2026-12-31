import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { encryptionService } from '@/services/encryption.service';
import KeyShareCount from '../KeyShareCount.vue';

vi.mock('@/services/encryption.service', () => ({
  encryptionService: { listWorkspaceKeyShares: vi.fn() },
}));

const HINT =
  'The other shares are classical. Each one changes when its member unlocks the workspace.';

describe('KeyShareCount', () => {
  beforeEach(() => {
    vi.mocked(encryptionService.listWorkspaceKeyShares).mockReset();
  });

  async function mountWith(versions: number[]) {
    vi.mocked(encryptionService.listWorkspaceKeyShares).mockResolvedValue(
      versions.map((version) => ({ version })) as never
    );
    const wrapper = mount(KeyShareCount, { props: { organizationId: 'org-1' } });
    await flushPromises();
    return wrapper;
  }

  it('counts the hybrid shares and says how the others change', async () => {
    const wrapper = await mountWith([2, 1, 2]);
    expect(wrapper.text()).toContain('Post-quantum key shares: 2 of 3');
    expect(wrapper.text()).toContain(HINT);
  });

  it('says nothing of classical shares when there are none', async () => {
    const wrapper = await mountWith([2, 2]);
    expect(wrapper.text()).toBe('Post-quantum key shares: 2 of 2');
  });

  it('shows nothing when the shares cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(encryptionService.listWorkspaceKeyShares).mockRejectedValue(new Error('offline'));
    const wrapper = mount(KeyShareCount, { props: { organizationId: 'org-1' } });
    await flushPromises();
    expect(wrapper.find('[data-testid="key-share-count"]').exists()).toBe(false);
  });
});
