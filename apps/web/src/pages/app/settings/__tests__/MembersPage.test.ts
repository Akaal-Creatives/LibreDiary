import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';

// Hoist mocks so they are available before module imports
const { mockAuthStore, mockOrgsStore, mockEncryptionService, mockUseEncryption } = vi.hoisted(
  () => ({
    mockAuthStore: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      user: { id: 'user-1', name: 'Test User', email: 'test@example.com' } as any,
      currentOrganizationId: 'org-1',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      currentOrganization: { id: 'org-1', name: 'Test Org', isEncrypted: false } as any,
    },
    mockOrgsStore: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      members: [] as any[],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      invites: [] as any[],
      isOwner: false,
      isAdmin: false,
      canManageMembers: false,
      canManageInvites: false,
      fetchOrganization: vi.fn(),
      fetchMembers: vi.fn(),
      fetchInvites: vi.fn(),
      updateMemberRole: vi.fn(),
      removeMember: vi.fn(),
      cancelInvite: vi.fn(),
      resendInvite: vi.fn(),
    },
    mockEncryptionService: {
      getPendingMembers: vi.fn(),
      listWorkspaceKeyShares: vi.fn(),
    },
    mockUseEncryption: { isUnlocked: { value: false } },
  })
);

vi.mock('@/stores', () => ({
  useAuthStore: () => mockAuthStore,
}));

vi.mock('@/stores/organizations', () => ({
  useOrganizationsStore: () => mockOrgsStore,
}));

vi.mock('@/services', () => ({
  ApiError: class ApiError extends Error {
    constructor(
      public code: string,
      message: string
    ) {
      super(message);
      this.name = 'ApiError';
    }
  },
}));

vi.mock('@/services/encryption.service', () => ({
  encryptionService: mockEncryptionService,
}));

vi.mock('@/composables/useEncryption', () => ({
  useEncryption: () => mockUseEncryption,
}));

vi.mock('@/components/GrantAccessDialog.vue', () => ({
  default: {
    name: 'GrantAccessDialog',
    template: '<div />',
    props: ['member', 'organizationId'],
    emits: ['close', 'granted'],
  },
}));

vi.mock('@/components/MemberRoleBadge.vue', () => ({
  default: {
    name: 'MemberRoleBadge',
    template: '<span class="stub-role-badge">{{ role }}</span>',
    props: ['role', 'size'],
  },
}));

vi.mock('@/components/InviteMemberModal.vue', () => ({
  default: {
    name: 'InviteMemberModal',
    template: '<div class="stub-invite-modal" />',
    props: ['open'],
    emits: ['close', 'invited'],
  },
}));

vi.mock('@/components/skeletons/SettingsListSkeleton.vue', () => ({
  default: {
    name: 'SettingsListSkeleton',
    template: '<div class="stub-settings-skeleton" />',
  },
}));

import MembersPage from '../MembersPage.vue';

function mountPage() {
  return mount(MembersPage, {
    global: {
      stubs: { Teleport: true },
    },
  });
}

