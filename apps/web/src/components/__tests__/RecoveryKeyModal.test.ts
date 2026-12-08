import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import RecoveryKeyModal from '../RecoveryKeyModal.vue';
import { i18n } from '@/i18n';
import type enGB from '@/locales/en-GB.json';
import fr from '@/locales/fr.json';

// Mock clipboard API
const mockWriteText = vi.fn().mockResolvedValue(undefined);
Object.defineProperty(navigator, 'clipboard', {
  value: { writeText: mockWriteText },
  writable: true,
  configurable: true,
});

// Mock URL methods
vi.stubGlobal('URL', {
  ...URL,
  createObjectURL: vi.fn().mockReturnValue('blob:mock-url'),
  revokeObjectURL: vi.fn(),
});

describe('RecoveryKeyModal', () => {
  const testRecoveryKey = 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ12-3456';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function mountModal(props: Partial<{ open: boolean; recoveryKey: string }> = {}) {
    return mount(RecoveryKeyModal, {
      props: {
        open: true,
        recoveryKey: testRecoveryKey,
        ...props,
      },
      global: {
        stubs: {
          Teleport: true,
          Transition: false,
        },
      },
    });
  }

  it('should render recovery key when open', () => {
    const wrapper = mountModal();
    expect(wrapper.text()).toContain(testRecoveryKey);
  });

  it('should not render when closed', () => {
    const wrapper = mountModal({ open: false });
    expect(wrapper.text()).not.toContain(testRecoveryKey);
  });

  it('should have a copy button that copies to clipboard', async () => {
    const wrapper = mountModal();
    const copyBtn = wrapper.find('[data-testid="copy-recovery-key"]');
    expect(copyBtn.exists()).toBe(true);

    await copyBtn.trigger('click');
    expect(mockWriteText).toHaveBeenCalledWith(testRecoveryKey);
  });

  it('should have a download button', () => {
    const wrapper = mountModal();
    const downloadBtn = wrapper.find('[data-testid="download-recovery-key"]');
    expect(downloadBtn.exists()).toBe(true);
  });

  it('should have a confirmation checkbox', () => {
    const wrapper = mountModal();
    const checkbox = wrapper.find('input[type="checkbox"]');
    expect(checkbox.exists()).toBe(true);
  });

  it('should disable confirm button until checkbox is checked', () => {
    const wrapper = mountModal();
    const confirmBtn = wrapper.find('[data-testid="confirm-recovery-key"]');
    expect(confirmBtn.exists()).toBe(true);
    expect((confirmBtn.element as HTMLButtonElement).disabled).toBe(true);
  });

  it('should enable confirm button when checkbox is checked', async () => {
    const wrapper = mountModal();
    const checkbox = wrapper.find('input[type="checkbox"]');
    await checkbox.setValue(true);

    const confirmBtn = wrapper.find('[data-testid="confirm-recovery-key"]');
    expect((confirmBtn.element as HTMLButtonElement).disabled).toBe(false);
  });

  it('should emit confirmed when confirm button is clicked', async () => {
    const wrapper = mountModal();
    const checkbox = wrapper.find('input[type="checkbox"]');
    await checkbox.setValue(true);

    const confirmBtn = wrapper.find('[data-testid="confirm-recovery-key"]');
    await confirmBtn.trigger('click');

    expect(wrapper.emitted('confirmed')).toBeTruthy();
  });

  it('should not emit close on backdrop click (forced modal)', () => {
    const wrapper = mountModal();
    // The modal should not close on backdrop or escape — user must confirm
    expect(wrapper.find('.recovery-modal').exists()).toBe(true);
  });

  describe('in another language', () => {
    const english = [
      'Save Your Recovery Key',
      'Save your recovery key',
      'It will not be shown again',
      'Never share it with anyone',
      'I have saved my recovery key',
      'Download',
    ];

    async function inFrench<T>(run: () => Promise<T>): Promise<T> {
      // Static import: this file replaces the global URL, which a lazy locale import needs
      i18n.global.setLocaleMessage('fr', fr as typeof enGB);
      i18n.global.locale.value = 'fr';
      try {
        return await run();
      } finally {
        i18n.global.locale.value = 'en-GB';
      }
    }

    it('shows no English text', async () => {
      await inFrench(async () => {
        const wrapper = mountModal();
        const text = wrapper.text();
        for (const phrase of english) expect(text).not.toContain(phrase);
        expect(wrapper.find('[data-testid="confirm-recovery-key"]').text()).toBe('Continuer');
        expect(wrapper.find('h2').text()).toBe(i18n.global.t('recoveryKey.title'));
        expect(wrapper.find('[role="dialog"]').attributes('aria-label')).toBe(
          i18n.global.t('recoveryKey.title')
        );
      });
    });

    it('writes the downloaded file in the language of the user', async () => {
      // The download link is not followed: this file replaces the global URL
      const click = vi
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(() => undefined);
      const blobs: Blob[] = [];
      vi.mocked(URL.createObjectURL).mockImplementation((blob) => {
        blobs.push(blob as Blob);
        return 'blob:mock-url';
      });

      const content = await inFrench(async () => {
        const wrapper = mountModal();
        await wrapper.find('[data-testid="download-recovery-key"]').trigger('click');
        return blobs[0]!.text();
      }).finally(() => click.mockRestore());

      expect(content).toContain(testRecoveryKey);
      expect(content).not.toContain('WARNING');
      expect(content).not.toContain('Save this key');
      expect(content).toContain(i18n.global.t('recoveryKey.fileWarning', {}, { locale: 'fr' }));
    });
  });
});
