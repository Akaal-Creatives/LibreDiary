/**
 * Encryption Routes — E2EE key material storage endpoints
 *
 * These routes store and retrieve encrypted key material.
 * The server NEVER has access to plaintext keys.
 *
 * Developed by Akaal Creatives
 * https://www.akaalcreatives.com
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { HYBRID_KEY_BYTES, KEY_SHARE_VERSION, isBase64OfSize } from '@librediary/shared/utils';
import * as encryptionService from './encryption.service.js';
import { getUpgradeState, startUpgrade, UpgradeMembersError } from './upgrade.service.js';
import { listItems, readItem, submitItem } from './upgrade-convert.service.js';
import { listFileItems, readFileItem, submitFileItem } from './upgrade-files.service.js';
import {
  confirmUnopened,
  deleteItem,
  finishUpgrade,
  ITEM_PARTS,
  UNOPENED_REASONS,
  UpgradeItemsLeftError,
} from './upgrade-finish.service.js';
import { UPGRADE_KINDS } from './upgrade-items.js';
import { requireAuth } from '../auth/auth.middleware.js';
import { requireOrgAccess, requireOrgRole } from '../organizations/organizations.middleware.js';
import {
  getAuthUser,
  mapServiceError,
  sendValidationError,
  SEARCH_INDEX_UNAVAILABLE_ERROR,
  type ErrorMap,
} from '../../utils/errors.js';
import { KEY_EPOCH_HEADER } from '../../utils/key-epoch.js';
import { textFields } from '../../utils/multipart.js';
import { logAudit } from '../audit/audit.service.js';
import { env } from '../../config/index.js';
import { routeRateLimit } from '../../lib/route-rate-limit.js';
import { CONTENT_FORMAT_ERROR } from '../../utils/content-format.js';
import { generateOtp, hashToken, expiresIn, EXPIRATION } from '../../utils/tokens.js';
import { sendEncryptionChangeOtpEmail } from '../../services/email.service.js';

// ===========================================
// REQUEST SCHEMAS
// ===========================================

const base64Of = (bytes: number) =>
  z.string().refine((text) => isBase64OfSize(text, bytes), `Must be base64 of ${bytes} bytes`);

const hybridKeyFields = {
  pqPublicKey: base64Of(HYBRID_KEY_BYTES.PUBLIC_KEY),
  encryptedPqPrivateKey: base64Of(HYBRID_KEY_BYTES.WRAPPED_PRIVATE_KEY),
};

const setupEncryptionSchema = z
  .object({
    publicKey: z.string().min(1),
    encryptedPrivateKey: z.string().min(1),
    pqPublicKey: hybridKeyFields.pqPublicKey.optional(),
    encryptedPqPrivateKey: hybridKeyFields.encryptedPqPrivateKey.optional(),
    keySalt: z.string().min(1),
    keyParams: z.object({
      memoryLimit: z.number(),
      opsLimit: z.number(),
    }),
    recoveryEncryptedMasterKey: z.any().optional(),
    recoverySalt: z.string().optional(),
    recoveryKeyHash: z.string().optional(),
  })
  .refine((body) => !body.pqPublicKey === !body.encryptedPqPrivateKey, {
    message: 'Send both parts of the hybrid key, or neither',
    path: ['pqPublicKey'],
  });

const addHybridKeySchema = z.object({ ...hybridKeyFields, keySalt: z.string().min(1) }).strict();

const encryptionDataQuerySchema = z.object({
  // Releases before version 2 send no number
  clientVersion: z.coerce.number().int().min(1).default(KEY_SHARE_VERSION.CLASSICAL),
});

const updateRecoverySchema = z.object({
  recoveryEncryptedMasterKey: z.any(),
  recoverySalt: z.string().min(1),
  recoveryKeyHash: z.string().min(1),
});

// Strict: the public key must never change, or every key share is orphaned
const recoverKeysSchema = z
  .object({
    currentRecoveryKeyHash: z.string().min(1),
    encryptedPrivateKey: z.string().min(1),
    encryptedPqPrivateKey: hybridKeyFields.encryptedPqPrivateKey.optional(),
    keySalt: z.string().min(1),
    keyParams: z.object({
      memoryLimit: z.number(),
      opsLimit: z.number(),
    }),
    recoveryEncryptedMasterKey: z.record(z.string(), z.unknown()),
    recoverySalt: z.string().min(1),
    recoveryKeyHash: z.string().min(1),
  })
  .strict();

const classicalShareFields = {
  version: z.literal(KEY_SHARE_VERSION.CLASSICAL).optional(),
  encryptedKey: z.string().min(1),
  nonce: z.string().min(1),
  sharedByPublicKey: z.string().min(1),
};

const hybridShareFields = {
  encryptedKey: base64Of(HYBRID_KEY_BYTES.SEALED_WORKSPACE_KEY),
  kemCiphertext: base64Of(HYBRID_KEY_BYTES.KEM_CIPHERTEXT),
  recipientKeyHash: base64Of(HYBRID_KEY_BYTES.RECIPIENT_KEY_HASH),
};

const hybridVersion = { version: z.literal(KEY_SHARE_VERSION.HYBRID) };

const enableWorkspaceSchema = z.union([
  // The workspace was encrypted before, and the caller holds its kept key
  z.object({ reuseKey: z.literal(true) }).strict(),
  z.object(classicalShareFields).strict(),
  z.object({ ...hybridVersion, ...hybridShareFields }).strict(),
]);

// The largest number that the database can hold: a larger one is no number of a key
const MAX_KEY_EPOCH = 2 ** 31 - 1;

const keyShareQuerySchema = z.object({
  // Not z.coerce: it reads an empty text as 0 and "1e3" as 1000
  keyEpoch: z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.number().max(MAX_KEY_EPOCH))
    .optional(),
});

const targetUser = {
  targetUserId: z.string().min(1),
  // The number of the workspace key in the share
  keyEpoch: z.number().int().min(1).optional(),
};

const shareKeySchema = z.union([
  z.object({ ...targetUser, ...classicalShareFields }),
  z.object({ ...targetUser, ...hybridVersion, ...hybridShareFields }).strict(),
]);

// Strict: a member can name no other user here
const upgradeKeyShareSchema = z
  .object({ currentEncryptedKey: z.string().min(1), ...hybridVersion, ...hybridShareFields })
  .strict();

const confirmKeyShareSchema = z.object({ encryptedKey: hybridShareFields.encryptedKey }).strict();

// A workspace key in the envelope of crypto/symmetric.ts: a version byte, an IV, 32 bytes, a tag
const LOCKED_KEY_BYTES = 1 + 12 + 32 + 16;

const startUpgradeSchema = z
  .object({
    keyEpoch: targetUser.keyEpoch,
    shares: z.array(z.object({ userId: z.string().min(1), ...hybridShareFields }).strict()).min(1),
    waiting: z.array(z.string().min(1)),
    lockedOldKey: base64Of(LOCKED_KEY_BYTES),
  })
  .strict();

const listItemsSchema = z
  .object({ kind: z.enum(UPGRADE_KINDS), after: z.string().min(1).optional() })
  .strict();

const itemParamsSchema = z.object({
  organizationId: z.string(),
  // The bytes of a file are not in the database: files have routes of their own
  kind: z.enum(UPGRADE_KINDS).exclude(['FILE']),
  itemId: z.string().min(1),
});

const anyItemParamsSchema = itemParamsSchema.extend({ kind: z.enum(UPGRADE_KINDS) });
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

const confirmUnopenedSchema = z
  .object({ digest: sha256Hex, reason: z.enum(UNOPENED_REASONS) })
  .strict();

const deleteItemSchema = z
  .object({ digest: sha256Hex.optional(), part: z.enum(ITEM_PARTS).optional() })
  .strict();

const finishSchema = z
  .object({ keyEpoch: targetUser.keyEpoch, lockedOldKeyDigest: sha256Hex })
  .strict();

const base64Bytes = z
  .string()
  .min(1)
  .refine((text) => Buffer.from(text, 'base64').toString('base64') === text, 'Must be base64')
  .transform((text) => new Uint8Array(Buffer.from(text, 'base64')));

const submitItemSchema = z
  .object({
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    keyEpoch: targetUser.keyEpoch,
    htmlContent: z.string().min(1).optional(),
    yjsState: base64Bytes.optional(),
    needsChoice: z.boolean().optional(),
    savedTextIsBody: z.boolean().optional(),
  })
  .strict();

const fileFieldsSchema = z
  .object({
    sourceDigest: z.string().regex(/^[0-9a-f]{64}$/),
    keyEpoch: z
      .string()
      .regex(/^[1-9]\d{0,8}$/)
      .transform(Number)
      .optional(),
  })
  .strict();

// A document of the largest size and its saved text, both in base64
const SUBMIT_BODY_LIMIT =
  Math.ceil(((env.E2EE_DOCUMENT_MAX_BYTES + env.E2EE_ENTRY_MAX_BYTES) * 4) / 3) + 4096;

const requestChangeSchema = z.object({
  workspaceName: z.string().min(1),
});

const verifyCodeSchema = z.object({
  code: z.string().length(6),
});

// ===========================================
// ERROR MAPS
// ===========================================

const setupErrorMap: ErrorMap = {
  'Encryption is already set up for this user': {
    status: 400,
    code: 'ENCRYPTION_ALREADY_SET_UP',
    message: 'Encryption is already set up for this user',
  },
};

const recoveryErrorMap: ErrorMap = {
  'Encryption is not set up for this user': {
    status: 400,
    code: 'ENCRYPTION_NOT_SET_UP',
    message: 'Encryption is not set up for this user',
  },
};

const hybridKeyErrorMap: ErrorMap = {
  ...recoveryErrorMap,
  'Hybrid key already exists': {
    status: 409,
    code: 'HYBRID_KEY_EXISTS',
    message: 'You already have a hybrid key',
  },
  'Passphrase changed': {
    status: 409,
    code: 'PASSPHRASE_CHANGED',
    message: 'Your passphrase changed. Unlock again with the new one.',
  },
};

const dataErrorMap: ErrorMap = {
  'Client too old': {
    status: 409,
    code: 'CLIENT_TOO_OLD',
    message: 'This version of the app is too old for your keys. Reload the app to update it.',
  },
};

const recoverErrorMap: ErrorMap = {
  ...recoveryErrorMap,
  'Hybrid key required': {
    status: 409,
    code: 'HYBRID_KEY_REQUIRED',
    message: 'Your account has a newer key. Reload the app to update it, then try again.',
  },
  'Hybrid key is not set up': {
    status: 409,
    code: 'HYBRID_KEY_NOT_SET_UP',
    message: 'You have no hybrid key',
  },
  'Recovery key does not match': {
    status: 403,
    code: 'RECOVERY_KEY_MISMATCH',
    message: 'Recovery key does not match',
  },
};

const RECIPIENT_KEY_ERROR = {
  'The key share is not for the stored key': {
    status: 409,
    code: 'RECIPIENT_KEY_MISMATCH',
    message: 'The key share was made for a key that this member does not have',
  },
} satisfies ErrorMap;

const KEY_SHARE_NOT_FOUND_ERROR = {
  status: 404,
  code: 'KEY_SHARE_NOT_FOUND',
  message: 'No key share found for this workspace',
};

const ownShareErrorMap: ErrorMap = {
  ...RECIPIENT_KEY_ERROR,
  'No key share': KEY_SHARE_NOT_FOUND_ERROR,
  'Key share changed': {
    status: 409,
    code: 'KEY_SHARE_CHANGED',
    message: 'Your key share changed. Read it again.',
  },
  'Key share already upgraded': {
    status: 409,
    code: 'KEY_SHARE_ALREADY_UPGRADED',
    message: 'Your key share already has the new format',
  },
};

const workspaceErrorMap: ErrorMap = {
  ...RECIPIENT_KEY_ERROR,
  'Hybrid key required': {
    status: 409,
    code: 'HYBRID_KEY_REQUIRED',
    message: 'This member must unlock the workspace one time in a current app first.',
  },
  'Key share version too old': {
    status: 409,
    code: 'KEY_SHARE_VERSION_TOO_OLD',
    message: 'This member has a newer key. Reload the app to update it, then try again.',
  },
  SEARCH_INDEX_UNAVAILABLE: SEARCH_INDEX_UNAVAILABLE_ERROR,
  'Organisation not found': {
    status: 404,
    code: 'ORG_NOT_FOUND',
    message: 'Organisation not found',
  },
  'Only owners and admins can enable encryption': {
    status: 403,
    code: 'FORBIDDEN',
    message: 'Only owners and admins can enable encryption',
  },
  'Verified enable request required': {
    status: 400,
    code: 'VERIFICATION_REQUIRED',
    message: 'A verified enable request is required',
  },
  'Sender public key does not match your own': {
    status: 400,
    code: 'SENDER_KEY_MISMATCH',
    message: 'Sender public key does not match your own',
  },
  'Key share already exists': {
    status: 409,
    code: 'KEY_SHARE_EXISTS',
    message: 'This member already has a key share',
  },
  'Workspace key exists': {
    status: 409,
    code: 'WORKSPACE_KEY_EXISTS',
    message: 'This workspace has a key that its files need. Enable encryption with that key.',
  },
  'You do not hold the key of this workspace': {
    status: 409,
    code: 'WORKSPACE_KEY_NOT_HELD',
    message:
      'You do not hold the key that the files of this workspace need. Ask an owner or admin who can open them to enable encryption.',
  },
  'Workspace is already encrypted': {
    status: 400,
    code: 'ALREADY_ENCRYPTED',
    message: 'Workspace is already encrypted',
  },
  'Workspace is not encrypted': {
    status: 400,
    code: 'NOT_ENCRYPTED',
    message: 'Workspace is not encrypted',
  },
  'Target user is not a member of this organisation': {
    status: 400,
    code: 'NOT_A_MEMBER',
    message: 'Target user is not a member of this organisation',
  },
};

const upgradeErrorMap: ErrorMap = {
  ...RECIPIENT_KEY_ERROR,
  UPGRADE_OFF: {
    status: 409,
    code: 'UPGRADE_OFF',
    message: 'The upgrade is turned off on this server. Nothing was changed.',
  },
  UPGRADE_ALREADY_STARTED: {
    status: 409,
    code: 'UPGRADE_ALREADY_STARTED',
    message: 'The upgrade of this workspace has already started. Nothing was changed.',
  },
  UPGRADE_NOT_RUNNING: {
    status: 409,
    code: 'UPGRADE_NOT_RUNNING',
    message: 'No upgrade of this workspace is running',
  },
  ITEM_NOT_FOUND: { status: 404, code: 'ITEM_NOT_FOUND', message: 'Item not found' },
  ITEM_ALREADY_CONVERTED: {
    status: 409,
    code: 'ITEM_ALREADY_CONVERTED',
    message: 'This item is already converted',
  },
  ITEM_CHANGED: {
    status: 409,
    code: 'ITEM_CHANGED',
    message: 'The item changed after you read it. Nothing was saved. Read it again.',
  },
  ITEM_EXPOSED: {
    status: 409,
    code: 'ITEM_EXPOSED',
    message: 'The server could still read this item. Convert it or delete it.',
  },
  OLD_KEY_NOT_CHECKED: {
    status: 409,
    code: 'OLD_KEY_NOT_CHECKED',
    message: 'The locked old key is not the one that you checked. Nothing was changed.',
  },
  ITEM_REFUSED: {
    status: 422,
    code: 'ITEM_REFUSED',
    message: 'The content is not complete or not encrypted. Nothing was saved.',
  },
  ITEM_TOO_LARGE: {
    status: 413,
    code: 'ITEM_TOO_LARGE',
    message: 'The item is larger than this server allows. Nothing was saved.',
  },
  // The multipart plugin cut the file off before the size check
  'request file too large': {
    status: 413,
    code: 'ITEM_TOO_LARGE',
    message: 'The item is larger than this server allows. Nothing was saved.',
  },
  ITEM_CONTENT_MISSING: {
    status: 404,
    code: 'ITEM_CONTENT_MISSING',
    message: 'The storage of the server does not have the content of this file',
  },
  STORAGE_FAILED: {
    status: 503,
    code: 'STORAGE_FAILED',
    message: 'The file storage of the server failed. Try again.',
  },
  PAGE_FLUSH_FAILED: {
    status: 503,
    code: 'PAGE_FLUSH_FAILED',
    message: 'The last edits of this page could not be saved. Try again.',
  },
  'Organisation not found': workspaceErrorMap['Organisation not found']!,
  'Workspace is not encrypted': workspaceErrorMap['Workspace is not encrypted']!,
  'You do not hold the key of this workspace': {
    status: 409,
    code: 'WORKSPACE_KEY_NOT_HELD',
    message: 'You do not hold the key of this workspace. Ask an owner or admin who does.',
  },
};

const changeRequestErrorMap: ErrorMap = {
  CONTENT_FORMAT_NOT_SUPPORTED: CONTENT_FORMAT_ERROR,
  'No pending verification request found': {
    status: 400,
    code: 'NO_PENDING_REQUEST',
    message: 'No pending verification request found',
  },
  'Verification code has expired': {
    status: 400,
    code: 'CODE_EXPIRED',
    message: 'Verification code has expired',
  },
  'Invalid verification code': {
    status: 400,
    code: 'INVALID_CODE',
    message: 'Invalid verification code',
  },
  'Workspace is not encrypted': {
    status: 400,
    code: 'NOT_ENCRYPTED',
    message: 'Workspace is not encrypted',
  },
  'Only owners and admins can disable encryption': {
    status: 403,
    code: 'FORBIDDEN',
    message: 'Only owners and admins can disable encryption',
  },
  'Verified disable request required': {
    status: 400,
    code: 'VERIFICATION_REQUIRED',
    message: 'A verified disable request is required',
  },
  'Organisation not found': {
    status: 404,
    code: 'ORG_NOT_FOUND',
    message: 'Organisation not found',
  },
  'Only owners and admins can manage encryption': {
    status: 403,
    code: 'FORBIDDEN',
    message: 'Only owners and admins can manage encryption',
  },
  'Workspace is not in encryption grace period': {
    status: 400,
    code: 'NOT_IN_GRACE_PERIOD',
    message: 'Workspace is not in encryption grace period',
  },
};

// Stricter rate limit for OTP verification endpoints to prevent brute-force
const otpVerifyRateLimit = routeRateLimit(
  env.RATE_LIMIT_E2EE_OTP_ATTEMPTS,
  env.RATE_LIMIT_E2EE_OTP_DECAY_SECONDS
);

// Recovery tries a recovery key hash: limit the guesses of each user. requireAuth runs
// before the limit, so the user is known, and users at one address share no counter
const rekeyRateLimit = routeRateLimit(
  env.RATE_LIMIT_E2EE_REKEY_ATTEMPTS,
  env.RATE_LIMIT_E2EE_REKEY_DECAY_SECONDS,
  (request) => getAuthUser(request).id
);

// ===========================================
// ACCESS CONTROL
// ===========================================

declare module 'fastify' {
  interface FastifyContextConfig {
    /** A workspace route that every member may call */
    anyMember?: boolean;
  }
}

