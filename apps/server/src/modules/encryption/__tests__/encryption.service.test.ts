import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock setup using vi.hoisted for proper hoisting
const { mockPrisma, resetMocks } = vi.hoisted(() => {
  const mockUserEncryption = {
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
  };

  const mockWorkspaceKeyShare = {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    count: vi.fn(async () => 0),
    delete: vi.fn(),
    deleteMany: vi.fn(),
  };

  const mockOrganization = {
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    updateManyAndReturn: vi.fn(),
  };

  const mockOrganizationMember = {
    findUnique: vi.fn(),
    findMany: vi.fn(),
  };

  const mockPage = {
    count: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  };

  const mockDatabase = {
    findMany: vi.fn(),
  };

  const mockDatabaseRow = {
    count: vi.fn(),
  };

  const mockEncryptionChangeRequest = {
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  };

  const mockTemplate = {
    findMany: vi.fn(),
    updateMany: vi.fn(),
  };

  const mockPageVersion = { findMany: vi.fn(async () => []), updateMany: vi.fn() };
  const mockFile = { count: vi.fn(async () => 0) };
  const mockPageContentBackup = { deleteMany: vi.fn() };

  const mockPrisma = {
    file: mockFile,
    pageVersion: mockPageVersion,
    pageContentBackup: mockPageContentBackup,
    template: mockTemplate,
    userEncryption: mockUserEncryption,
    workspaceKeyShare: mockWorkspaceKeyShare,
    organization: mockOrganization,
    organizationMember: mockOrganizationMember,
    page: mockPage,
    database: mockDatabase,
    databaseRow: mockDatabaseRow,
    encryptionChangeRequest: mockEncryptionChangeRequest,
    $queryRaw: vi.fn(async () => [{ keyEpoch: 1 }]),
    $transaction: vi.fn((callback: (tx: typeof mockPrisma) => Promise<unknown>) =>
      callback(mockPrisma)
    ),
  };

  function resetMocks() {
    Object.values(mockUserEncryption).forEach((mock) => mock.mockReset());
    Object.values(mockWorkspaceKeyShare).forEach((mock) => mock.mockReset());
    Object.values(mockOrganization).forEach((mock) => mock.mockReset());
    Object.values(mockOrganizationMember).forEach((mock) => mock.mockReset());
    Object.values(mockPage).forEach((mock) => mock.mockReset());
    Object.values(mockDatabase).forEach((mock) => mock.mockReset());
    Object.values(mockDatabaseRow).forEach((mock) => mock.mockReset());
    Object.values(mockEncryptionChangeRequest).forEach((mock) => mock.mockReset());
    mockPrisma.$transaction.mockReset();
    mockPrisma.$transaction.mockImplementation(
      (callback: (tx: typeof mockPrisma) => Promise<unknown>) => callback(mockPrisma)
    );
  }

  return { mockPrisma, resetMocks };
});

// Mock prisma module BEFORE importing service
vi.mock('../../../lib/prisma.js', () => ({
  prisma: mockPrisma,
}));

// Import service AFTER mocking
import * as encryptionService from '../encryption.service.js';