describe('MembersPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());

    // Reset store defaults
    mockAuthStore.user = { id: 'user-1', name: 'Test User', email: 'test@example.com' };
    mockAuthStore.currentOrganizationId = 'org-1';
    mockAuthStore.currentOrganization = { id: 'org-1', name: 'Test Org', isEncrypted: false };

    mockOrgsStore.members = [];
    mockOrgsStore.invites = [];
    mockOrgsStore.isOwner = false;
    mockOrgsStore.isAdmin = false;
    mockOrgsStore.canManageMembers = false;
    mockOrgsStore.canManageInvites = false;

    mockOrgsStore.fetchOrganization.mockResolvedValue(undefined);
    mockOrgsStore.fetchMembers.mockResolvedValue(undefined);
    mockOrgsStore.fetchInvites.mockResolvedValue(undefined);
    mockOrgsStore.updateMemberRole.mockResolvedValue(undefined);
    mockOrgsStore.removeMember.mockResolvedValue(undefined);
    mockOrgsStore.cancelInvite.mockResolvedValue(undefined);
    mockOrgsStore.resendInvite.mockResolvedValue(undefined);

    mockEncryptionService.getPendingMembers.mockResolvedValue([]);
    mockEncryptionService.listWorkspaceKeyShares.mockResolvedValue([]);

    mockUseEncryption.isUnlocked = { value: false };
  });

  // ---- Page Header ----

  describe('page header', () => {
    it('renders the page title "Members"', async () => {
      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.page-title').text()).toBe('Members');
    });

    it('displays the organisation name in the subtitle', async () => {
      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.text()).toContain('Test Org');
    });

    it('shows the invite button when user can manage members', async () => {
      mockOrgsStore.canManageMembers = true;
      const wrapper = mountPage();
      await flushPromises();

      const inviteBtn = wrapper.find('.btn-primary');
      expect(inviteBtn.exists()).toBe(true);
      expect(inviteBtn.text()).toContain('Invite Member');
    });

    it('hides the invite button when user cannot manage members', async () => {
      mockOrgsStore.canManageMembers = false;
      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.btn-primary').exists()).toBe(false);
    });
  });

  // ---- Loading State ----

  describe('loading state', () => {
    it('shows loading state while data is being fetched', () => {
      mockOrgsStore.fetchOrganization.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve(undefined), 100))
      );
      const wrapper = mountPage();

      expect(wrapper.find('.stub-settings-skeleton').exists()).toBe(true);
    });

    it('hides loading state after data loads', async () => {
      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.stub-settings-skeleton').exists()).toBe(false);
    });
  });

  // ---- Members List ----

  describe('members list', () => {
    const mockMembers = [
      {
        id: 'member-1',
        userId: 'user-1',
        role: 'OWNER' as const,
        user: { name: 'Test User', email: 'test@example.com' },
      },
      {
        id: 'member-2',
        userId: 'user-2',
        role: 'ADMIN' as const,
        user: { name: 'Admin User', email: 'admin@example.com' },
      },
      {
        id: 'member-3',
        userId: 'user-3',
        role: 'MEMBER' as const,
        user: { name: '', email: 'member@example.com' },
      },
    ];

    it('displays all members', async () => {
      mockOrgsStore.members = mockMembers;
      const wrapper = mountPage();
      await flushPromises();

      const memberCards = wrapper.findAll('.member-card');
      expect(memberCards).toHaveLength(3);
    });

    it('shows member name and email', async () => {
      mockOrgsStore.members = [mockMembers[1]];
      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.text()).toContain('Admin User');
      expect(wrapper.text()).toContain('admin@example.com');
    });

    it('falls back to email when name is empty', async () => {
      mockOrgsStore.members = [mockMembers[2]];
      const wrapper = mountPage();
      await flushPromises();

      const memberName = wrapper.find('.member-name');
      expect(memberName.text()).toContain('member@example.com');
    });

    it('shows "(You)" badge for the current user', async () => {
      mockOrgsStore.members = mockMembers;
      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.you-badge').exists()).toBe(true);
      expect(wrapper.find('.you-badge').text()).toBe('(You)');
    });

    it('displays member count', async () => {
      mockOrgsStore.members = mockMembers;
      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.member-count').text()).toBe('3');
    });

    it('shows empty state when there are no members', async () => {
      mockOrgsStore.members = [];
      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.empty-state').exists()).toBe(true);
      expect(wrapper.text()).toContain('No members found');
    });
  });

  // ---- Member Actions ----

  describe('member actions', () => {
    const mockMembers = [
      {
        id: 'member-1',
        userId: 'user-1',
        role: 'OWNER' as const,
        user: { name: 'Test User', email: 'test@example.com' },
      },
      {
        id: 'member-2',
        userId: 'user-2',
        role: 'MEMBER' as const,
        user: { name: 'Other User', email: 'other@example.com' },
      },
    ];

    it('shows action buttons for modifiable members when user is admin', async () => {
      mockOrgsStore.members = mockMembers;
      mockOrgsStore.isOwner = true;
      const wrapper = mountPage();
      await flushPromises();

      // Owner (self) should not have action buttons
      const memberCards = wrapper.findAll('.member-card');
      expect(memberCards[0].find('.member-actions').exists()).toBe(false);
      // Other member should have action buttons
      expect(memberCards[1].find('.member-actions').exists()).toBe(true);
    });

    it('does not show action buttons when user is a regular member', async () => {
      mockOrgsStore.members = mockMembers;
      mockOrgsStore.isOwner = false;
      mockOrgsStore.isAdmin = false;
      const wrapper = mountPage();
      await flushPromises();

      const actionButtons = wrapper.findAll('.member-actions');
      expect(actionButtons).toHaveLength(0);
    });

    it('opens role change modal when change role button is clicked', async () => {
      mockOrgsStore.members = mockMembers;
      mockOrgsStore.isOwner = true;
      const wrapper = mountPage();
      await flushPromises();

      // Click "Change role" button on second member
      const memberCards = wrapper.findAll('.member-card');
      const changeRoleBtn = memberCards[1].findAll('.action-btn')[0];
      await changeRoleBtn.trigger('click');

      expect(wrapper.find('.modal-overlay').exists()).toBe(true);
      expect(wrapper.text()).toContain('Change Role');
    });

    it('opens remove confirmation modal when remove button is clicked', async () => {
      mockOrgsStore.members = mockMembers;
      mockOrgsStore.isOwner = true;
      const wrapper = mountPage();
      await flushPromises();

      // Click "Remove member" button on second member
      const memberCards = wrapper.findAll('.member-card');
      const removeBtn = memberCards[1].findAll('.action-btn')[1];
      await removeBtn.trigger('click');

      expect(wrapper.find('.modal-overlay').exists()).toBe(true);
      expect(wrapper.text()).toContain('Remove Member');
    });
  });

  // ---- Pending Invites Section ----

  describe('pending invites section', () => {
    const mockInvites = [
      {
        id: 'inv-1',
        email: 'newinvite@example.com',
        role: 'MEMBER' as const,
        status: 'PENDING' as const,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86400000 * 7).toISOString(), // 7 days from now
      },
    ];

    it('shows pending invites section when user can manage invites and there are pending invites', async () => {
      mockOrgsStore.canManageInvites = true;
      mockOrgsStore.invites = mockInvites;
      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.invites-section').exists()).toBe(true);
      expect(wrapper.text()).toContain('Pending Invitations');
      expect(wrapper.text()).toContain('newinvite@example.com');
    });

    it('hides pending invites section when user cannot manage invites', async () => {
      mockOrgsStore.canManageInvites = false;
      mockOrgsStore.invites = mockInvites;
      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.invites-section').exists()).toBe(false);
    });

    it('displays invite count badge', async () => {
      mockOrgsStore.canManageInvites = true;
      mockOrgsStore.invites = mockInvites;
      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.invite-count').text()).toBe('1');
    });
  });

  // ---- Error Handling ----

  describe('error handling', () => {
    it('fetches organisation, members, and invites on mount', async () => {
      mockOrgsStore.canManageInvites = true;
      mountPage();
      await flushPromises();

      expect(mockOrgsStore.fetchOrganization).toHaveBeenCalled();
      expect(mockOrgsStore.fetchMembers).toHaveBeenCalled();
      expect(mockOrgsStore.fetchInvites).toHaveBeenCalled();
    });

    it('shows error message when data loading fails', async () => {
      mockOrgsStore.fetchOrganization.mockRejectedValue(new Error('Network error'));
      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.alert-error').exists()).toBe(true);
      expect(wrapper.text()).toContain('Failed to load members');
    });
  });

  // ---- Encryption Pending Members ----

  describe('encryption pending members', () => {
    const pendingMembers = [
      {
        userId: 'user-2',
        email: 'bob@test.com',
        name: 'Bob',
        publicKey: 'pk-2',
        hasEncryptionSetup: true,
      },
      {
        userId: 'user-3',
        email: 'carol@test.com',
        name: 'Carol',
        publicKey: null,
        hasEncryptionSetup: false,
      },
    ];

    it('shows pending members banner when workspace is encrypted and members lack key shares', async () => {
      mockAuthStore.currentOrganization = { id: 'org-1', name: 'Test Org', isEncrypted: true };
      mockOrgsStore.canManageMembers = true;
      mockEncryptionService.getPendingMembers.mockResolvedValue(pendingMembers);

      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.encryption-pending-banner').exists()).toBe(true);
      expect(wrapper.text()).toContain('2 members');
    });

    it('does not show pending members banner when workspace is not encrypted', async () => {
      mockAuthStore.currentOrganization = { id: 'org-1', name: 'Test Org', isEncrypted: false };

      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.encryption-pending-banner').exists()).toBe(false);
      expect(mockEncryptionService.getPendingMembers).not.toHaveBeenCalled();
    });

    it('does not show pending members banner when user cannot manage members', async () => {
      mockAuthStore.currentOrganization = { id: 'org-1', name: 'Test Org', isEncrypted: true };
      mockOrgsStore.canManageMembers = false;
      mockEncryptionService.getPendingMembers.mockResolvedValue(pendingMembers);

      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.encryption-pending-banner').exists()).toBe(false);
    });

    it('hides banner when there are no pending members', async () => {
      mockAuthStore.currentOrganization = { id: 'org-1', name: 'Test Org', isEncrypted: true };
      mockOrgsStore.canManageMembers = true;
      mockEncryptionService.getPendingMembers.mockResolvedValue([]);

      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('.encryption-pending-banner').exists()).toBe(false);
    });

    it('shows "Grant Access" button for pending members who have encryption set up', async () => {
      mockAuthStore.currentOrganization = { id: 'org-1', name: 'Test Org', isEncrypted: true };
      mockOrgsStore.canManageMembers = true;
      mockUseEncryption.isUnlocked = { value: true };
      mockEncryptionService.getPendingMembers.mockResolvedValue(pendingMembers);

      const wrapper = mountPage();
      await flushPromises();

      const grantButtons = wrapper.findAll('[data-testid="grant-access-btn"]');
      // Only Bob has hasEncryptionSetup: true
      expect(grantButtons).toHaveLength(1);
    });

    it('shows "Setup Required" label for pending members without encryption setup', async () => {
      mockAuthStore.currentOrganization = { id: 'org-1', name: 'Test Org', isEncrypted: true };
      mockOrgsStore.canManageMembers = true;
      mockUseEncryption.isUnlocked = { value: true };
      mockEncryptionService.getPendingMembers.mockResolvedValue(pendingMembers);

      const wrapper = mountPage();
      await flushPromises();

      expect(wrapper.text()).toContain('Setup required');
    });

    it('grants access in the dialog, then reads the lists again', async () => {
      mockAuthStore.currentOrganization = { id: 'org-1', name: 'Test Org', isEncrypted: true };
      mockOrgsStore.canManageMembers = true;
      mockUseEncryption.isUnlocked = { value: true };
      mockEncryptionService.getPendingMembers.mockResolvedValueOnce(pendingMembers);

      const wrapper = mountPage();
      await flushPromises();
      const dialog = wrapper.getComponent({ name: 'GrantAccessDialog' });
      expect(dialog.props('member')).toBeNull();

      await wrapper.find('[data-testid="grant-access-btn"]').trigger('click');
      expect(dialog.props()).toMatchObject({ member: pendingMembers[0], organizationId: 'org-1' });

      dialog.vm.$emit('granted');
      await flushPromises();
      expect(dialog.props('member')).toBeNull();
      expect(wrapper.find('.encryption-pending-banner').exists()).toBe(false);
      expect(mockEncryptionService.listWorkspaceKeyShares).toHaveBeenCalledTimes(2);
    });
  });

  describe('key share of each member', () => {
    const labels = (wrapper: ReturnType<typeof mountPage>) =>
      wrapper
        .findAll('.member-card')
        .map((card) => card.find('[data-testid="member-key-share"]'))
        .map((label) => (label.exists() ? label.text() : null));

    beforeEach(() => {
      mockOrgsStore.members = ['user-1', 'user-2', 'user-3'].map((userId) => ({
        id: `member-${userId}`,
        userId,
        role: 'MEMBER',
        user: { name: userId, email: `${userId}@example.com` },
      }));
      mockOrgsStore.canManageMembers = true;
      mockEncryptionService.listWorkspaceKeyShares.mockResolvedValue([
        { userId: 'user-1', version: 2 },
        { userId: 'user-2', version: 1 },
      ]);
    });

    it.each([
      ['an encrypted workspace', { isEncrypted: true }],
      ['a workspace that keeps keys for its files', { isEncrypted: false, hasFileKeys: true }],
    ])('names the kind in %s', async (_name, state) => {
      mockAuthStore.currentOrganization = { id: 'org-1', name: 'Test Org', ...state };
      const wrapper = mountPage();
      await flushPromises();
      expect(labels(wrapper)).toEqual([
        'Post-quantum key share',
        'Classical key share (waiting for the member to unlock)',
        null,
      ]);
    });

    it('asks for nothing as a member who cannot manage members', async () => {
      mockAuthStore.currentOrganization = { id: 'org-1', name: 'Test Org', isEncrypted: true };
      mockOrgsStore.canManageMembers = false;
      const wrapper = mountPage();
      await flushPromises();
      expect(mockEncryptionService.listWorkspaceKeyShares).not.toHaveBeenCalled();
      expect(labels(wrapper)).toEqual([null, null, null]);
    });

    it('still shows the members when the key shares cannot be read', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      mockAuthStore.currentOrganization = { id: 'org-1', name: 'Test Org', isEncrypted: true };
      mockEncryptionService.listWorkspaceKeyShares.mockRejectedValue(new Error('offline'));
      const wrapper = mountPage();
      await flushPromises();
      expect(labels(wrapper)).toEqual([null, null, null]);
      expect(wrapper.find('.alert-error').exists()).toBe(false);
    });
  });
});
