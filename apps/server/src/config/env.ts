import { z } from 'zod';

const baseSchema = z.object({
  // Application
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default('0.0.0.0'),
  APP_URL: z.string().url().default('http://localhost:3000'),
  FRONTEND_URL: z.string().url().optional(),
  APP_SECRET: z.string().min(32),

  // Database
  DATABASE_URL: z.string().url(),

  // Session
  SESSION_SECRET: z.string().min(32).optional(),
  SESSION_MAX_AGE: z.coerce.number().default(604800000), // 7 days

  // Trusted Proxies (comma-separated IPs/CIDRs, or 'true' to trust all)
  TRUSTED_PROXY_IPS: z.string().default('true'),

  // CORS
  CORS_ORIGIN: z.string().default('http://localhost:5173'),

  // Rate Limiting
  RATE_LIMIT_ENABLED: z
    .string()
    .transform((v) => v === 'true')
    .default(true),
  // Every limit below is a number of requests in a window of seconds. A set variable must be
  // a positive whole number.
  // All routes together that have no limit of their own, for each client address
  RATE_LIMIT_REQUESTS: z.coerce.number().int().positive().default(600),
  RATE_LIMIT_WINDOW: z.coerce.number().int().positive().default(60),
  // The same limit when RATE_LIMIT_ENABLED is false
  RATE_LIMIT_DISABLED_REQUESTS: z.coerce.number().int().positive().default(10_000),
  RATE_LIMIT_DISABLED_WINDOW: z.coerce.number().int().positive().default(60),
  // Sign-in, registration, password, email and invite routes: each route, for each client address
  RATE_LIMIT_AUTH_ATTEMPTS: z.coerce.number().int().positive().default(10),
  RATE_LIMIT_AUTH_DECAY_SECONDS: z.coerce.number().int().positive().default(300),
  // OAuth callback and unlink: each route, for each client address
  RATE_LIMIT_OAUTH_ATTEMPTS: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_OAUTH_DECAY_SECONDS: z.coerce.number().int().positive().default(300),
  // First set-up of the server, for each client address
  RATE_LIMIT_SETUP_ATTEMPTS: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_SETUP_DECAY_SECONDS: z.coerce.number().int().positive().default(60),
  // Codes that turn workspace encryption on or off: each route, for each client address
  RATE_LIMIT_E2EE_OTP_ATTEMPTS: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_E2EE_OTP_DECAY_SECONDS: z.coerce.number().int().positive().default(300),
  // Recovery with the recovery key, for each user
  RATE_LIMIT_E2EE_REKEY_ATTEMPTS: z.coerce.number().int().positive().default(5),
  RATE_LIMIT_E2EE_REKEY_DECAY_SECONDS: z.coerce.number().int().positive().default(900),

  // SMTP
  SMTP_HOST: z.string().default('localhost'),
  SMTP_PORT: z.coerce.number().default(1025),
  SMTP_SECURE: z
    .string()
    .transform((v) => v === 'true')
    .default(false),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().email().default('noreply@librediary.local'),

  // OAuth - GitHub
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),

  // OAuth - Google
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),

  // Storage
  STORAGE_TYPE: z.enum(['LOCAL', 'MINIO', 'S3']).default('LOCAL'),
  STORAGE_LOCAL_PATH: z.string().default('./uploads'),
  STORAGE_MAX_FILE_SIZE: z.coerce.number().default(10485760), // 10MB
  // How long, in seconds, a signed /uploads URL in a public or shared page stays valid.
  // A set variable must be a positive whole number.
  UPLOAD_URL_TTL_SECONDS: z.coerce.number().int().positive().default(3600),

  // MinIO
  MINIO_ENDPOINT: z.string().optional(),
  MINIO_PORT: z.coerce.number().optional(),
  MINIO_ACCESS_KEY: z.string().optional(),
  MINIO_SECRET_KEY: z.string().optional(),
  MINIO_BUCKET: z.string().optional(),
  MINIO_USE_SSL: z
    .string()
    .transform((v) => v === 'true')
    .default(false),

  // S3
  S3_REGION: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_BUCKET: z.string().optional(),

  // Backup
  BACKUP_ENABLED: z
    .string()
    .transform((v) => v === 'true')
    .default(false),
  BACKUP_STORAGE_TYPE: z.enum(['LOCAL', 'S3']).default('LOCAL'),
  BACKUP_LOCAL_PATH: z.string().default('./backups'),
  BACKUP_S3_ENDPOINT: z.string().optional(),
  BACKUP_S3_REGION: z.string().optional(),
  BACKUP_S3_BUCKET: z.string().optional(),
  BACKUP_S3_ACCESS_KEY: z.string().optional(),
  BACKUP_S3_SECRET_KEY: z.string().optional(),
  BACKUP_SCHEDULE: z.string().default('0 2 * * *'),
  BACKUP_RETENTION_DAYS: z.coerce.number().default(30),
  BACKUP_MAX_SIZE_MB: z.coerce.number().default(500),

  // AI (OpenRouter)
  OPENROUTER_API_KEY: z.string().optional(),
  OPENROUTER_BASE_URL: z.string().url().default('https://openrouter.ai/api/v1'),
  AI_DEFAULT_MODEL: z.string().default('openai/gpt-4o-mini'),

  // Demo Mode
  DEMO_MODE: z
    .string()
    .transform((v) => v === 'true')
    .default(false),
  DEMO_RESEED_SCHEDULE: z.string().default('0 0 * * *'), // midnight daily

  // Text that an outside client sends to a page that is open for live editing:
  // it waits as an incoming copy. A set variable must be a positive whole number.
  INCOMING_COPY_MAX_BYTES: z.coerce.number().int().positive().default(524288), // 512 KiB
  INCOMING_COPY_MAX_PENDING: z.coerce.number().int().positive().default(20), // for each page
  // A member claims an incoming copy before applying it. A claim older than this many
  // seconds is free again, so a browser that closed in the middle loses nothing.
  INCOMING_COPY_CLAIM_LEASE_SECONDS: z.coerce.number().int().positive().default(300),

  // Copies that a browser uploads before it merges them into a live page
  DEVICE_COPY_MAX_BYTES: z.coerce.number().int().positive().default(8388608), // 8 MiB
  DEVICE_COPY_MAX_PER_USER_PAGE: z.coerce.number().int().positive().default(20),
  // All device copies of one member in one workspace, in bytes
  DEVICE_COPY_MAX_TOTAL_BYTES_PER_USER: z.coerce.number().int().positive().default(67108864), // 64 MiB

  // Live collaboration socket: the largest message in bytes, and how often (seconds) an
  // open connection checks again that its member may still read and edit the page
  WEBSOCKET_MAX_PAYLOAD_BYTES: z.coerce.number().int().positive().default(16777216), // 16 MiB
  COLLAB_ACCESS_RECHECK_SECONDS: z.coerce.number().int().positive().default(30),
  // A document whose store failed is stored again: the first wait, the longest wait (both in
  // milliseconds; the wait doubles each time), and how many failures in a row end the retries
  STORE_RETRY_DELAY_MS: z.coerce.number().int().positive().default(2000),
  STORE_RETRY_MAX_DELAY_MS: z.coerce.number().int().positive().default(60000),
  STORE_RETRY_MAX_ATTEMPTS: z.coerce.number().int().positive().default(12),

  // Live adoption: a LEGACY page becomes SYNCED (live collaboration) when a member opens it
  // and the browser proves one result. Off until the release that turns live sync on.
  // Only the words "true" and "false" are valid: anything else stops the start.
  LIVE_ADOPTION_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  // Largest Yjs state, in bytes, that an adoption may carry
  ADOPTION_MAX_BYTES: z.coerce.number().int().positive().default(4194304), // 4 MiB

  // End-to-end encrypted pages (content format 2), in bytes. An entry can hold the whole
  // state of a page, so the entry limit is also the largest page that can be compacted
  // Not set: 4 MiB, or less when WEBSOCKET_MAX_PAYLOAD_BYTES cannot hold that
  E2EE_ENTRY_MAX_BYTES: z.coerce.number().int().positive().optional(),
  // The upgrade of an encrypted workspace to content format 2. Not complete: for test servers
  // only. There is no way back to an older release after an upgrade has started.
  // Only the words "true" and "false" are valid: anything else stops the start.
  E2EE_UPGRADE_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  // All entries of one page together
  E2EE_DOCUMENT_MAX_BYTES: z.coerce.number().int().positive().default(33554432), // 32 MiB

  // Search - Meilisearch (optional)
  MEILISEARCH_HOST: z.string().url().optional(),
  MEILISEARCH_API_KEY: z.string().optional(),
  MEILISEARCH_INDEX_PREFIX: z.string().default('librediary'),
});