const requireAdminRole = requireOrgRole('ADMIN');

/** Opens a workspace route to every member. Without it, a route is admin only. */
const anyMember = { config: { anyMember: true } };

/** Every route that names an organisation checks membership, then the role. */
async function checkWorkspaceAccess(request: FastifyRequest, reply: FastifyReply) {
  const { organizationId } = request.params as { organizationId?: string };
  // The other routes act on the signed-in user's own keys
  if (organizationId === undefined) return;

  await requireOrgAccess(request, reply);
  if (reply.sent) return reply;
  if (request.routeOptions.config.anyMember) return;
  await requireAdminRole(request, reply);
  if (reply.sent) return reply;
}

// ===========================================
// ROUTES
// ===========================================

export async function encryptionRoutes(app: FastifyInstance) {
  // All routes require authentication
  app.addHook('onRequest', requireAuth);
  app.addHook('preHandler', checkWorkspaceAccess);

  // POST /encryption/setup
  app.post('/setup', async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = setupEncryptionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid request body',
          details: parsed.error.flatten(),
        },
      });
    }

    try {
      const user = getAuthUser(request);
      const result = await encryptionService.setupEncryption({
        userId: user.id,
        ...parsed.data,
      });
      logAudit({ action: 'E2EE_SETUP_COMPLETED', userId: user.id });
      return reply.status(201).send({ success: true, data: result });
    } catch (error) {
      return mapServiceError(error, reply, setupErrorMap);
    }
  });

  // GET /encryption/status
  app.get('/status', async (request: FastifyRequest, reply: FastifyReply) => {
    const user = getAuthUser(request);
    const result = await encryptionService.getEncryptionStatus(user.id);
    return reply.send({ success: true, data: result });
  });

  // GET /encryption/data
  app.get('/data', async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = encryptionDataQuerySchema.safeParse(request.query);
    if (!parsed.success) return sendValidationError(reply, parsed.error);

    try {
      const user = getAuthUser(request);
      const result = await encryptionService.getEncryptionData(user.id, parsed.data.clientVersion);

      if (!result) {
        return reply.status(404).send({
          success: false,
          error: {
            code: 'ENCRYPTION_NOT_SET_UP',
            message: 'Encryption is not set up for this user',
          },
        });
      }

      return reply.send({ success: true, data: result });
    } catch (error) {
      return mapServiceError(error, reply, dataErrorMap);
    }
  });

  // POST /encryption/pq-keys — the hybrid key of a user who set up without one
  app.post('/pq-keys', async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = addHybridKeySchema.safeParse(request.body);
    if (!parsed.success) return sendValidationError(reply, parsed.error);

    try {
      await encryptionService.addHybridKey(getAuthUser(request).id, parsed.data);
      return reply
        .status(201)
        .send({ success: true, data: { pqPublicKey: parsed.data.pqPublicKey } });
    } catch (error) {
      return mapServiceError(error, reply, hybridKeyErrorMap);
    }
  });

  // POST /encryption/recovery
  app.post('/recovery', async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = updateRecoverySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid request body',
          details: parsed.error.flatten(),
        },
      });
    }

    try {
      const user = getAuthUser(request);
      await encryptionService.updateRecoveryKey(user.id, parsed.data);
      logAudit({ action: 'E2EE_RECOVERY_KEY_GENERATED', userId: user.id });
      return reply.send({ success: true });
    } catch (error) {
      return mapServiceError(error, reply, recoveryErrorMap);
    }
  });

  // POST /encryption/recover — new passphrase after recovery, same key pair
  app.post('/recover', rekeyRateLimit, async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = recoverKeysSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid request body',
          details: parsed.error.flatten(),
        },
      });
    }

    try {
      const user = getAuthUser(request);
      await encryptionService.recoverKeys(user.id, parsed.data);
      logAudit({ action: 'E2EE_RECOVERY_USED', userId: user.id });
      return reply.send({ success: true });
    } catch (error) {
      return mapServiceError(error, reply, recoverErrorMap);
    }
  });

  // POST /encryption/workspace/:organizationId/enable
  app.post(
    '/workspace/:organizationId/enable',
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      const parsed = enableWorkspaceSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request body',
            details: parsed.error.flatten(),
          },
        });
      }

      try {
        const user = getAuthUser(request);
        const result = await encryptionService.enableWorkspaceEncryption({
          organizationId: request.params.organizationId,
          userId: user.id,
          ...parsed.data,
        });
        logAudit({
          action: 'E2EE_WORKSPACE_ENCRYPTED',
          userId: user.id,
          organizationId: request.params.organizationId,
        });
        return reply.send({ success: true, data: result });
      } catch (error) {
        return mapServiceError(error, reply, workspaceErrorMap);
      }
    }
  );

  // GET /encryption/workspace/:organizationId/key-share?keyEpoch=N — only the caller's own share
  app.get(
    '/workspace/:organizationId/key-share',
    anyMember,
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      const parsed = keyShareQuerySchema.safeParse(request.query);
      if (!parsed.success) return sendValidationError(reply, parsed.error);
      const user = getAuthUser(request);
      const result = await encryptionService.getWorkspaceKeyShare(
        request.params.organizationId,
        user.id,
        parsed.data.keyEpoch
      );

      if (!result) {
        return reply.status(404).send({
          success: false,
          error: {
            code: KEY_SHARE_NOT_FOUND_ERROR.code,
            message: KEY_SHARE_NOT_FOUND_ERROR.message,
          },
        });
      }

      return reply.send({ success: true, data: result });
    }
  );

  // POST /encryption/workspace/:organizationId/key-share/upgrade — only the caller's own share
  app.post(
    '/workspace/:organizationId/key-share/upgrade',
    anyMember,
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      const parsed = upgradeKeyShareSchema.safeParse(request.body);
      if (!parsed.success) return sendValidationError(reply, parsed.error);

      try {
        await encryptionService.upgradeKeyShare({
          ...parsed.data,
          organizationId: request.params.organizationId,
          userId: getAuthUser(request).id,
        });
        return reply.send({ success: true });
      } catch (error) {
        return mapServiceError(error, reply, ownShareErrorMap);
      }
    }
  );

  // POST /encryption/workspace/:organizationId/key-share/confirm
  app.post(
    '/workspace/:organizationId/key-share/confirm',
    anyMember,
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      const parsed = confirmKeyShareSchema.safeParse(request.body);
      if (!parsed.success) return sendValidationError(reply, parsed.error);

      try {
        await encryptionService.confirmKeyShare(
          request.params.organizationId,
          getAuthUser(request).id,
          parsed.data.encryptedKey
        );
        return reply.send({ success: true });
      } catch (error) {
        return mapServiceError(error, reply, ownShareErrorMap);
      }
    }
  );

  // POST /encryption/workspace/:organizationId/key-shares
  app.post(
    '/workspace/:organizationId/key-shares',
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      const parsed = shareKeySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request body',
            details: parsed.error.flatten(),
          },
        });
      }

      try {
        const user = getAuthUser(request);
        const result = await encryptionService.shareWorkspaceKey({
          organizationId: request.params.organizationId,
          userId: user.id,
          ...parsed.data,
        });
        logAudit({
          action: 'E2EE_KEY_SHARED',
          userId: user.id,
          organizationId: request.params.organizationId,
          metadata: { targetUserId: parsed.data.targetUserId },
        });
        return reply.status(201).send({ success: true, data: result });
      } catch (error) {
        return mapServiceError(error, reply, workspaceErrorMap);
      }
    }
  );

  // GET /encryption/workspace/:organizationId/key-shares
  app.get(
    '/workspace/:organizationId/key-shares',
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      const result = await encryptionService.listWorkspaceKeyShares(request.params.organizationId);
      return reply.send({ success: true, data: result });
    }
  );

  // GET /encryption/workspace/:organizationId/upgrade
  app.get(
    '/workspace/:organizationId/upgrade',
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      try {
        const data = await getUpgradeState(request.params.organizationId);
        return reply.header('Cache-Control', 'no-store').send({ success: true, data });
      } catch (error) {
        return mapServiceError(error, reply, upgradeErrorMap);
      }
    }
  );

  // POST /encryption/workspace/:organizationId/upgrade/start
  app.post(
    '/workspace/:organizationId/upgrade/start',
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      const parsed = startUpgradeSchema.safeParse(request.body);
      if (!parsed.success) return sendValidationError(reply, parsed.error);
      const { organizationId } = request.params;
      const userId = getAuthUser(request).id;
      try {
        const data = await startUpgrade({ ...parsed.data, organizationId, userId });
        logAudit({
          action: 'E2EE_WORKSPACE_ENCRYPTED',
          userId,
          organizationId,
          metadata: { contentUpgrade: 'started', waiting: parsed.data.waiting },
        });
        return reply.status(201).send({ success: true, data });
      } catch (error) {
        if (error instanceof UpgradeMembersError) {
          return reply.status(409).send({
            success: false,
            error: {
              code: error.message,
              message: 'The members changed. Nothing was changed. Read the list again.',
              details: { needShare: error.needShare, mustWait: error.mustWait },
            },
          });
        }
        return mapServiceError(error, reply, upgradeErrorMap);
      }
    }
  );

  // GET /encryption/workspace/:organizationId/upgrade/items?kind=PAGE&after=ID
  app.get(
    '/workspace/:organizationId/upgrade/items',
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      const parsed = listItemsSchema.safeParse(request.query);
      if (!parsed.success) return sendValidationError(reply, parsed.error);
      try {
        const { kind, after } = parsed.data;
        const { organizationId } = request.params;
        const userId = getAuthUser(request).id;
        const items = await (kind === 'FILE'
          ? listFileItems(organizationId, userId, after)
          : listItems(organizationId, userId, kind, after));
        return reply.header('Cache-Control', 'no-store').send({ success: true, data: { items } });
      } catch (error) {
        return mapServiceError(error, reply, upgradeErrorMap);
      }
    }
  );

  // GET /encryption/workspace/:organizationId/upgrade/items/:kind/:itemId
  app.get(
    '/workspace/:organizationId/upgrade/items/:kind/:itemId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = itemParamsSchema.safeParse(request.params);
      if (!params.success) return sendValidationError(reply, params.error);
      const { organizationId, kind, itemId } = params.data;
      try {
        const data = await readItem(organizationId, getAuthUser(request).id, kind, itemId);
        return reply.header('Cache-Control', 'no-store').send({ success: true, data });
      } catch (error) {
        return mapServiceError(error, reply, upgradeErrorMap);
      }
    }
  );

  // PUT /encryption/workspace/:organizationId/upgrade/items/:kind/:itemId
  app.put(
    '/workspace/:organizationId/upgrade/items/:kind/:itemId',
    { bodyLimit: SUBMIT_BODY_LIMIT },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = itemParamsSchema.safeParse(request.params);
      if (!params.success) return sendValidationError(reply, params.error);
      const body = submitItemSchema.safeParse(request.body);
      if (!body.success) return sendValidationError(reply, body.error);
      const { organizationId, kind, itemId } = params.data;
      try {
        await submitItem(organizationId, getAuthUser(request).id, kind, itemId, body.data);
        return reply.send({ success: true });
      } catch (error) {
        return mapServiceError(error, reply, upgradeErrorMap);
      }
    }
  );

  // DELETE /encryption/workspace/:organizationId/upgrade/items/:kind/:itemId?digest=HEX&part=state
  app.delete(
    '/workspace/:organizationId/upgrade/items/:kind/:itemId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = anyItemParamsSchema.safeParse(request.params);
      if (!params.success) return sendValidationError(reply, params.error);
      const query = deleteItemSchema.safeParse(request.query);
      if (!query.success) return sendValidationError(reply, query.error);
      const { organizationId, kind, itemId: id } = params.data;
      const { digest = null, part } = query.data;
      try {
        const userId = getAuthUser(request).id;
        await deleteItem({ organizationId, userId, kind, id }, { digest, part });
        return reply.send({ success: true });
      } catch (error) {
        return mapServiceError(error, reply, upgradeErrorMap);
      }
    }
  );

  // PUT /encryption/workspace/:organizationId/upgrade/unopened/:kind/:itemId
  app.put(
    '/workspace/:organizationId/upgrade/unopened/:kind/:itemId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = anyItemParamsSchema.safeParse(request.params);
      if (!params.success) return sendValidationError(reply, params.error);
      const body = confirmUnopenedSchema.safeParse(request.body);
      if (!body.success) return sendValidationError(reply, body.error);
      const { organizationId, kind, itemId: id } = params.data;
      try {
        const userId = getAuthUser(request).id;
        await confirmUnopened({ organizationId, userId, kind, id }, body.data);
        return reply.send({ success: true });
      } catch (error) {
        return mapServiceError(error, reply, upgradeErrorMap);
      }
    }
  );

  // POST /encryption/workspace/:organizationId/upgrade/finish
  app.post(
    '/workspace/:organizationId/upgrade/finish',
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      const body = finishSchema.safeParse(request.body);
      if (!body.success) return sendValidationError(reply, body.error);
      const { organizationId } = request.params;
      try {
        await finishUpgrade({ organizationId, userId: getAuthUser(request).id, ...body.data });
        return reply.send({ success: true });
      } catch (error) {
        if (error instanceof UpgradeItemsLeftError) {
          const { kind, itemId, exposed } = error;
          return reply.status(409).send({
            success: false,
            error: {
              code: error.message,
              message: 'An item is not converted and not confirmed. Nothing was changed.',
              details: { kind, itemId, exposed },
            },
          });
        }
        return mapServiceError(error, reply, upgradeErrorMap);
      }
    }
  );

  // GET /encryption/workspace/:organizationId/upgrade/files/:fileId
  app.get(
    '/workspace/:organizationId/upgrade/files/:fileId',
    async (
      request: FastifyRequest<{ Params: { organizationId: string; fileId: string } }>,
      reply: FastifyReply
    ) => {
      try {
        const { organizationId, fileId } = request.params;
        const { bytes, keyEpoch } = await readFileItem(
          organizationId,
          getAuthUser(request).id,
          fileId
        );
        return reply
          .header('Cache-Control', 'no-store')
          .header('X-Content-Type-Options', 'nosniff')
          .header(KEY_EPOCH_HEADER, String(keyEpoch))
          .type('application/octet-stream')
          .send(bytes);
      } catch (error) {
        return mapServiceError(error, reply, upgradeErrorMap);
      }
    }
  );

  // PUT /encryption/workspace/:organizationId/upgrade/files/:fileId (multipart)
  app.put(
    '/workspace/:organizationId/upgrade/files/:fileId',
    async (
      request: FastifyRequest<{ Params: { organizationId: string; fileId: string } }>,
      reply: FastifyReply
    ) => {
      try {
        // The fields come before the file, so that they are read when the file is
        const part = request.isMultipart() ? await request.file() : undefined;
        if (!part) {
          return reply.status(400).send({
            success: false,
            error: { code: 'NO_FILE', message: 'No file provided' },
          });
        }
        const bytes = await part.toBuffer();
        const fields = fileFieldsSchema.safeParse(textFields(part.fields));
        if (!fields.success) return sendValidationError(reply, fields.error);
        const { organizationId, fileId } = request.params;
        await submitFileItem(organizationId, getAuthUser(request).id, fileId, {
          bytes,
          ...fields.data,
        });
        return reply.send({ success: true });
      } catch (error) {
        return mapServiceError(error, reply, upgradeErrorMap);
      }
    }
  );

  // =============================================
  // Encryption Change Request Routes
  // =============================================

  // POST /encryption/workspace/:organizationId/request-enable
  app.post(
    '/workspace/:organizationId/request-enable',
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      const parsed = requestChangeSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request body',
            details: parsed.error.flatten(),
          },
        });
      }

      const user = getAuthUser(request);
      const hasData = await encryptionService.hasWorkspaceData(request.params.organizationId);

      if (!hasData) {
        return reply.send({ success: true, data: { requiresVerification: false } });
      }

      const otp = generateOtp();
      await encryptionService.createEncryptionChangeRequest({
        organizationId: request.params.organizationId,
        requestedById: user.id,
        type: 'ENABLE',
        verificationCodeHash: otp.hash,
        verificationExpiresAt: expiresIn(EXPIRATION.OTP),
      });

      await sendEncryptionChangeOtpEmail({
        to: user.email,
        recipientName: user.name ?? '',
        workspaceName: parsed.data.workspaceName,
        action: 'enable',
        code: otp.code,
      });

      return reply.send({ success: true, data: { requiresVerification: true } });
    }
  );

  // POST /encryption/workspace/:organizationId/verify-enable
  app.post(
    '/workspace/:organizationId/verify-enable',
    otpVerifyRateLimit,
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      const parsed = verifyCodeSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request body',
            details: parsed.error.flatten(),
          },
        });
      }

      try {
        await encryptionService.verifyEncryptionChangeRequest({
          organizationId: request.params.organizationId,
          type: 'ENABLE',
          codeHash: hashToken(parsed.data.code),
        });
        return reply.send({ success: true });
      } catch (error) {
        return mapServiceError(error, reply, changeRequestErrorMap);
      }
    }
  );

  // POST /encryption/workspace/:organizationId/request-disable
  app.post(
    '/workspace/:organizationId/request-disable',
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      const parsed = requestChangeSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request body',
            details: parsed.error.flatten(),
          },
        });
      }

      const user = getAuthUser(request);
      const otp = generateOtp();

      try {
        await encryptionService.createEncryptionChangeRequest({
          organizationId: request.params.organizationId,
          requestedById: user.id,
          type: 'DISABLE',
          verificationCodeHash: otp.hash,
          verificationExpiresAt: expiresIn(EXPIRATION.OTP),
        });
      } catch (error) {
        // An error that the map does not know stays an error of the server
        if ((error as Error).message !== CONTENT_FORMAT_ERROR.code) throw error;
        return mapServiceError(error, reply, changeRequestErrorMap);
      }

      await sendEncryptionChangeOtpEmail({
        to: user.email,
        recipientName: user.name ?? '',
        workspaceName: parsed.data.workspaceName,
        action: 'disable',
        code: otp.code,
      });

      return reply.send({ success: true, data: { requiresVerification: true } });
    }
  );

  // POST /encryption/workspace/:organizationId/verify-disable
  app.post(
    '/workspace/:organizationId/verify-disable',
    otpVerifyRateLimit,
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      const parsed = verifyCodeSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request body',
            details: parsed.error.flatten(),
          },
        });
      }

      try {
        await encryptionService.verifyEncryptionChangeRequest({
          organizationId: request.params.organizationId,
          type: 'DISABLE',
          codeHash: hashToken(parsed.data.code),
        });
        return reply.send({ success: true });
      } catch (error) {
        return mapServiceError(error, reply, changeRequestErrorMap);
      }
    }
  );

  // POST /encryption/workspace/:organizationId/disable
  app.post(
    '/workspace/:organizationId/disable',
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      try {
        const user = getAuthUser(request);
        const result = await encryptionService.disableWorkspaceEncryption({
          organizationId: request.params.organizationId,
          userId: user.id,
        });
        logAudit({
          action: 'E2EE_WORKSPACE_DECRYPTED',
          userId: user.id,
          organizationId: request.params.organizationId,
        });
        return reply.send({ success: true, data: result });
      } catch (error) {
        return mapServiceError(error, reply, changeRequestErrorMap);
      }
    }
  );

  // POST /encryption/workspace/:organizationId/cancel-disable
  app.post(
    '/workspace/:organizationId/cancel-disable',
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      try {
        const user = getAuthUser(request);
        const result = await encryptionService.cancelDisableEncryption({
          organizationId: request.params.organizationId,
          userId: user.id,
        });
        return reply.send({ success: true, data: result });
      } catch (error) {
        return mapServiceError(error, reply, changeRequestErrorMap);
      }
    }
  );

  // GET /encryption/workspace/:organizationId/pending-members
  app.get(
    '/workspace/:organizationId/pending-members',
    async (
      request: FastifyRequest<{ Params: { organizationId: string } }>,
      reply: FastifyReply
    ) => {
      try {
        const result = await encryptionService.getMembersWithoutKeyShare(
          request.params.organizationId
        );
        return reply.send({ success: true, data: result });
      } catch (error) {
        return mapServiceError(error, reply, {
          'Organisation is not encrypted': {
            status: 400,
            code: 'NOT_ENCRYPTED',
            message: 'Organisation is not encrypted',
          },
        });
      }
    }
  );
}
