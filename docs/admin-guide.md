# LibreDiary Admin Guide

This guide covers system administration for LibreDiary, including initial setup, user management, system settings, backups, and monitoring.

---

## Initial Setup

### First-Run Setup Wizard

When LibreDiary starts for the first time, the setup wizard will guide you through:

1. Create a super admin account. This is the first user, with full system access.
2. Configure the organisation. Create the initial organisation.
3. Set the system settings: site name and signup policy.

The setup endpoint (`GET /setup/status`) returns whether setup is required. After completion, the wizard is disabled.

### Environment Variables

Key configuration is handled via environment variables. See `.env.example` for all options:

| Variable                | Description                           | Default     |
| ----------------------- | ------------------------------------- | ----------- |
| `DATABASE_URL`          | PostgreSQL connection string          | Required    |
| `APP_SECRET`            | Session encryption secret             | Required    |
| `PORT`                  | Server port                           | `3000`      |
| `STORAGE_TYPE`          | File storage (`LOCAL`, `MINIO`, `S3`) | `LOCAL`     |
| `BACKUP_ENABLED`        | Enable backup system                  | `true`      |
| `BACKUP_STORAGE_TYPE`   | Backup storage (`LOCAL`, `S3`)        | `LOCAL`     |
| `BACKUP_SCHEDULE`       | Cron schedule for auto-backups        | `0 2 * * *` |
| `BACKUP_RETENTION_DAYS` | Auto-delete backups after N days      | `30`        |
| `MEILISEARCH_HOST`      | Meilisearch URL (optional)            | None        |
| `MEILISEARCH_API_KEY`   | Meilisearch API key                   | None        |
| `AI_ENABLED`            | Enable AI features globally           | `false`     |
| `OPENROUTER_API_KEY`    | OpenRouter API key                    | None        |
| `OPENROUTER_MODEL`      | AI model to use                       | None        |

---

## Admin Dashboard

Access the admin dashboard from the top-right menu (visible only to super admins). The dashboard provides:

### System Statistics

- Total users, organisations, and pages
- Active users in the last 30 days
- Storage usage

### System Health

- Database connectivity
- Storage provider status
- Search engine status
- AI service connectivity

---

## User Management

### Listing Users

View all users with pagination and search. Each user entry shows:

- Name, email, and registration date
- Super admin status
- Email verification status
- Organisations they belong to

### Updating Users

- Change the name of a user.
- Grant or revoke super admin privileges.
- You cannot revoke your own super admin status.

### Soft Deleting Users

Soft-deleted users:

- They cannot log in
- LibreDiary takes them out of all organisations
- An admin can restore them
- LibreDiary deletes them permanently after the retention period

### Restoring Users

Restore soft-deleted users from the admin panel to reactivate their account.

---

## Organisation Management

### Listing Organisations

View all organisations with member counts and creation dates.

### Updating Organisations

- Change the name.
- Change the slug (the URL identifier).
- Switch AI features on or off for each organisation.

### Soft Deleting Organisations

Soft-deleted organisations and all their data (pages, databases, files) become inaccessible. They can be restored within the retention period.

---

## System Settings

Manage global settings from `Admin > Settings`:

| Setting                        | Description                                  |
| ------------------------------ | -------------------------------------------- |
| **Site Name**                  | Shown in the browser title and emails        |
| **Allow Signups**              | Whether new users can register (with invite) |
| **Require Email Verification** | Force email verification before access       |
| **Session Max Age**            | Session timeout duration                     |
| **Max Organisations Per User** | Limit on orgs a user can create              |
| **Default User Locale**        | Default language for new users               |
| **AI Enabled**                 | Global AI feature toggle                     |
| **OpenRouter API Key**         | API key for AI features                      |
| **OpenRouter Model**           | Which AI model to use                        |

---

## Storage Management

LibreDiary supports three storage providers:

| Provider  | Use Case                          |
| --------- | --------------------------------- |
| **LOCAL** | Development and small deployments |
| **MINIO** | Self-hosted S3-compatible storage |
| **S3**    | AWS S3 or compatible services     |

### Storage Info

View current storage configuration and usage from `Admin > Storage`.

### Testing Connectivity

Test the current storage provider's connectivity from the admin panel.

### Storage Migration

Migrate all files between storage providers:

1. Go to `Admin > Storage > Migrate`
2. Select the target provider type (`LOCAL`, `MINIO`, or `S3`)
3. Optionally run a dry-run first to see what would be migrated
4. Execute the migration

