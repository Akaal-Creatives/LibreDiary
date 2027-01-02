import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock crypto functions from shared package
const mockCrypto = vi.hoisted(() => ({
  deriveKeyFromPassphrase: vi.fn(),
  deriveKeyFromPassphraseWithSalt: vi.fn(),
  encrypt: vi.fn(),
  decrypt: vi.fn(),
  generateKey: vi.fn(),
  wrapKey: vi.fn(),
  unwrapKey: vi.fn(),
  generateKeyPair: vi.fn(),
  generateHybridKeyPair: vi.fn(),
  encryptForRecipient: vi.fn(),
  decryptFromSender: vi.fn(),
  generateRecoveryKey: vi.fn(),
  recoverMasterKey: vi.fn(),
  serialise: vi.fn(),
  deserialise: vi.fn(),
}));

const wipeMock = vi.hoisted(() => ({ wipeLocalData: vi.fn() }));
vi.mock('../../services/local-wipe', () => wipeMock);

const mockEncryptionService = vi.hoisted(() => ({
  encryptionService: {
    setup: vi.fn(),
    getStatus: vi.fn(),
    getData: vi.fn(),
    updateRecovery: vi.fn(),
    recover: vi.fn(),
    enableWorkspaceEncryption: vi.fn(),
    getWorkspaceKeyShare: vi.fn(),
    shareWorkspaceKey: vi.fn(),
    listWorkspaceKeyShares: vi.fn(),
  },
}));

vi.mock('@librediary/shared/crypto', () => mockCrypto);
vi.mock('../../services/encryption.service', () => mockEncryptionService);

import { useEncryption } from '../useEncryption';

// Helper to encode/decode base64
function toBase64(data: Uint8Array): string {
  return btoa(String.fromCharCode(...data));
}