describe('Encryption Service', () => {
  beforeEach(() => {
    resetMocks();
  });

  // =============================================
  // setupEncryption
  // =============================================
  describe('setupEncryption', () => {
    const validSetupData = {
      userId: 'user-123',
      publicKey: 'base64-public-key',
      encryptedPrivateKey: 'base64-encrypted-private-key',
      keySalt: 'base64-salt',
      keyParams: { memoryLimit: 65536, opsLimit: 3 },
      recoveryEncryptedMasterKey: { version: 1, iv: 'abc', ciphertext: 'def' },
      recoverySalt: 'base64-recovery-salt',
      recoveryKeyHash: 'base64-hash',
    };

    it('should create encryption record for a user', async () => {
      mockPrisma.userEncryption.findUnique.mockResolvedValue(null);
      mockPrisma.userEncryption.create.mockResolvedValue({
        id: 'enc-123',
        ...validSetupData,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const result = await encryptionService.setupEncryption(validSetupData);

      expect(mockPrisma.userEncryption.create).toHaveBeenCalledWith({
        data: {
          userId: validSetupData.userId,
          publicKey: validSetupData.publicKey,
          encryptedPrivateKey: validSetupData.encryptedPrivateKey,
          keySalt: validSetupData.keySalt,
          keyParams: validSetupData.keyParams,
          recoveryEncryptedMasterKey: validSetupData.recoveryEncryptedMasterKey,
          recoverySalt: validSetupData.recoverySalt,
          recoveryKeyHash: validSetupData.recoveryKeyHash,
        },
      });
      expect(result.id).toBe('enc-123');
    });

    it('should throw if encryption is already set up', async () => {
      mockPrisma.userEncryption.findUnique.mockResolvedValue({
        id: 'enc-existing',
        userId: 'user-123',
      });

      await expect(encryptionService.setupEncryption(validSetupData)).rejects.toThrow(
        'Encryption is already set up for this user'
      );
    });
  });

  // =============================================
  // getEncryptionStatus
  // =============================================
  describe('getEncryptionStatus', () => {
    it('should return not set up when no record exists', async () => {
      mockPrisma.userEncryption.findUnique.mockResolvedValue(null);

      const result = await encryptionService.getEncryptionStatus('user-123');

      expect(result).toEqual({
        isSetUp: false,
        minClientVersion: 2,
      });
    });

    it('should return set up with public key when record exists', async () => {
      mockPrisma.userEncryption.findUnique.mockResolvedValue({
        id: 'enc-123',
        userId: 'user-123',
        publicKey: 'base64-public-key',
        pqPublicKey: null,
        keySalt: 'base64-salt',
        keyParams: { memoryLimit: 65536, opsLimit: 3 },
        recoveryKeyHash: 'base64-hash',
        createdAt: new Date('2024-01-01'),
      });

      const result = await encryptionService.getEncryptionStatus('user-123');

      expect(result).toEqual({
        isSetUp: true,
        minClientVersion: 2,
        keyVersion: 1,
        publicKey: 'base64-public-key',
        pqPublicKey: null,
        keySalt: 'base64-salt',
        keyParams: { memoryLimit: 65536, opsLimit: 3 },
        hasRecoveryKey: true,
        createdAt: new Date('2024-01-01'),
      });
    });

    it('should indicate no recovery key when recoveryKeyHash is null', async () => {
      mockPrisma.userEncryption.findUnique.mockResolvedValue({
        id: 'enc-123',
        userId: 'user-123',
        publicKey: 'base64-public-key',
        keySalt: 'base64-salt',
        keyParams: { memoryLimit: 65536, opsLimit: 3 },
        recoveryKeyHash: null,
        createdAt: new Date('2024-01-01'),
      });

      const result = await encryptionService.getEncryptionStatus('user-123');

      expect(result.hasRecoveryKey).toBe(false);
    });
  });

  // =============================================
  // getEncryptionData
  // =============================================
  describe('getEncryptionData', () => {
    it('should return full encryption data for key derivation', async () => {
      const mockData = {
        id: 'enc-123',
        userId: 'user-123',
        publicKey: 'base64-public-key',
        encryptedPrivateKey: 'base64-encrypted-private-key',
        keySalt: 'base64-salt',
        keyParams: { memoryLimit: 65536, opsLimit: 3 },
        recoveryEncryptedMasterKey: { version: 1, iv: 'abc', ciphertext: 'def' },
        recoverySalt: 'base64-recovery-salt',
        recoveryKeyHash: 'base64-hash',
      };
      mockPrisma.userEncryption.findUnique.mockResolvedValue(mockData);

      const result = await encryptionService.getEncryptionData('user-123', 2);

      expect(result).toEqual({ ...mockData, keyVersion: 1 });
    });

    it('should return null when no encryption record exists', async () => {
      mockPrisma.userEncryption.findUnique.mockResolvedValue(null);

      const result = await encryptionService.getEncryptionData('user-123', 2);

      expect(result).toBeNull();
    });
  });

  // =============================================
  // updateRecoveryKey
  // =============================================
  describe('recoverKeys', () => {
    const input = {
      currentRecoveryKeyHash: 'old-hash',
      encryptedPrivateKey: 'rewrapped-pk',
      keySalt: 'new-salt',
      keyParams: { memoryLimit: 65536, opsLimit: 3 },
      recoveryEncryptedMasterKey: { version: 1, iv: 'iv', ciphertext: 'ct' },
      recoverySalt: 'new-recovery-salt',
      recoveryKeyHash: 'new-hash',
    };

    it('replaces the wrapped key and recovery data but never the public key', async () => {
      mockPrisma.userEncryption.findUnique.mockResolvedValue({
        userId: 'user-123',
        recoveryKeyHash: 'old-hash',
      });
      mockPrisma.userEncryption.updateMany.mockResolvedValue({ count: 1 });

      await encryptionService.recoverKeys('user-123', input);

      const call = mockPrisma.userEncryption.updateMany.mock.calls[0][0];
      // Matching on the old hash makes a second, racing recovery fail
      expect(call.where).toEqual({ userId: 'user-123', recoveryKeyHash: 'old-hash' });
      expect(call.data).toEqual({
        encryptedPrivateKey: 'rewrapped-pk',
        keySalt: 'new-salt',
        keyParams: { memoryLimit: 65536, opsLimit: 3 },
        recoveryEncryptedMasterKey: { version: 1, iv: 'iv', ciphertext: 'ct' },
        recoverySalt: 'new-recovery-salt',
        recoveryKeyHash: 'new-hash',
      });
      expect(call.data).not.toHaveProperty('publicKey');
    });

    it('refuses a recovery key that does not match the stored hash', async () => {
      mockPrisma.userEncryption.findUnique.mockResolvedValue({
        userId: 'user-123',
        recoveryKeyHash: 'other-hash',
      });

      await expect(encryptionService.recoverKeys('user-123', input)).rejects.toThrow(
        'Recovery key does not match'
      );
      expect(mockPrisma.userEncryption.updateMany).not.toHaveBeenCalled();
    });

    it('refuses when the user has no recovery key', async () => {
      mockPrisma.userEncryption.findUnique.mockResolvedValue({
        userId: 'user-123',
        recoveryKeyHash: null,
      });

      await expect(encryptionService.recoverKeys('user-123', input)).rejects.toThrow(
        'Recovery key does not match'
      );
    });

    it('refuses when encryption is not set up', async () => {
      mockPrisma.userEncryption.findUnique.mockResolvedValue(null);

      await expect(encryptionService.recoverKeys('user-123', input)).rejects.toThrow(
        'Encryption is not set up for this user'
      );
    });

    it('refuses when the recovery key changed between the check and the write', async () => {
      mockPrisma.userEncryption.findUnique.mockResolvedValue({
        userId: 'user-123',
        recoveryKeyHash: 'old-hash',
      });
      mockPrisma.userEncryption.updateMany.mockResolvedValue({ count: 0 });

      await expect(encryptionService.recoverKeys('user-123', input)).rejects.toThrow(
        'Recovery key does not match'
      );
    });
  });

  describe('updateRecoveryKey', () => {
    it('should update recovery key data', async () => {
      mockPrisma.userEncryption.findUnique.mockResolvedValue({
        id: 'enc-123',
        userId: 'user-123',
      });
      mockPrisma.userEncryption.update.mockResolvedValue({
        id: 'enc-123',
        recoveryEncryptedMasterKey: { version: 1, iv: 'new-iv', ciphertext: 'new-ct' },
        recoverySalt: 'new-salt',
        recoveryKeyHash: 'new-hash',
      });

      const result = await encryptionService.updateRecoveryKey('user-123', {
        recoveryEncryptedMasterKey: { version: 1, iv: 'new-iv', ciphertext: 'new-ct' },
        recoverySalt: 'new-salt',
        recoveryKeyHash: 'new-hash',
      });

      expect(mockPrisma.userEncryption.update).toHaveBeenCalledWith({
        where: { userId: 'user-123' },
        data: {
          recoveryEncryptedMasterKey: { version: 1, iv: 'new-iv', ciphertext: 'new-ct' },
          recoverySalt: 'new-salt',
          recoveryKeyHash: 'new-hash',
        },
      });
      expect(result.recoveryKeyHash).toBe('new-hash');
    });

    it('should throw if encryption is not set up', async () => {
      mockPrisma.userEncryption.findUnique.mockResolvedValue(null);

      await expect(
        encryptionService.updateRecoveryKey('user-123', {
          recoveryEncryptedMasterKey: {},
          recoverySalt: 'salt',
          recoveryKeyHash: 'hash',
        })
      ).rejects.toThrow('Encryption is not set up for this user');
    });
  });

  // =============================================
  // enableWorkspaceEncryption
  // =============================================
  describe('enableWorkspaceEncryption', () => {
    it('should enable encryption on an organisation and store key share', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: false,
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        id: 'member-123',
        role: 'OWNER',
      });
      const enabled = { id: 'org-123', isEncrypted: true, encryptionDisabledAt: null };
      mockPrisma.organization.updateManyAndReturn.mockResolvedValue([enabled]);
      mockPrisma.organization.update.mockResolvedValue(enabled);
      mockPrisma.page.count.mockResolvedValue(0);
      mockPrisma.database.findMany.mockResolvedValue([]);

      const result = await encryptionService.enableWorkspaceEncryption({
        organizationId: 'org-123',
        userId: 'user-123',
        encryptedKey: 'base64-encrypted-workspace-key',
        nonce: 'base64-nonce',
        sharedByPublicKey: 'base64-public-key',
      });

      expect(mockPrisma.organization.updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: 'org-123', isEncrypted: false },
        data: { isEncrypted: true, hasFileKeys: true },
      });
      expect(mockPrisma.workspaceKeyShare.create).toHaveBeenCalled();
      expect(result.isEncrypted).toBe(true);
    });

    it('should throw if organisation not found', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue(null);

      await expect(
        encryptionService.enableWorkspaceEncryption({
          organizationId: 'org-missing',
          userId: 'user-123',
          encryptedKey: 'key',
          nonce: 'nonce',
          sharedByPublicKey: 'pk',
        })
      ).rejects.toThrow('Organisation not found');
    });

    it('should throw if user is not an owner or admin', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: false,
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        id: 'member-123',
        role: 'MEMBER',
      });

      await expect(
        encryptionService.enableWorkspaceEncryption({
          organizationId: 'org-123',
          userId: 'user-123',
          encryptedKey: 'key',
          nonce: 'nonce',
          sharedByPublicKey: 'pk',
        })
      ).rejects.toThrow('Only owners and admins can enable encryption');
    });

    it('should throw if workspace is already encrypted', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: true,
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        id: 'member-123',
        role: 'OWNER',
      });

      await expect(
        encryptionService.enableWorkspaceEncryption({
          organizationId: 'org-123',
          userId: 'user-123',
          encryptedKey: 'key',
          nonce: 'nonce',
          sharedByPublicKey: 'pk',
        })
      ).rejects.toThrow('Workspace is already encrypted');
    });
  });

  // =============================================
  // shareWorkspaceKey
  // =============================================
  describe('shareWorkspaceKey', () => {
    it('should create a key share for a collaborator', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: true,
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        id: 'member-123',
        role: 'MEMBER',
      });
      mockPrisma.userEncryption.findUnique.mockResolvedValue({ publicKey: 'base64-sharer-pk' });
      mockPrisma.workspaceKeyShare.create.mockResolvedValue({
        id: 'share-456',
        organizationId: 'org-123',
        userId: 'collab-456',
        encryptedKey: 'base64-key-for-collab',
        nonce: 'base64-nonce',
        sharedByPublicKey: 'base64-sharer-pk',
      });

      const result = await encryptionService.shareWorkspaceKey({
        organizationId: 'org-123',
        userId: 'user-123',
        targetUserId: 'collab-456',
        encryptedKey: 'base64-key-for-collab',
        nonce: 'base64-nonce',
        sharedByPublicKey: 'base64-sharer-pk',
      });

      expect(mockPrisma.workspaceKeyShare.create).toHaveBeenCalledWith({
        data: {
          organizationId: 'org-123',
          userId: 'collab-456',
          keyEpoch: 1,
          version: 1,
          encryptedKey: 'base64-key-for-collab',
          nonce: 'base64-nonce',
          sharedByPublicKey: 'base64-sharer-pk',
          kemCiphertext: null,
          previousEncryptedKey: null,
          previousNonce: null,
          previousSharedByPublicKey: null,
        },
        omit: expect.any(Object),
      });
      expect(result.id).toBe('share-456');
    });

    it('should throw if workspace is not encrypted', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: false,
      });

      await expect(
        encryptionService.shareWorkspaceKey({
          organizationId: 'org-123',
          userId: 'user-123',
          targetUserId: 'collab-456',
          encryptedKey: 'key',
          nonce: 'nonce',
          sharedByPublicKey: 'pk',
        })
      ).rejects.toThrow('Workspace is not encrypted');
    });

    it('should throw if target user is not a member', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: true,
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue(null);

      await expect(
        encryptionService.shareWorkspaceKey({
          organizationId: 'org-123',
          userId: 'user-123',
          targetUserId: 'non-member',
          encryptedKey: 'key',
          nonce: 'nonce',
          sharedByPublicKey: 'pk',
        })
      ).rejects.toThrow('Target user is not a member of this organisation');
    });

    it('should rethrow a create failure that is not a duplicate', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({ id: 'org-123', isEncrypted: true });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({ role: 'MEMBER' });
      mockPrisma.userEncryption.findUnique.mockResolvedValue({ publicKey: 'pk' });
      mockPrisma.workspaceKeyShare.create.mockRejectedValue(new Error('Connection lost'));

      await expect(
        encryptionService.shareWorkspaceKey({
          organizationId: 'org-123',
          userId: 'user-123',
          targetUserId: 'collab-456',
          encryptedKey: 'key',
          nonce: 'nonce',
          sharedByPublicKey: 'pk',
        })
      ).rejects.toThrow('Connection lost');
    });
  });

  // =============================================
  // getWorkspaceKeyShare
  // =============================================
  describe('getWorkspaceKeyShare', () => {
    it('should return key share for a user', async () => {
      const mockShare = {
        id: 'share-123',
        organizationId: 'org-123',
        userId: 'user-123',
        encryptedKey: 'base64-key',
        nonce: 'base64-nonce',
        sharedByPublicKey: 'base64-pk',
      };
      mockPrisma.workspaceKeyShare.findUnique.mockResolvedValue(mockShare);

      const result = await encryptionService.getWorkspaceKeyShare('org-123', 'user-123');

      expect(result).toEqual({ ...mockShare, previousShare: null });
      expect(mockPrisma.workspaceKeyShare.findUnique).toHaveBeenCalledWith({
        where: {
          organizationId_userId: {
            organizationId: 'org-123',
            userId: 'user-123',
          },
        },
      });
    });

    it('should return null when no key share exists', async () => {
      mockPrisma.workspaceKeyShare.findUnique.mockResolvedValue(null);

      const result = await encryptionService.getWorkspaceKeyShare('org-123', 'user-123');

      expect(result).toBeNull();
    });
  });

  // =============================================
  // listWorkspaceKeyShares
  // =============================================
  describe('listWorkspaceKeyShares', () => {
    it('should return all key shares for a workspace', async () => {
      const mockShares = [
        { id: 'share-1', userId: 'user-1', encryptedKey: 'key1' },
        { id: 'share-2', userId: 'user-2', encryptedKey: 'key2' },
      ];
      mockPrisma.workspaceKeyShare.findMany.mockResolvedValue(mockShares);

      const result = await encryptionService.listWorkspaceKeyShares('org-123');

      expect(result).toEqual(mockShares);
      expect(mockPrisma.workspaceKeyShare.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-123',
          user: { memberships: { some: { organizationId: 'org-123' } } },
        },
        omit: expect.any(Object),
      });
    });
  });

  // =============================================
  // hasWorkspaceData
  // =============================================
  describe('hasWorkspaceData', () => {
    it('should return true when pages with content exist', async () => {
      mockPrisma.page.count.mockResolvedValue(3);

      const result = await encryptionService.hasWorkspaceData('org-123');

      expect(result).toBe(true);
      expect(mockPrisma.page.count).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-123',
          OR: [{ htmlContent: { not: null } }, { yjsState: { not: null } }],
        },
      });
    });

    it('should return true when databases with rows exist', async () => {
      mockPrisma.page.count.mockResolvedValue(0);
      mockPrisma.database.findMany.mockResolvedValue([{ id: 'db-1' }]);
      mockPrisma.databaseRow.count.mockResolvedValue(5);

      const result = await encryptionService.hasWorkspaceData('org-123');

      expect(result).toBe(true);
    });

    it('should return false when no pages with content and no database rows', async () => {
      mockPrisma.page.count.mockResolvedValue(0);
      mockPrisma.database.findMany.mockResolvedValue([]);

      const result = await encryptionService.hasWorkspaceData('org-123');

      expect(result).toBe(false);
    });
  });

  // =============================================
  // createEncryptionChangeRequest
  // =============================================
  describe('createEncryptionChangeRequest', () => {
    it('should create a pending verification request and cancel existing ones', async () => {
      mockPrisma.encryptionChangeRequest.updateMany.mockResolvedValue({ count: 0 });
      mockPrisma.encryptionChangeRequest.create.mockResolvedValue({
        id: 'req-123',
        organizationId: 'org-123',
        requestedById: 'user-123',
        type: 'ENABLE',
        status: 'PENDING_VERIFICATION',
        verificationCodeHash: 'hashed-code',
        verificationExpiresAt: new Date('2026-03-11T10:10:00Z'),
      });

      const result = await encryptionService.createEncryptionChangeRequest({
        organizationId: 'org-123',
        requestedById: 'user-123',
        type: 'ENABLE',
        verificationCodeHash: 'hashed-code',
        verificationExpiresAt: new Date('2026-03-11T10:10:00Z'),
      });

      expect(result.id).toBe('req-123');
      expect(result.type).toBe('ENABLE');
      expect(result.status).toBe('PENDING_VERIFICATION');
      // Should cancel any existing pending requests for same org+type
      expect(mockPrisma.encryptionChangeRequest.updateMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-123',
          type: 'ENABLE',
          status: { in: ['PENDING_VERIFICATION', 'VERIFIED'] },
        },
        data: { status: 'CANCELLED' },
      });
    });
  });

  // =============================================
  // verifyEncryptionChangeRequest
  // =============================================
  describe('verifyEncryptionChangeRequest', () => {
    it('should verify a pending request with valid code', async () => {
      const futureDate = new Date(Date.now() + 60_000);
      mockPrisma.encryptionChangeRequest.findFirst.mockResolvedValue({
        id: 'req-123',
        organizationId: 'org-123',
        type: 'ENABLE',
        status: 'PENDING_VERIFICATION',
        verificationCodeHash: 'expected-hash',
        verificationExpiresAt: futureDate,
      });
      mockPrisma.encryptionChangeRequest.update.mockResolvedValue({
        id: 'req-123',
        status: 'VERIFIED',
      });

      const result = await encryptionService.verifyEncryptionChangeRequest({
        organizationId: 'org-123',
        type: 'ENABLE',
        codeHash: 'expected-hash',
      });

      expect(result.status).toBe('VERIFIED');
      expect(mockPrisma.encryptionChangeRequest.update).toHaveBeenCalledWith({
        where: { id: 'req-123' },
        data: { status: 'VERIFIED' },
      });
    });

    it('should throw if no pending request found', async () => {
      mockPrisma.encryptionChangeRequest.findFirst.mockResolvedValue(null);

      await expect(
        encryptionService.verifyEncryptionChangeRequest({
          organizationId: 'org-123',
          type: 'ENABLE',
          codeHash: 'some-hash',
        })
      ).rejects.toThrow('No pending verification request found');
    });

    it('should throw if verification code is expired', async () => {
      const pastDate = new Date(Date.now() - 60_000);
      mockPrisma.encryptionChangeRequest.findFirst.mockResolvedValue({
        id: 'req-123',
        organizationId: 'org-123',
        type: 'ENABLE',
        status: 'PENDING_VERIFICATION',
        verificationCodeHash: 'expected-hash',
        verificationExpiresAt: pastDate,
      });

      await expect(
        encryptionService.verifyEncryptionChangeRequest({
          organizationId: 'org-123',
          type: 'ENABLE',
          codeHash: 'expected-hash',
        })
      ).rejects.toThrow('Verification code has expired');
    });

    it('should throw if verification code does not match', async () => {
      const futureDate = new Date(Date.now() + 60_000);
      mockPrisma.encryptionChangeRequest.findFirst.mockResolvedValue({
        id: 'req-123',
        organizationId: 'org-123',
        type: 'ENABLE',
        status: 'PENDING_VERIFICATION',
        verificationCodeHash: 'expected-hash',
        verificationExpiresAt: futureDate,
      });

      await expect(
        encryptionService.verifyEncryptionChangeRequest({
          organizationId: 'org-123',
          type: 'ENABLE',
          codeHash: 'wrong-hash',
        })
      ).rejects.toThrow('Invalid verification code');
    });
  });

  // =============================================
  // disableWorkspaceEncryption
  // =============================================
  describe('disableWorkspaceEncryption', () => {
    it('should disable encryption and set grace period', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: true,
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        id: 'member-123',
        role: 'OWNER',
      });
      mockPrisma.encryptionChangeRequest.findFirst.mockResolvedValue({
        id: 'req-123',
        type: 'DISABLE',
        status: 'VERIFIED',
      });
      mockPrisma.organization.update.mockResolvedValue({
        id: 'org-123',
        isEncrypted: false,
        encryptionDisabledAt: new Date(),
      });
      mockPrisma.encryptionChangeRequest.update.mockResolvedValue({
        id: 'req-123',
        status: 'COMPLETED',
      });

      const result = await encryptionService.disableWorkspaceEncryption({
        organizationId: 'org-123',
        userId: 'user-123',
      });

      expect(result.isEncrypted).toBe(false);
      expect(mockPrisma.organization.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'org-123' },
          data: expect.objectContaining({
            isEncrypted: false,
          }),
        })
      );
    });

    it('should throw if workspace is not encrypted', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: false,
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        id: 'member-123',
        role: 'OWNER',
      });

      await expect(
        encryptionService.disableWorkspaceEncryption({
          organizationId: 'org-123',
          userId: 'user-123',
        })
      ).rejects.toThrow('Workspace is not encrypted');
    });

    it('should throw if user is not an owner or admin', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: true,
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        id: 'member-123',
        role: 'MEMBER',
      });

      await expect(
        encryptionService.disableWorkspaceEncryption({
          organizationId: 'org-123',
          userId: 'user-123',
        })
      ).rejects.toThrow('Only owners and admins can disable encryption');
    });

    it('should throw if no verified disable request exists', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: true,
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        id: 'member-123',
        role: 'OWNER',
      });
      mockPrisma.encryptionChangeRequest.findFirst.mockResolvedValue(null);

      await expect(
        encryptionService.disableWorkspaceEncryption({
          organizationId: 'org-123',
          userId: 'user-123',
        })
      ).rejects.toThrow('Verified disable request required');
    });
  });

  // =============================================
  // cancelDisableEncryption
  // =============================================
  describe('cancelDisableEncryption', () => {
    it('should re-enable encryption and clear grace period', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: false,
        encryptionDisabledAt: new Date(),
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        id: 'member-123',
        role: 'OWNER',
      });
      mockPrisma.organization.updateManyAndReturn.mockResolvedValue([
        { id: 'org-123', isEncrypted: true, encryptionDisabledAt: null },
      ]);

      const result = await encryptionService.cancelDisableEncryption({
        organizationId: 'org-123',
        userId: 'user-123',
      });

      expect(result.isEncrypted).toBe(true);
      expect(mockPrisma.organization.updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: 'org-123', isEncrypted: false, encryptionDisabledAt: { not: null } },
        data: {
          isEncrypted: true,
          encryptionDisabledAt: null,
        },
      });
    });

    it('should not report success when a purge ended the grace period meanwhile', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: false,
        encryptionDisabledAt: new Date(),
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        id: 'member-123',
        role: 'OWNER',
      });
      mockPrisma.organization.updateManyAndReturn.mockResolvedValue([]);

      await expect(
        encryptionService.cancelDisableEncryption({
          organizationId: 'org-123',
          userId: 'user-123',
        })
      ).rejects.toThrow('Workspace is not in encryption grace period');
      expect(mockPrisma.organization.update).not.toHaveBeenCalled();
    });

    it('should throw if workspace is not in grace period', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: false,
        encryptionDisabledAt: null,
      });
      mockPrisma.organizationMember.findUnique.mockResolvedValue({
        id: 'member-123',
        role: 'OWNER',
      });

      await expect(
        encryptionService.cancelDisableEncryption({
          organizationId: 'org-123',
          userId: 'user-123',
        })
      ).rejects.toThrow('Workspace is not in encryption grace period');
    });
  });

  // =============================================
  // purgeEncryptedData
  // =============================================
  describe('purgeEncryptedData', () => {
    beforeEach(() => {
      mockPrisma.template.findMany.mockResolvedValue([]);
      mockPrisma.page.findMany.mockResolvedValue([]);
      mockPrisma.organization.updateMany.mockResolvedValue({ count: 1 });
    });

    // The reset of the sync state is a write too: these tests look at the body writes
    const pageWrites = () =>
      mockPrisma.page.updateMany.mock.calls.filter(([arg]) => !('syncState' in arg.where));
    const SEALED = 'AXNlYWxlZC1ib2R5LW9mLXRoZS1wYWdlLWluLWJhc2U2NA==';
    const pageRow = (id: string, htmlContent: string | null, plainContent: string | null) => ({
      id,
      htmlContent,
      plainContent,
      contentRevision: 3,
    });

    it('should null the ciphertext of a page, guarded by its revision', async () => {
      mockPrisma.page.findMany.mockResolvedValueOnce([pageRow('sealed', SEALED, null)]);

      await encryptionService.purgeEncryptedData('org-123');

      expect(pageWrites()).toEqual([
        [
          {
            where: { id: 'sealed', organizationId: 'org-123', contentRevision: 3 },
            data: { htmlContent: null, htmlFromYjs: false, contentRevision: { increment: 1 } },
          },
        ],
      ]);
    });

    it.each([
      ['readable text', '<p>Written in the grace period</p>', 'Written in the grace period'],
      ['an empty body', '', ''],
      ['no saved text (the text is in yjsState)', null, 'Collaborative text'],
      ['one long word of collaborative text and no saved text', null, SEALED],
      ['text beside an older readable plain text', '<p>x</p>', SEALED],
      ['ciphertext that was edited into HTML', `<p>${SEALED} edit</p>`, null],
    ])('should not write to a page with %s', async (_name, html, plain) => {
      mockPrisma.page.findMany.mockResolvedValueOnce([pageRow('kept', html, plain)]);

      await encryptionService.purgeEncryptedData('org-123');

      expect(pageWrites()).toHaveLength(0);
    });

    it('should keep readable plain text beside a sealed body', async () => {
      mockPrisma.page.findMany.mockResolvedValueOnce([pageRow('p', SEALED, 'Readable words')]);

      await encryptionService.purgeEncryptedData('org-123');

      expect(pageWrites()[0]?.[0].data).not.toHaveProperty('plainContent');
    });

    it('should null a sealed plain text with its sealed body, only while unchanged', async () => {
      mockPrisma.page.findMany.mockResolvedValueOnce([pageRow('p', SEALED, SEALED)]);

      await encryptionService.purgeEncryptedData('org-123');

      expect(mockPrisma.page.updateMany).toHaveBeenCalledWith({
        where: { id: 'p', organizationId: 'org-123', contentRevision: 3, plainContent: SEALED },
        data: {
          htmlContent: null,
          htmlFromYjs: false,
          contentRevision: { increment: 1 },
          plainContent: null,
        },
      });
    });

    it('should read the pages in batches until none is left', async () => {
      const first = Array.from({ length: 200 }, (_, i) =>
        pageRow(`page-${String(i).padStart(3, '0')}`, '<p>x</p>', null)
      );
      mockPrisma.page.findMany
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce([pageRow('page-200', SEALED, null)]);

      await encryptionService.purgeEncryptedData('org-123');

      expect(mockPrisma.page.findMany.mock.calls[1]?.[0].where).toMatchObject({
        organizationId: 'org-123',
        id: { gt: 'page-199' },
      });
      expect(pageWrites()).toHaveLength(1);
    });

    it('should do nothing when the workspace is no longer due for a purge', async () => {
      mockPrisma.organization.updateMany.mockResolvedValue({ count: 0 });

      await expect(encryptionService.purgeEncryptedData('org-123')).resolves.toBe(false);

      expect(mockPrisma.workspaceKeyShare.deleteMany).not.toHaveBeenCalled();
      expect(mockPrisma.page.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.template.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.pageVersion.findMany).not.toHaveBeenCalled();
    });

    it('should null the ciphertext of templates, and keep readable text', async () => {
      mockPrisma.template.findMany.mockResolvedValue([
        { id: 'sealed', htmlContent: SEALED },
        { id: 'readable', htmlContent: '<p>Readable</p>' },
      ]);

      await encryptionService.purgeEncryptedData('org-123');

      expect(mockPrisma.template.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-123', htmlContent: { not: null } },
        select: { id: true, htmlContent: true },
      });
      expect(mockPrisma.template.updateMany).toHaveBeenCalledWith({
        where: { id: 'sealed', organizationId: 'org-123', htmlContent: SEALED },
        data: { htmlContent: null },
      });
    });

    it('should null the ciphertext of versions, and keep readable text', async () => {
      mockPrisma.pageVersion.findMany.mockResolvedValueOnce([
        { id: 'sealed', htmlContent: SEALED },
        { id: 'readable', htmlContent: '<p>Readable</p>' },
      ] as never);

      await encryptionService.purgeEncryptedData('org-123');

      expect(mockPrisma.pageVersion.updateMany).toHaveBeenCalledWith({
        where: { id: 'sealed', htmlContent: SEALED },
        data: { htmlContent: null },
      });
    });

    it('should reset the sync state of the pages that are not LEGACY, with a new revision', async () => {
      await encryptionService.purgeEncryptedData('org-123');

      expect(mockPrisma.page.updateMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-123', syncState: { not: 'LEGACY' } },
        data: { syncState: 'LEGACY', yjsLineage: null, contentRevision: { increment: 1 } },
      });
    });

    it('should delete the saved and incoming copies that are ciphertext, and keep readable ones', async () => {
      await encryptionService.purgeEncryptedData('org-123');

      expect(mockPrisma.pageContentBackup.deleteMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-123',
          payloadFormat: { in: ['HTML_ENVELOPE', 'YJS_CLIENT_ENCRYPTED'] },
        },
      });
    });

    it('should change no sync state and delete no copy when the workspace is not due', async () => {
      mockPrisma.organization.updateMany.mockResolvedValue({ count: 0 });

      await encryptionService.purgeEncryptedData('org-123');

      expect(mockPrisma.pageContentBackup.deleteMany).not.toHaveBeenCalled();
      expect(mockPrisma.page.updateMany).not.toHaveBeenCalled();
    });

    it('should delete key shares only without files, and end a grace period that has run out', async () => {
      vi.useFakeTimers({ now: new Date('2026-06-15T03:00:00.000Z') });
      try {
        await expect(encryptionService.purgeEncryptedData('org-123')).resolves.toBe(true);
      } finally {
        vi.useRealTimers();
      }

      expect(mockPrisma.organization.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'org-123',
          isEncrypted: false,
          encryptionDisabledAt: { lte: new Date('2026-06-08T03:00:00.000Z') },
          contentFormat: 1,
        },
        data: { encryptionDisabledAt: null },
      });
      expect(mockPrisma.workspaceKeyShare.deleteMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-123', organization: { files: { none: {} } } },
      });
      expect(mockPrisma.organization.update).toHaveBeenCalledWith({
        where: { id: 'org-123' },
        data: { hasFileKeys: false },
      });
    });
  });

  // =============================================
  // getMembersWithoutKeyShare
  // =============================================
  describe('getMembersWithoutKeyShare', () => {
    it('should return members who do not have a key share', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: true,
      });

      const allMembers = [
        {
          id: 'mem-1',
          userId: 'user-1',
          user: {
            id: 'user-1',
            email: 'alice@test.com',
            name: 'Alice',
            userEncryption: { publicKey: 'pk-1' },
          },
        },
        {
          id: 'mem-2',
          userId: 'user-2',
          user: {
            id: 'user-2',
            email: 'bob@test.com',
            name: 'Bob',
            userEncryption: { publicKey: 'pk-2' },
          },
        },
        {
          id: 'mem-3',
          userId: 'user-3',
          user: {
            id: 'user-3',
            email: 'charlie@test.com',
            name: 'Charlie',
            userEncryption: null,
          },
        },
      ];

      mockPrisma.organizationMember.findMany.mockResolvedValue(allMembers);
      mockPrisma.workspaceKeyShare.findMany.mockResolvedValue([
        { userId: 'user-1', organizationId: 'org-123' },
      ]);

      const result = await encryptionService.getMembersWithoutKeyShare('org-123');

      expect(result).toHaveLength(2);
      expect(result[0].userId).toBe('user-2');
      expect(result[1].userId).toBe('user-3');
    });

    it('should throw if organisation is not encrypted', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: false,
      });

      await expect(encryptionService.getMembersWithoutKeyShare('org-123')).rejects.toThrow();
    });

    it('should return empty array when all members have key shares', async () => {
      mockPrisma.organization.findUnique.mockResolvedValue({
        id: 'org-123',
        isEncrypted: true,
      });

      mockPrisma.organizationMember.findMany.mockResolvedValue([
        {
          id: 'mem-1',
          userId: 'user-1',
          user: {
            id: 'user-1',
            email: 'alice@test.com',
            name: 'Alice',
            userEncryption: { publicKey: 'pk-1' },
          },
        },
      ]);

      mockPrisma.workspaceKeyShare.findMany.mockResolvedValue([
        { userId: 'user-1', organizationId: 'org-123' },
      ]);

      const result = await encryptionService.getMembersWithoutKeyShare('org-123');
      expect(result).toHaveLength(0);
    });
  });
});
