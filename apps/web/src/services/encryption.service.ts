/**
 * Encryption API Service — client-side API calls for E2EE key management
 *
 * Communicates with server-side encryption endpoints to store/retrieve
 * encrypted key material. All crypto operations happen client-side.
 *
 * Developed by Akaal Creatives
 * https://www.akaalcreatives.com
 */

import type { HybridKeyShare } from '@librediary/shared/crypto';
import { E2EE_CLIENT_VERSION, KEY_SHARE_VERSION } from '@librediary/shared/utils';
import { api } from './api';
import { checkKeyFormats, noteRefusedClient } from './client-version';
import { FIRST_KEY_EPOCH } from './workspace-key';

// =============================================
// Types
// =============================================

export interface EncryptionSetupInput {
  publicKey: string;
  encryptedPrivateKey: string;
  pqPublicKey: string;
  encryptedPqPrivateKey: string;
  keySalt: string;
  keyParams: { memoryLimit: number; opsLimit: number };
  recoveryEncryptedMasterKey?: Record<string, unknown>;
  recoverySalt?: string;
  recoveryKeyHash?: string;
}

/** The hybrid key of a user who set up without one. */
export interface AddHybridKeyInput {
  pqPublicKey: string;
  encryptedPqPrivateKey: string;
  /** The salt of the master key that wraps the private key */
  keySalt: string;
}

export interface EncryptionStatus {
  isSetUp: boolean;
  /** The lowest E2EE_CLIENT_VERSION that can use the stored keys */
  minClientVersion?: number;
  publicKey?: string;
  pqPublicKey?: string | null;
  keySalt?: string;
  keyParams?: { memoryLimit: number; opsLimit: number };
  hasRecoveryKey?: boolean;
  createdAt?: string;
}

export interface EncryptionData {
  publicKey: string;
  encryptedPrivateKey: string;
  pqPublicKey: string | null;
  encryptedPqPrivateKey: string | null;
  keySalt: string;
  keyParams: { memoryLimit: number; opsLimit: number };
  recoveryEncryptedMasterKey?: Record<string, unknown>;
  recoverySalt?: string;
  recoveryKeyHash?: string;
}

export interface RecoveryUpdateInput {
  recoveryEncryptedMasterKey: Record<string, unknown>;
  recoverySalt: string;
  recoveryKeyHash: string;
}

/** New passphrase after recovery. No public key: the key pair never changes. */
export interface RecoverKeysInput extends RecoveryUpdateInput {
  currentRecoveryKeyHash: string;
  encryptedPrivateKey: string;
  /** Needed when the user has a hybrid key, refused when not */
  encryptedPqPrivateKey?: string;
  keySalt: string;
  keyParams: { memoryLimit: number; opsLimit: number };
}

interface ClassicalShareInput {
  encryptedKey: string;
  nonce: string;
  sharedByPublicKey: string;
}

/** A new key share: version 2 for a member with a hybrid key, else version 1. */
export type KeyShareInput = ClassicalShareInput | HybridKeyShare;

/** A new workspace key, or the kept one that the files of the workspace need. */
export type EnableWorkspaceInput = KeyShareInput | { reuseKey: true };

export interface WorkspaceKeyShare {
  id: string;
  organizationId: string;
  userId: string;
  version: number;
  /** The number of the workspace key in the share */
  keyEpoch: number;
  encryptedKey: string;
  nonce: string;
  sharedByPublicKey: string;
  kemCiphertext: string | null;
  /** The version 1 share that an upgrade replaced, until it is confirmed. Own share only */
  previousShare?: ClassicalShareInput | null;
}

export type UpgradeKeyShareInput = HybridKeyShare & {
  /** The `encryptedKey` of the share that this one replaces */
  currentEncryptedKey: string;
};

export type ShareKeyInput = KeyShareInput & { targetUserId: string; keyEpoch: number };

export interface PendingMember {
  userId: string;
  email: string;
  name: string | null;
  publicKey: string | null;
  pqPublicKey: string | null;
  hasEncryptionSetup: boolean;
}

// =============================================
// Service
// =============================================