// The socket must hold the largest state of one adoption and the largest entry, as a sync message
const WEBSOCKET_HEADROOM_BYTES = 65536;
const DEFAULT_ENTRY_MAX_BYTES = 4194304; // 4 MiB

/** A server with a smaller socket from before this setting must still start. */
const withEntryLimit = (value: z.infer<typeof baseSchema>) => ({
  ...value,
  E2EE_ENTRY_MAX_BYTES:
    value.E2EE_ENTRY_MAX_BYTES ??
    Math.min(DEFAULT_ENTRY_MAX_BYTES, value.WEBSOCKET_MAX_PAYLOAD_BYTES - WEBSOCKET_HEADROOM_BYTES),
});

const envSchema = baseSchema.transform(withEntryLimit).superRefine((value, context) => {
  if (value.WEBSOCKET_MAX_PAYLOAD_BYTES < value.ADOPTION_MAX_BYTES + WEBSOCKET_HEADROOM_BYTES) {
    context.addIssue({
      code: 'custom',
      path: ['WEBSOCKET_MAX_PAYLOAD_BYTES'],
      message: `Must be at least ADOPTION_MAX_BYTES + ${WEBSOCKET_HEADROOM_BYTES}`,
    });
  }
  if (value.WEBSOCKET_MAX_PAYLOAD_BYTES < value.E2EE_ENTRY_MAX_BYTES + WEBSOCKET_HEADROOM_BYTES) {
    context.addIssue({
      code: 'custom',
      path: ['WEBSOCKET_MAX_PAYLOAD_BYTES'],
      message: `Must be at least E2EE_ENTRY_MAX_BYTES + ${WEBSOCKET_HEADROOM_BYTES}`,
    });
  }
  if (value.E2EE_DOCUMENT_MAX_BYTES < value.E2EE_ENTRY_MAX_BYTES) {
    context.addIssue({
      code: 'custom',
      path: ['E2EE_DOCUMENT_MAX_BYTES'],
      message: 'Must be at least E2EE_ENTRY_MAX_BYTES',
    });
  }
});

export type Env = z.infer<typeof envSchema>;

function validateEnv(): Env {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    console.error('Invalid environment variables:');
    console.error(parsed.error.flatten().fieldErrors);
    process.exit(1);
  }

  return parsed.data;
}

export const env = validateEnv();