The migration downloads each file from the source, uploads to the target, updates the database record, and deletes from the source. Failures are tracked per-file and don't stop the overall migration.

---

## Backup System

### Backup Types

| Type             | Scope           | Contents                          |
| ---------------- | --------------- | --------------------------------- |
| **Organisation** | Single org      | Pages, databases, files, manifest |
| **System**       | Entire instance | PostgreSQL dump + all org backups |

### Creating Backups

#### Organisation Backups

Members can create backups of their organisation from the organisation settings. Options:

- Optionally encrypt the backup with AES-256-GCM and a password.
- The format is a tar.gz archive. It contains manifest.json and file data.

#### System Backups

Super admins can create full system backups from the admin panel. Requires `pg_dump` to be available on the server.

### Backup Schedule

Automatic backups run on the schedule defined by `BACKUP_SCHEDULE` (cron format). Default is daily at 02:00.

### Backup Retention

Backups older than `BACKUP_RETENTION_DAYS` are automatically cleaned up. Default is 30 days.

### Restoring Backups

#### Organisation Restore

1. Go to `Organisation Settings > Backups`
2. Find the backup to restore
3. Click "Restore"
4. Provide the encryption password if the backup is encrypted
5. The restore process will recreate pages (with hierarchy), databases (with properties, views, rows), and files

**Important**: Restoration creates new records. It does not overwrite existing data.

#### System Restore

System backups can be restored from the admin panel. The process restores the PostgreSQL database state.

### Backup Storage

Backups can be stored locally or in S3-compatible storage, independently from the file storage configuration:

| Setting                | Description          |
| ---------------------- | -------------------- |
| `BACKUP_STORAGE_TYPE`  | `LOCAL` or `S3`      |
| `BACKUP_LOCAL_PATH`    | Local directory path |
| `BACKUP_S3_ENDPOINT`   | S3 endpoint URL      |
| `BACKUP_S3_BUCKET`     | S3 bucket name       |
| `BACKUP_S3_REGION`     | S3 region            |
| `BACKUP_S3_ACCESS_KEY` | S3 access key        |
| `BACKUP_S3_SECRET_KEY` | S3 secret key        |

---

## Live Editing and Saved Copies

### Page states

Each document page has one of these states:

| State          | Meaning                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------ |
| `LEGACY`       | The page has a saved text only. One member at a time saves the text. Live editing is off.  |
| `SYNCED`       | The page is open for live editing.                                                         |
| `NEEDS_CHOICE` | The page has two copies that are not the same. A member who can edit the page must choose. |

A `NEEDS_CHOICE` page stays editable. LibreDiary checks the revision of each save, so a save does not replace newer text.

### Turn on live editing

The server setting `LIVE_ADOPTION_ENABLED` controls the change from `LEGACY` to `SYNCED`. The default is `false`.

1. Set `LIVE_ADOPTION_ENABLED=true` in the server environment.
2. Restart the server.

Only the words `true` and `false` are valid. Any other value stops the server at start. When the value is `false`, no page changes state, and a new page is `LEGACY`. When the value is `true`, a new document page is `SYNCED`.

The setting `ADOPTION_MAX_BYTES` sets the largest live copy that one change of state can carry. The default is 4194304 bytes (4 MiB). `WEBSOCKET_MAX_PAYLOAD_BYTES` must be at least `ADOPTION_MAX_BYTES` + 65536. If it is smaller, the server does not start.

Two more settings limit pages that sync as encrypted entries. At this time, no workspace uses this format. The server examines the two values at each start.

| Setting                   | Default           | Limit                                             |
| ------------------------- | ----------------- | ------------------------------------------------- |
| `E2EE_ENTRY_MAX_BYTES`    | 4194304 (4 MiB)   | The largest entry. One entry can hold a full page |
| `E2EE_DOCUMENT_MAX_BYTES` | 33554432 (32 MiB) | All entries of one page together                  |

Each value must be a whole number above zero. `WEBSOCKET_MAX_PAYLOAD_BYTES` must be at least `E2EE_ENTRY_MAX_BYTES` + 65536. `E2EE_DOCUMENT_MAX_BYTES` must be at least `E2EE_ENTRY_MAX_BYTES`. If not, the server does not start.

If you do not set `E2EE_ENTRY_MAX_BYTES` and `WEBSOCKET_MAX_PAYLOAD_BYTES` is less than 4259840, the server uses a smaller entry limit. That limit is `WEBSOCKET_MAX_PAYLOAD_BYTES` - 65536.