export const encryptionService = {
  /** Set up E2EE for the current user */
  setup(input: EncryptionSetupInput) {
    return api.post('/encryption/setup', input);
  },

  /** Get encryption status for current user */
  async getStatus() {
    const status = await api.get<EncryptionStatus>('/encryption/status');
    checkKeyFormats(status.minClientVersion);
    return status;
  },

  /** Get full encryption data (for key derivation) */
  async getData() {
    try {
      return await api.get<EncryptionData>(`/encryption/data?clientVersion=${E2EE_CLIENT_VERSION}`);
    } catch (error) {
      noteRefusedClient(error);
      throw error;
    }
  },

  /** Add the hybrid key of a user who has none. The server never replaces one */
  addHybridKey(input: AddHybridKeyInput) {
    return api.post('/encryption/pq-keys', input);
  },

  /** Update recovery key data */
  updateRecovery(input: RecoveryUpdateInput) {
    return api.post('/encryption/recovery', input);
  },

  /** Store the rewrapped private key after recovery with the recovery key */
  recover(input: RecoverKeysInput) {
    return api.post('/encryption/recover', input);
  },

  /** Enable E2EE on a workspace */
  enableWorkspaceEncryption(orgId: string, input: EnableWorkspaceInput) {
    return api.post(`/encryption/workspace/${orgId}/enable`, input);
  },

  /** Get current user's key share for a workspace: of the present key, or of an older one */
  async getWorkspaceKeyShare(orgId: string, olderEpoch?: number): Promise<WorkspaceKeyShare> {
    const share = await api.get<
      Omit<WorkspaceKeyShare, 'version' | 'keyEpoch'> &
        Partial<Pick<WorkspaceKeyShare, 'version' | 'keyEpoch'>>
    >(
      `/encryption/workspace/${orgId}/key-share${olderEpoch === undefined ? '' : `?keyEpoch=${olderEpoch}`}`
    );
    // A server from before the hybrid shares has only version 1, and does not name it. One from
    // before the key numbers has only the first key
    return {
      ...share,
      version: share.version ?? KEY_SHARE_VERSION.CLASSICAL,
      keyEpoch: share.keyEpoch ?? FIRST_KEY_EPOCH,
    };
  },

  /** Replace the user's own version 1 share, or a damaged version 2 share */
  upgradeKeyShare(orgId: string, input: UpgradeKeyShareInput) {
    return api.post(`/encryption/workspace/${orgId}/key-share/upgrade`, input);
  },

  /** The user's own version 2 share opened: the server deletes the replaced one */
  confirmKeyShare(orgId: string, encryptedKey: string) {
    return api.post(`/encryption/workspace/${orgId}/key-share/confirm`, { encryptedKey });
  },

  /** Share workspace key with a collaborator */
  shareWorkspaceKey(orgId: string, input: ShareKeyInput) {
    return api.post(`/encryption/workspace/${orgId}/key-shares`, input);
  },

  /** List all key shares for a workspace */
  listWorkspaceKeyShares(orgId: string) {
    return api.get<WorkspaceKeyShare[]>(`/encryption/workspace/${orgId}/key-shares`);
  },

  /** Request to enable encryption (sends OTP if workspace has data) */
  requestEnableEncryption(orgId: string, workspaceName: string) {
    return api.post<{ requiresVerification: boolean }>(
      `/encryption/workspace/${orgId}/request-enable`,
      { workspaceName }
    );
  },

  /** Verify enable encryption OTP code */
  verifyEnableEncryption(orgId: string, code: string) {
    return api.post(`/encryption/workspace/${orgId}/verify-enable`, { code });
  },

  /** Request to disable encryption (always sends OTP) */
  requestDisableEncryption(orgId: string, workspaceName: string) {
    return api.post<{ requiresVerification: boolean }>(
      `/encryption/workspace/${orgId}/request-disable`,
      { workspaceName }
    );
  },

  /** Verify disable encryption OTP code */
  verifyDisableEncryption(orgId: string, code: string) {
    return api.post(`/encryption/workspace/${orgId}/verify-disable`, { code });
  },

  /** Disable workspace encryption (requires verified OTP) */
  disableWorkspaceEncryption(orgId: string) {
    return api.post(`/encryption/workspace/${orgId}/disable`);
  },

  /** Cancel disable and re-enable encryption during grace period */
  cancelDisableEncryption(orgId: string) {
    return api.post(`/encryption/workspace/${orgId}/cancel-disable`);
  },

  /** Get members who do not yet have a workspace key share */
  getPendingMembers(orgId: string) {
    return api.get<PendingMember[]>(`/encryption/workspace/${orgId}/pending-members`);
  },
};
