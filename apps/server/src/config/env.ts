import { z } from 'zod';

const envSchema = z.object({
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
  RATE_LIMIT_REQUESTS: z.coerce.number().default(100),
  RATE_LIMIT_WINDOW: z.coerce.number().default(60), // seconds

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

  // Live adoption: a LEGACY page becomes SYNCED (live collaboration) when a member opens it
  // and the browser proves one result. Off until the release that turns live sync on.
  // Only the words "true" and "false" are valid: anything else stops the start.
  LIVE_ADOPTION_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  // Largest Yjs state, in bytes, that an adoption may carry
  ADOPTION_MAX_BYTES: z.coerce.number().int().positive().default(4194304), // 4 MiB

  // Search - Meilisearch (optional)
  MEILISEARCH_HOST: z.string().url().optional(),
  MEILISEARCH_API_KEY: z.string().optional(),
  MEILISEARCH_INDEX_PREFIX: z.string().default('librediary'),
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