### What happens on the first open of each page

The upgrade does not change pages in one operation. Each page changes when a member who can edit it opens it, online.

1. The browser of the member compares the saved text with the live copy of the page.
2. If the two copies are the same, or one copy is empty, the page becomes `SYNCED`.
3. If the two copies are different, the page becomes `NEEDS_CHOICE`. The member sees the compare screen.

Before a page becomes `SYNCED`, the server keeps the saved text and the old live copy as saved copies. LibreDiary deletes no text during the upgrade.

Some pages stay `LEGACY`:

- A page that a member who can only view opens.
- A canvas that holds elements.
- A page with content that the editor cannot hold.
- A page that changed on the server while the browser compared the copies. The next open tries again.

### Saved copies

A saved copy is page text that a change replaced. LibreDiary makes a saved copy in these cases:

- A page starts live editing.
- A member chooses between two copies.
- A member brings back a copy.
- Changes from a device go into a live page.

Owners and admins of a workspace can open **Organisation settings**, then **Manage saved copies**. The screen shows these items:

- The number of saved copies and their total size.
- The list of pages that wait for a choice. A member who can edit each page must open it and choose.
- A form to delete old saved copies.

### Retention

LibreDiary does not delete saved copies automatically. LibreDiary deletes a saved copy only in these cases:

1. An owner or admin deletes the copies made before a date. This writes the audit event `SAVED_COPIES_DELETED`. You cannot undo it. Copies that wait for a member to choose are never deleted.
2. A member deletes the page from the trash, or the trash clean-up deletes it after the trash period. The saved copies of the page go with it.
3. An owner turns off encryption for a workspace. 7 days later, LibreDiary deletes the encrypted saved copies. LibreDiary keeps encrypted files, and it keeps the keys that open them.

Organisation backups include the saved copies. A personal data export includes the saved copies that the member made.

Each member has limits for copies from a device:

| Setting                                | Default  | Meaning                                                     |
| -------------------------------------- | -------- | ----------------------------------------------------------- |
| `DEVICE_COPY_MAX_BYTES`                | 8388608  | The largest copy, in bytes.                                 |
| `DEVICE_COPY_MAX_PER_USER_PAGE`        | 20       | The number of copies that one member keeps for one page.    |
| `DEVICE_COPY_MAX_TOTAL_BYTES_PER_USER` | 67108864 | All device copies of one member in one workspace, in bytes. |

When a member is at a limit, the server refuses a new device copy. If the copy was for a restore, LibreDiary changes nothing.

---

## Encrypted Workspaces

An encrypted workspace is a workspace with end-to-end encryption. The browser encrypts the page content. The server keeps only the encrypted text. The server refuses each feature that must read or show the page content.

| Feature                             | In an encrypted workspace                                                              |
| ----------------------------------- | -------------------------------------------------------------------------------------- |
| Public pages and share links        | Refused. Pages that were public before stop working.                                   |
| AI write and AI translate           | Refused. There is no setting to turn them on.                                          |
| Page content in the search index    | Not kept                                                                               |
| Markdown conversion on the server   | Refused. The web app converts in the browser.                                          |
| Page content through the API or MCP | The API accepts encrypted text only. The MCP tools do not show or change page content. |
| Backup restore                      | Refused when the backup holds readable pages. A restored page is never public.         |
| Backup and personal data export     | The content stays encrypted. The file `manifest.json` has a note that tells you this.  |

When an owner or admin enables encryption, LibreDiary does these steps in one operation:

1. It deletes the readable copy of each page, also in the trash.
2. It deletes the pages of the workspace from Meilisearch.

If Meilisearch does not delete the pages, encryption stays off. Try again when Meilisearch is available.

A search reindex deletes all encrypted workspaces from Meilisearch. It does not add their pages.

### Key formats

Each member who has access holds a key share. A key share is the workspace key, encrypted for that member. There are two formats:

| Format                | Name in the app        | Who has it                                                          |
| --------------------- | ---------------------- | ------------------------------------------------------------------- |
| Version 1 (classical) | Classical key share    | A member who did not unlock after the update                        |
| Version 2 (hybrid)    | Post-quantum key share | A member who unlocked after the update, or a new member with access |

A version 1 share continues to work. You do not have to do a migration, and you do not have to give access again.

To move all members to version 2:

1. Install the update. The database gets new empty columns. The update does not change the stored keys.
2. Tell each member to reload the app and to unlock the workspace one time. The browser of the member then replaces the share.
3. Open **Settings > Members**. The page shows the type of key share below the email address of each member.
4. Open the workspace settings. The section **End-to-End Encryption** shows how many key shares are post-quantum, for example "4 of 5".

A share changes only when its member unlocks. An owner or admin cannot change it for the member.

The workspace key stays the same. The server stores the shares, but it cannot open them. Thus an administrator of the server cannot read the workspace key.

A browser tab that was open before the update runs the old version of the app. After the share changes, that tab can show that the member has no access. It can also show that the workspace could not be unlocked. The member must reload the tab. Do not give access again.

If the app is too old for the keys, it shows the message **Update the app**. The member selects **Update now**. The content of the workspace does not change.

### Give access to a member

A new member sets a passphrase first. The **Members** page then shows **Grant Access** next to the name of the member.

1. Unlock the workspace.
2. Open **Settings > Members**.
3. Select **Grant Access** next to the name of the member. A dialog shows the key fingerprint, which is 30 digits that identify the key of the member.
4. Ask the member to open their account settings and to unlock their keys. The section **Encryption key** shows their fingerprint.
5. Ask the member to read the digits to you, in person or on a call.
6. If all digits are the same, select **Grant access**.

If the digits are different, do not give access. The server possibly sent you a key that is not the key of the member. First ask the member to reload the app, to unlock and to read the digits again. Then close the dialog and open it again.

The fingerprint of a member changes one time, when the account gets its post-quantum key. If this occurs while the dialog is open, LibreDiary gives no access. The dialog shows the new fingerprint. Compare the digits again, then select **Grant access** again.

If the member has no post-quantum key yet, the dialog tells you that the member gets a classical key share. You can give access. The share changes when the member unlocks.

---

## Search Configuration

### PostgreSQL Full-Text Search (Default)

Built-in search using PostgreSQL's `tsvector`. No additional services are required.

### Meilisearch (Optional)

For better search performance and typo tolerance:

1. Deploy a Meilisearch instance
2. Set `MEILISEARCH_HOST` and `MEILISEARCH_API_KEY`
3. Run a full reindex from `Admin > Search > Reindex`

The system falls back to PostgreSQL FTS if Meilisearch is unavailable.

---

## AI Configuration

### Setting Up AI

1. Enable AI globally: `Admin > Settings > AI Enabled`
2. Set the OpenRouter API key: `Admin > Settings > OpenRouter API Key`
3. Choose a model: `Admin > Settings > OpenRouter Model`
4. Test the connection: `Admin > AI > Test Connection`

### Per-Organisation Control

AI can be toggled per organisation. Even if globally enabled, organisations with AI disabled won't have access to AI features.

---

## Audit Logging

All administrative and security-sensitive actions are logged:

- User login/logout
- User and organisation CRUD operations
- Settings changes
- Backup creation and restoration
- Permission changes

### Viewing Audit Logs

Access audit logs from `Admin > Audit Logs`. Filter by:

- Action type
- User
- Date range
- Resource type

---

## API & Webhooks

### API Tokens

Users can create personal API tokens for server-to-server integration. Tokens use Bearer authentication.

### Webhooks

Organisations can configure webhooks to receive HTTP notifications when events occur:

- Events include page.created, page.updated, page.deleted, backup.completed, and others.
- LibreDiary signs payloads with HMAC-SHA256.
- LibreDiary retries failed deliveries automatically.
- You can view delivery logs for each webhook.
- The webhook URL must have a public address. LibreDiary refuses private, internal and shared addresses, such as `100.64.0.0/10`, which Tailscale uses.
- LibreDiary does not follow a redirect. If the receiver redirects, the delivery fails. Enter the final URL.

---

## Monitoring

### Health Check

`GET /health` returns the system status. Use this for load balancer health checks and uptime monitoring.

### System Health Endpoint

`GET /admin/health` (authenticated) returns detailed health information including database, storage, search, and AI service status.

---

## Security Recommendations

1. Always deploy behind a reverse proxy with TLS.
2. Use long, random values for `APP_SECRET`.
3. Use strong PostgreSQL passwords and restrict network access.
4. Enable automated backups with encryption.
5. Keep LibreDiary and its dependencies up to date.
6. Disable public signups if you do not need them.
7. Enable email verification for new accounts.
8. Regularly review audit logs for suspicious activity.

---

Developed by [Akaal Creatives](https://www.akaalcreatives.com)