describe('useEncryption', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('state', () => {
    it('should start with unlocked=false and no keys', () => {
      const { isUnlocked, isSetUp, masterKey } = useEncryption();

      expect(isUnlocked.value).toBe(false);
      expect(isSetUp.value).toBe(false);
      expect(masterKey.value).toBeNull();
    });
  });

  describe('checkStatus', () => {
    it('should update isSetUp based on server response', async () => {
      mockEncryptionService.encryptionService.getStatus.mockResolvedValue({
        isSetUp: true,
        publicKey: 'pk',
        keySalt: 'salt',
        keyParams: { memoryLimit: 65536, opsLimit: 3 },
        hasRecoveryKey: true,
      });

      const { checkStatus, isSetUp } = useEncryption();
      await checkStatus();

      expect(isSetUp.value).toBe(true);
    });

    it('should report not set up when server says so', async () => {
      mockEncryptionService.encryptionService.getStatus.mockResolvedValue({
        isSetUp: false,
      });

      const { checkStatus, isSetUp } = useEncryption();
      await checkStatus();

      expect(isSetUp.value).toBe(false);
    });
  });

  describe('setupEncryption', () => {
    it('should derive keys, generate recovery, and call setup API', async () => {
      const mockMasterKey = new Uint8Array(32).fill(1);
      const mockSalt = new Uint8Array(16).fill(2);
      const mockKeyPair = {
        publicKey: new Uint8Array(32).fill(3),
        privateKey: new Uint8Array(32).fill(4),
      };
      const mockWrappedPrivateKey = new Uint8Array(40).fill(5);
      const mockRecovery = {
        recoveryKey: 'ABCD-EFGH-IJKL',
        encryptedMasterKey: { version: 1, iv: new Uint8Array(12), ciphertext: new Uint8Array(48) },
        salt: new Uint8Array(16).fill(6),
      };

      mockCrypto.deriveKeyFromPassphrase.mockResolvedValue({
        key: mockMasterKey,
        salt: mockSalt,
      });
      mockCrypto.generateKeyPair.mockResolvedValue(mockKeyPair);
      const seed = new Uint8Array(32).fill(8);
      mockCrypto.generateHybridKeyPair.mockResolvedValue({
        publicKey: new Uint8Array(1216).fill(7),
        privateKey: seed,
      });
      mockCrypto.unwrapKey.mockResolvedValue(seed.slice());
      mockCrypto.wrapKey.mockResolvedValue(mockWrappedPrivateKey);
      mockCrypto.generateRecoveryKey.mockResolvedValue(mockRecovery);
      mockEncryptionService.encryptionService.setup.mockResolvedValue({ id: 'enc-123' });

      const { setupEncryption, isUnlocked, isSetUp } = useEncryption();
      const result = await setupEncryption('my-passphrase');

      expect(mockCrypto.deriveKeyFromPassphrase).toHaveBeenCalledWith('my-passphrase');
      expect(mockCrypto.generateKeyPair).toHaveBeenCalled();
      expect(mockCrypto.wrapKey).toHaveBeenCalledWith(mockKeyPair.privateKey, mockMasterKey);
      expect(mockCrypto.generateRecoveryKey).toHaveBeenCalledWith(mockMasterKey);
      expect(mockEncryptionService.encryptionService.setup).toHaveBeenCalledWith(
        expect.objectContaining({
          pqPublicKey: toBase64(new Uint8Array(1216).fill(7)),
          encryptedPqPrivateKey: toBase64(mockWrappedPrivateKey),
        })
      );
      expect(result.recoveryKey).toBe('ABCD-EFGH-IJKL');
      expect(isUnlocked.value).toBe(true);
      expect(isSetUp.value).toBe(true);
    });
  });

  it('sets nothing up when the wrapped hybrid key does not open', async () => {
    mockCrypto.generateHybridKeyPair.mockResolvedValue({
      publicKey: new Uint8Array(1216),
      privateKey: new Uint8Array(32).fill(8),
    });
    mockCrypto.unwrapKey.mockResolvedValue(new Uint8Array(32).fill(9));
    const { setupEncryption, clearKeys, isUnlocked } = useEncryption();
    clearKeys();
    await expect(setupEncryption('my-passphrase')).rejects.toThrow('does not open');
    expect(mockEncryptionService.encryptionService.setup).not.toHaveBeenCalled();
    expect(isUnlocked.value).toBe(false);
  });

  describe('unlock', () => {
    it('should derive master key from passphrase and salt', async () => {
      const mockMasterKey = new Uint8Array(32).fill(1);
      const mockSalt = new Uint8Array(16).fill(2);

      mockEncryptionService.encryptionService.getData.mockResolvedValue({
        publicKey: toBase64(new Uint8Array(32).fill(3)),
        encryptedPrivateKey: toBase64(new Uint8Array(40).fill(5)),
        keySalt: toBase64(mockSalt),
        keyParams: { memoryLimit: 65536, opsLimit: 3 },
      });
      mockCrypto.deriveKeyFromPassphraseWithSalt.mockResolvedValue(mockMasterKey);
      mockCrypto.unwrapKey.mockResolvedValue(new Uint8Array(32).fill(4));

      const { unlock, isUnlocked } = useEncryption();
      await unlock('my-passphrase');

      expect(mockCrypto.deriveKeyFromPassphraseWithSalt).toHaveBeenCalled();
      expect(mockCrypto.unwrapKey).toHaveBeenCalled();
      expect(isUnlocked.value).toBe(true);
    });
  });

  describe('lock', () => {
    it('should clear keys from memory', async () => {
      const mockMasterKey = new Uint8Array(32).fill(1);

      mockEncryptionService.encryptionService.getData.mockResolvedValue({
        publicKey: toBase64(new Uint8Array(32).fill(3)),
        encryptedPrivateKey: toBase64(new Uint8Array(40).fill(5)),
        keySalt: toBase64(new Uint8Array(16).fill(2)),
        keyParams: { memoryLimit: 65536, opsLimit: 3 },
      });
      mockCrypto.deriveKeyFromPassphraseWithSalt.mockResolvedValue(mockMasterKey);
      mockCrypto.unwrapKey.mockResolvedValue(new Uint8Array(32).fill(4));

      const { unlock, lock, isUnlocked, masterKey } = useEncryption();

      await unlock('my-passphrase');
      expect(isUnlocked.value).toBe(true);

      wipeMock.wipeLocalData.mockResolvedValue(undefined);
      const done = lock();
      // Keys are cleared before the wipe is awaited.
      expect(isUnlocked.value).toBe(false);
      expect(masterKey.value).toBeNull();
      await done;
    });

    it('wipes local offline data', async () => {
      wipeMock.wipeLocalData.mockResolvedValue(undefined);
      const { lock } = useEncryption();

      await lock();

      expect(wipeMock.wipeLocalData).toHaveBeenCalledTimes(1);
    });

    it('reports a failed wipe after clearing the keys', async () => {
      const failure = new AggregateError([new Error('x')], 'Failed to wipe local data');
      wipeMock.wipeLocalData.mockRejectedValue(failure);
      const { lock, isUnlocked } = useEncryption();

      await expect(lock()).rejects.toBe(failure);
      expect(isUnlocked.value).toBe(false);
    });
  });

  describe('encryptContent', () => {
    it('should encrypt string content and return base64', async () => {
      const mockKey = new Uint8Array(32).fill(1);
      const mockEncrypted = {
        version: 1,
        iv: new Uint8Array(12).fill(9),
        ciphertext: new Uint8Array(32).fill(10),
      };
      const mockSerialisedBuffer = new Uint8Array(45).fill(11);

      mockCrypto.encrypt.mockResolvedValue(mockEncrypted);
      mockCrypto.serialise.mockReturnValue(mockSerialisedBuffer);

      const { encryptContent } = useEncryption();
      const result = await encryptContent('Hello World', { key: mockKey, keyEpoch: 3 });

      expect(mockCrypto.encrypt).toHaveBeenCalled();
      expect(mockCrypto.serialise).toHaveBeenCalledWith(mockEncrypted);
      // Base64, with the number of the key that sealed it
      expect(result).toEqual({ sealed: expect.any(String), keyEpoch: 3 });
    });
  });

  describe('decryptContent', () => {
    it('should decrypt base64 content and return string', async () => {
      const mockKey = new Uint8Array(32).fill(1);
      const mockDeserialisedEnvelope = {
        version: 1,
        iv: new Uint8Array(12).fill(9),
        ciphertext: new Uint8Array(32).fill(10),
      };
      const mockPlaintext = new TextEncoder().encode('Hello World');

      // Use valid base64 input
      const validBase64 = toBase64(new Uint8Array(45).fill(11));

      mockCrypto.deserialise.mockReturnValue(mockDeserialisedEnvelope);
      mockCrypto.decrypt.mockResolvedValue(mockPlaintext);

      const { decryptContent } = useEncryption();
      const result = await decryptContent(validBase64, mockKey);

      expect(mockCrypto.deserialise).toHaveBeenCalled();
      expect(mockCrypto.decrypt).toHaveBeenCalledWith(mockDeserialisedEnvelope, mockKey);
      expect(result).toBe('Hello World');
    });
  });

  describe('sealForSelf', () => {
    const ephemeral = {
      publicKey: new Uint8Array(32).fill(1),
      privateKey: new Uint8Array(32).fill(2),
    };

    beforeEach(() => {
      localStorage.clear();
      mockCrypto.generateKeyPair.mockResolvedValue({
        publicKey: ephemeral.publicKey,
        privateKey: new Uint8Array(ephemeral.privateKey),
      });
      mockCrypto.encryptForRecipient.mockResolvedValue({
        encryptedKey: new Uint8Array([9, 9]),
        nonce: new Uint8Array([7]),
      });
    });

    it('seals to the public key from the server and keeps a device copy', async () => {
      const ownPk = toBase64(new Uint8Array(32).fill(4));
      mockEncryptionService.encryptionService.getStatus.mockResolvedValue({
        isSetUp: true,
        publicKey: ownPk,
      });

      const { sealForSelf } = useEncryption();
      const sealed = await sealForSelf('secret', 'user-1');

      const [plaintext, , recipient] = mockCrypto.encryptForRecipient.mock.calls[0];
      expect(new TextDecoder().decode(plaintext)).toBe('secret');
      expect(toBase64(recipient)).toBe(ownPk);
      expect(sealed).toEqual({
        ciphertext: toBase64(new Uint8Array([9, 9])),
        nonce: toBase64(new Uint8Array([7])),
        senderPublicKey: toBase64(ephemeral.publicKey),
      });
      expect(localStorage.getItem('librediary:e2ee-public-key')).toContain(ownPk);
    });

    it('uses the device copy when the server cannot be reached', async () => {
      const ownPk = toBase64(new Uint8Array(32).fill(4));
      localStorage.setItem(
        'librediary:e2ee-public-key',
        JSON.stringify({ userId: 'user-1', publicKey: ownPk })
      );
      const { ApiError } = await import('../../services/api');
      mockEncryptionService.encryptionService.getStatus.mockRejectedValue(
        new ApiError('NETWORK_ERROR', 'offline')
      );

      const { sealForSelf } = useEncryption();
      await sealForSelf('secret', 'user-1');

      expect(toBase64(mockCrypto.encryptForRecipient.mock.calls[0][2])).toBe(ownPk);
    });

    it("never seals to another user's device copy", async () => {
      localStorage.setItem(
        'librediary:e2ee-public-key',
        JSON.stringify({ userId: 'someone-else', publicKey: 'AAAA' })
      );
      const { ApiError } = await import('../../services/api');
      mockEncryptionService.encryptionService.getStatus.mockRejectedValue(
        new ApiError('NETWORK_ERROR', 'offline')
      );

      const { sealForSelf } = useEncryption();
      await expect(sealForSelf('secret', 'user-1')).rejects.toThrow('No public key');
      expect(mockCrypto.encryptForRecipient).not.toHaveBeenCalled();
    });

    it('opens sealed text only while unlocked', async () => {
      const { openSealed, clearKeys } = useEncryption();
      clearKeys();
      await expect(
        openSealed({ ciphertext: 'AA==', nonce: 'AA==', senderPublicKey: 'AA==' })
      ).rejects.toThrow('locked');
    });
  });

  describe('recoverWithRecoveryKey', () => {
    it('rewraps the existing private key under the new passphrase and keeps the key pair', async () => {
      const recoveredMk = new Uint8Array(32).fill(5);
      const newSalt = new Uint8Array(16).fill(6);
      const newKey = new Uint8Array(32).fill(7);
      const existingPrivateKey = new Uint8Array(32).fill(9);
      const oldWrappedPk = new Uint8Array(48).fill(10);
      const newWrappedPk = new Uint8Array(48).fill(14);
      const recovery = {
        recoveryKey: 'NEW-RECO-VERY-KEY1',
        encryptedMasterKey: { version: 1, iv: new Uint8Array(12), ciphertext: new Uint8Array(32) },
        salt: new Uint8Array(16).fill(11),
      };

      mockEncryptionService.encryptionService.getData.mockResolvedValue({
        publicKey: toBase64(new Uint8Array(32).fill(8)),
        encryptedPrivateKey: toBase64(oldWrappedPk),
        keySalt: toBase64(new Uint8Array(16).fill(1)),
        keyParams: { memoryLimit: 65536, opsLimit: 3 },
        recoveryEncryptedMasterKey: { version: 1, iv: 'aWl2', ciphertext: 'Y3Q=' },
        recoverySalt: toBase64(new Uint8Array(16).fill(12)),
        recoveryKeyHash: toBase64(new Uint8Array(32).fill(13)),
      });
      mockCrypto.recoverMasterKey.mockResolvedValue(recoveredMk);
      mockCrypto.unwrapKey.mockResolvedValue(existingPrivateKey);
      mockCrypto.deriveKeyFromPassphrase.mockResolvedValue({ key: newKey, salt: newSalt });
      mockCrypto.wrapKey.mockResolvedValue(newWrappedPk);
      mockCrypto.generateRecoveryKey.mockResolvedValue(recovery);
      mockEncryptionService.encryptionService.recover.mockResolvedValue({});

      const { recoverWithRecoveryKey, privateKey, isUnlocked } = useEncryption();
      const result = await recoverWithRecoveryKey('OLD-RECO-VERY-KEY1', 'newPassphrase123');

      // The private key comes from the server copy, opened with the recovered master key
      expect(mockCrypto.unwrapKey).toHaveBeenCalledWith(oldWrappedPk, recoveredMk);
      expect(mockCrypto.generateKeyPair).not.toHaveBeenCalled();
      expect(mockCrypto.wrapKey).toHaveBeenCalledWith(existingPrivateKey, newKey);
      expect(mockCrypto.generateRecoveryKey).toHaveBeenCalledWith(newKey);
      expect(mockEncryptionService.encryptionService.setup).not.toHaveBeenCalled();

      const expectedOldHash = toBase64(
        new Uint8Array(
          await crypto.subtle.digest('SHA-256', new TextEncoder().encode('OLD-RECO-VERY-KEY1'))
        )
      );
      const body = mockEncryptionService.encryptionService.recover.mock.calls[0][0];
      expect(body.currentRecoveryKeyHash).toBe(expectedOldHash);
      expect(body.encryptedPrivateKey).toBe(toBase64(newWrappedPk));
      expect(body.keySalt).toBe(toBase64(newSalt));
      expect(body).not.toHaveProperty('publicKey');

      expect(privateKey.value).toBe(existingPrivateKey);
      expect(isUnlocked.value).toBe(true);
      expect(recoveredMk.every((b) => b === 0)).toBe(true);
      expect(result.recoveryKey).toBe('NEW-RECO-VERY-KEY1');
    });

    it('stores nothing when the server refuses the recovery', async () => {
      mockEncryptionService.encryptionService.getData.mockResolvedValue({
        publicKey: toBase64(new Uint8Array(32)),
        encryptedPrivateKey: toBase64(new Uint8Array(48)),
        keySalt: toBase64(new Uint8Array(16)),
        keyParams: { memoryLimit: 65536, opsLimit: 3 },
        recoveryEncryptedMasterKey: { version: 1, iv: 'aWl2', ciphertext: 'Y3Q=' },
        recoverySalt: toBase64(new Uint8Array(16)),
        recoveryKeyHash: toBase64(new Uint8Array(32)),
      });
      mockCrypto.recoverMasterKey.mockResolvedValue(new Uint8Array(32).fill(5));
      mockCrypto.unwrapKey.mockResolvedValue(new Uint8Array(32).fill(9));
      mockCrypto.deriveKeyFromPassphrase.mockResolvedValue({
        key: new Uint8Array(32).fill(7),
        salt: new Uint8Array(16),
      });
      mockCrypto.wrapKey.mockResolvedValue(new Uint8Array(48));
      mockCrypto.generateRecoveryKey.mockResolvedValue({
        recoveryKey: 'X',
        encryptedMasterKey: { version: 1, iv: new Uint8Array(12), ciphertext: new Uint8Array(32) },
        salt: new Uint8Array(16),
      });
      mockEncryptionService.encryptionService.recover.mockRejectedValue(new Error('403'));

      const { recoverWithRecoveryKey, clearKeys, isUnlocked } = useEncryption();
      clearKeys();
      await expect(recoverWithRecoveryKey('OLD', 'newPass')).rejects.toThrow('403');
      expect(isUnlocked.value).toBe(false);
    });

    it('should throw if recovery key is invalid', async () => {
      mockEncryptionService.encryptionService.getData.mockResolvedValue({
        publicKey: toBase64(new Uint8Array(32)),
        encryptedPrivateKey: toBase64(new Uint8Array(48)),
        keySalt: toBase64(new Uint8Array(16)),
        keyParams: { memoryLimit: 65536, opsLimit: 3 },
        recoveryEncryptedMasterKey: { version: 1, iv: 'aWl2', ciphertext: 'Y3Q=' },
        recoverySalt: toBase64(new Uint8Array(16)),
        recoveryKeyHash: toBase64(new Uint8Array(32)),
      });

      mockCrypto.recoverMasterKey.mockRejectedValue(new Error('Decryption failed'));

      const { recoverWithRecoveryKey } = useEncryption();
      await expect(recoverWithRecoveryKey('WRONG-KEY', 'newPass')).rejects.toThrow();
    });
  });
});
