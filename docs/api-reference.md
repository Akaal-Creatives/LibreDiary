# LibreDiary API Reference

Base URL: `/api/v1`

All endpoints return JSON with the standard envelope:

```json
// Success
{ "success": true, "data": { ... } }

// Error
{ "success": false, "error": { "code": "ERROR_CODE", "message": "...", "details": { ... } } }
```

---

## Authentication

LibreDiary supports two authentication methods:

| Method    | Header / Mechanism               | Use Case         |
| --------- | -------------------------------- | ---------------- |
| Session   | HTTP-only `session_token` cookie | Browser clients  |
| API Token | `Authorization: Bearer <token>`  | Server-to-server |

### Authorisation Levels

- **Public** — no authentication required
- **Authenticated** — valid session or API token
- **Org Member** — authenticated + member of the target organisation
- **Org Admin** — authenticated + admin role in the organisation
- **Org Owner** — authenticated + owner role in the organisation
- **Super Admin** — authenticated + `isSuperAdmin` flag on user record

---

## Public Endpoints

### Health & Info

| Method | Path      | Description           |
| ------ | --------- | --------------------- |
| GET    | `/health` | Health check          |
| GET    | `/dev`    | Developer information |
| GET    | `/api/v1` | API version           |

### Setup

| Method | Path              | Description                             |
| ------ | ----------------- | --------------------------------------- |
| GET    | `/setup/status`   | Check if initial setup is required      |
| POST   | `/setup/complete` | Complete initial setup (first-run only) |

### Public Pages

| Method | Path                         | Description                |
| ------ | ---------------------------- | -------------------------- |
| GET    | `/public/pages/:slug`        | Get a public page by slug  |
| GET    | `/public/pages/share/:token` | Get a page via share token |

---

## Auth (`/auth`)

| Method | Path                        | Auth | Description                   |
| ------ | --------------------------- | ---- | ----------------------------- |
| POST   | `/auth/register`            | No   | Register with invite token    |
| POST   | `/auth/login`               | No   | Login with email and password |
| POST   | `/auth/logout`              | Yes  | Destroy current session       |
| GET    | `/auth/me`                  | Yes  | Get current user              |
| PATCH  | `/auth/profile`             | Yes  | Update profile (name, locale) |
| POST   | `/auth/verify-email`        | No   | Verify email with token       |
| POST   | `/auth/resend-verification` | Yes  | Resend verification email     |
| POST   | `/auth/forgot-password`     | No   | Request password reset        |
| POST   | `/auth/reset-password`      | No   | Reset password with token     |
| GET    | `/auth/sessions`            | Yes  | List active sessions          |
| DELETE | `/auth/sessions/:id`        | Yes  | Revoke a session              |
| GET    | `/auth/ws-token`            | Yes  | Get WebSocket auth token      |
| GET    | `/auth/invite/:token`       | No   | Get invite details            |

## OAuth (`/oauth`)

| Method | Path                        | Auth | Description                          |
| ------ | --------------------------- | ---- | ------------------------------------ |
| GET    | `/oauth/providers`          | No   | List configured OAuth providers      |
| GET    | `/oauth/:provider`          | No   | Initiate OAuth flow (GitHub, Google) |
| GET    | `/oauth/:provider/callback` | No   | Handle OAuth callback                |
| GET    | `/oauth/accounts`           | Yes  | Get linked OAuth accounts            |
| GET    | `/oauth/:provider/link`     | Yes  | Initiate account linking             |
| DELETE | `/oauth/:provider/unlink`   | Yes  | Unlink OAuth account                 |

---

## Organisations (`/organizations`)

| Method | Path                    | Auth   | Description               |
| ------ | ----------------------- | ------ | ------------------------- |
| POST   | `/organizations`        | Yes    | Create organisation       |
| GET    | `/organizations`        | Yes    | List user's organisations |
| GET    | `/organizations/:orgId` | Member | Get organisation details  |
| PATCH  | `/organizations/:orgId` | Admin  | Update organisation       |
| DELETE | `/organizations/:orgId` | Owner  | Soft delete organisation  |

### Members

| Method | Path                                       | Auth   | Description        |
| ------ | ------------------------------------------ | ------ | ------------------ |
| GET    | `/organizations/:orgId/members`            | Member | List members       |
| PATCH  | `/organizations/:orgId/members/:memberId`  | Admin  | Update member role |
| DELETE | `/organizations/:orgId/members/:memberId`  | Admin  | Remove member      |
| POST   | `/organizations/:orgId/leave`              | Member | Leave organisation |
| POST   | `/organizations/:orgId/transfer-ownership` | Owner  | Transfer ownership |

### Invites

| Method | Path                                             | Auth  | Description          |
| ------ | ------------------------------------------------ | ----- | -------------------- |
| POST   | `/organizations/:orgId/invites`                  | Admin | Create invite        |
| GET    | `/organizations/:orgId/invites`                  | Admin | List pending invites |
| DELETE | `/organizations/:orgId/invites/:inviteId`        | Admin | Cancel invite        |
| POST   | `/organizations/:orgId/invites/:inviteId/resend` | Admin | Resend invite        |

---

## Pages (`/organizations/:orgId/pages`)

| Method | Path                                                | Auth   | Description                     |
| ------ | --------------------------------------------------- | ------ | ------------------------------- |
| POST   | `/organizations/:orgId/pages`                       | Member | Create page                     |
| GET    | `/organizations/:orgId/pages`                       | Member | Get page tree                   |
| GET    | `/organizations/:orgId/pages/:pageId`               | Member | Get single page                 |
| PATCH  | `/organizations/:orgId/pages/:pageId`               | Member | Update page                     |
| DELETE | `/organizations/:orgId/pages/:pageId`               | Member | Trash page                      |
| POST   | `/organizations/:orgId/pages/:pageId/move`          | Member | Move page                       |
| GET    | `/organizations/:orgId/pages/:pageId/ancestors`     | Member | Get breadcrumbs                 |
| POST   | `/organizations/:orgId/pages/:pageId/duplicate`     | Member | Duplicate page                  |
| POST   | `/organizations/:orgId/pages/:pageId/favorite`      | Member | Add to favourites               |
| DELETE | `/organizations/:orgId/pages/:pageId/favorite`      | Member | Remove from favourites          |
| POST   | `/organizations/:orgId/pages/:pageId/restore`       | Member | Restore from trash              |
| GET    | `/organizations/:orgId/pages/:pageId/yjs-state`     | Member | Get the stored state            |
| GET    | `/organizations/:orgId/pages/:pageId/content-state` | Member | Get both copies for an adoption |
| POST   | `/organizations/:orgId/pages/:pageId/adoption`      | Member | Make a page live                |
| POST   | `/organizations/:orgId/pages/:pageId/needs-choice`  | Member | Mark that the copies differ     |

### Edit rights

A member of the organisation can change a page by default. A member cannot change a page when a `VIEW` permission that has not expired names that member. The creator of the page can always change it.

Without that right, these requests return `403 PAGE_READ_ONLY` and change nothing:

- Update, move, trash, restore or permanently delete the page.
- Trash a parent page of the page.
- Create or restore a version of the page.
- Upload a file to the page, or delete a file of the page.
- Get the stored state of the page.
- Add, change or delete a permission or a share link of the page.

The member can still read the page, add it to favourites and duplicate it. The member owns the copy.

Page responses contain the boolean field `canEdit` for the caller. The responses are those for create, get, update, move, duplicate and restore of a page. The response for version restore also contains it. `canEdit` is `false` for a page in the trash. The page tree and other lists do not contain `canEdit`.

Some requests change a permission or a share link. Such a request returns `404` when the page is not in the organisation. It also returns `404` when the permission ID is not for that page.

### Sync state

Page responses contain the fields `syncState` and `yjsLineage`. The page tree does not contain them.

| `syncState`    | Meaning                                                   |
| -------------- | --------------------------------------------------------- |
| `LEGACY`       | The body is `htmlContent`. The page does not sync.        |
| `SYNCED`       | The Yjs state is the body. Clients can sync the page.     |
| `NEEDS_CHOICE` | The two copies of the body are different. No sync occurs. |

The field `yjsLineage` identifies the Yjs history of a `SYNCED` page. It is `null` for other pages. You cannot set these two fields through the API. In this release, no operation sets a page to `SYNCED`. A duplicate of a `SYNCED` page is the one exception. It is `SYNCED` with a new `yjsLineage`.

### Body revision

The field `htmlContent` holds the body of a page. Page responses contain the number `contentRevision`. Each save of the body adds 1 to this number.

To save the body:

1. Read the page.
2. Keep the value of `contentRevision`.
3. Send `htmlContent` with this value in `expectedRevision`.

| Condition                                                 | Response                | Result                |
| --------------------------------------------------------- | ----------------------- | --------------------- |
| `expectedRevision` is equal to the stored number          | `200`                   | The server saves      |
| `expectedRevision` is different from the stored number    | `409 CONTENT_CHANGED`   | The server saves none |
| No `expectedRevision`, and the page body contains text    | `428 REVISION_REQUIRED` | The server saves none |
| No `expectedRevision`, and the page body contains no text | `200`                   | The server saves      |

For `409`, the field `error.details.contentRevision` gives the stored number. Read the page again before you send the body again. If you send only the new number, you replace the text of a different person.

The body contains no text when two conditions are true. First, `htmlContent` is `null`, empty, `<p></p>` or `<p><br></p>`. Second, the stored state contains no content. A page can have its text only in `yjsState`, for example a page from a template or from an import. The server counts that content, also an image or a drawing.

In an encrypted workspace, the server can read a stored state. It cannot read the encrypted `htmlContent`.

The rule applies to each request that contains `htmlContent`, and to `null` also. When the server refuses the request, it saves none of the other fields in that request. A request without `htmlContent` needs no `expectedRevision` and does not change the number.

This rule changes the API for clients that save the body. A client that sends no `expectedRevision` receives `428` for a page that contains text.

### Pages open for live editing

For a `SYNCED` page, the Yjs state is the body. The field `htmlContent` is a copy that the editor makes from the shared document. Public pages, share links, export and search use this copy. The editor never reads it back.

A `PATCH` request that contains `htmlContent` follows these checks in this order:

1. The permission. A member who cannot edit receives `403 PAGE_READ_ONLY`.
2. The revision, as in the table of the section "Body revision".
3. The state of the page.

The editor of a `SYNCED` page sends the copy with `derived: true`, `yjsLineage` and `htmlContent`. The request has no other field. It needs no `expectedRevision`, because all editors make the copy from one document. The server saves the copy only when the page is `SYNCED` and `yjsLineage` is equal to the stored value. The server does not add 1 to `contentRevision`.

| Condition                                               | Response                             |
| ------------------------------------------------------- | ------------------------------------ |
| The page is `SYNCED` and `yjsLineage` is correct        | `200`, and the server saves the copy |
| The page is `SYNCED` and `yjsLineage` is different      | `409 PAGE_NOT_SYNCED`                |
| The page is not `SYNCED`, and the revision check passes | `409 PAGE_NOT_SYNCED`                |
| The page is not `SYNCED`, and the revision check fails  | `409` or `428`, as for a body save   |
| `derived` has no `yjsLineage`, or has another field     | `400 VALIDATION_ERROR`               |

Any other write of `htmlContent` to a `SYNCED` page does not change the page. This includes a write from an API token, from the MCP server and from an old browser tab. If the revision check passes, the server keeps the text as an incoming copy. A member must accept it later. The server then answers `202`. The answer has `data.code` equal to `STORED_AS_INCOMING_COPY` and `data.message`. The field `data.page` is the page as it was. The server applies no other field of that request.

The server keeps one incoming copy for each different text. If you send the same text again, the server answers `202` and keeps one copy. A page can have a limited number of incoming copies that wait. The size of a copy is also limited. The server administrator sets both limits.

| Condition                                                     | Response                       |
| ------------------------------------------------------------- | ------------------------------ |
| The text is larger than `INCOMING_COPY_MAX_BYTES`             | `413 INCOMING_COPY_TOO_LARGE`  |
| `INCOMING_COPY_MAX_PENDING` copies wait for the page          | `409 TOO_MANY_INCOMING_COPIES` |
| The workspace uses encryption and the text is not an envelope | `400 CONTENT_NOT_ENCRYPTED`    |
| The workspace uses no encryption and the text is an envelope  | `400 CONTENT_FORM_MISMATCH`    |
| `fromYjs` is `true`                                           | `409 CONTENT_CHANGED`          |

When the server refuses the text, it stores nothing. Keep the text and try again later.

The server does not restore a version of a `SYNCED` page. It returns `409 RESTORE_IN_BROWSER` for each version. In this case, `error.details.syncState` is `SYNCED`. Do not send `htmlContent`. The client must restore the version as an edit in the shared document.

When a client creates a version of a `SYNCED` page, the server stores the open document first. The version then holds the stored state and the copy of `htmlContent`. If the server cannot store the open document, it makes no version. It returns `503 PAGE_FLUSH_FAILED`. A duplicate of a `SYNCED` page also stores the open document first.

A duplicate of a `NEEDS_CHOICE` page stays `NEEDS_CHOICE` and keeps both copies. A duplicate of a `LEGACY` page is `LEGACY`.

### Pages with no saved text

A page from a template, from an import or from an old duplicate can have `htmlContent` equal to `null`. Its text is then only in `yjsState`. The web app makes the saved text when a member who can edit opens the page.

`GET .../pages/:pageId/yjs-state` returns `state` (the stored state in base64) and `contentRevision`. The server removes its own encryption from the state. The response has the header `Cache-Control: no-store`.

| Condition                       | Response                    |
| ------------------------------- | --------------------------- |
| The member cannot edit the page | `403 PAGE_READ_ONLY`        |
| The page is in the trash        | `400 PAGE_IN_TRASH`         |
| `htmlContent` is not `null`     | `409 PAGE_HAS_SAVED_TEXT`   |
| The page has no state           | `404 PAGE_STATE_NOT_FOUND`  |
| The server cannot read it       | `422 PAGE_STATE_UNREADABLE` |

To save the text that you made from the state, send a `PATCH` request with `htmlContent`, `expectedRevision` and `fromYjs: true`. The server saves it only when `htmlContent` is still `null` and the number is correct. If not, the server returns `409 CONTENT_CHANGED`. The server then sets the field `htmlFromYjs` of the page to `true`. The server does not change `yjsState`.

A duplicate of a page has the same `type`, `htmlContent`, `yjsState` and `htmlFromYjs` as its source. Its `contentRevision` is `0`. It has the `syncState` of its source, as the section "Pages open for live editing" describes.

When a workspace ends encryption and the grace period ends, the server deletes the ciphertext. It also sets each page to `LEGACY` with `yjsLineage` equal to `null`, and adds 1 to `contentRevision`. It deletes the incoming copies that are ciphertext. It keeps the readable copies.

### Adoption of a page

An adoption changes a page from `LEGACY` or `NEEDS_CHOICE` to `SYNCED`. The browser compares the two copies of the page and decides. The server does not judge the content. It checks the request and stores the copies that it replaces.

The server setting `LIVE_ADOPTION_ENABLED` controls the three routes. Its default is `false`. When it is `false`, each route returns `409 ADOPTION_OFF`, no page changes state, and a new page is `LEGACY`. When it is `true`, a new document page is `SYNCED` with a new `yjsLineage`. Only the words `true` and `false` are valid. Any other value prevents the server from running. After a change, restart the server. The setting `ADOPTION_MAX_BYTES` sets the largest Yjs state that one adoption can carry.

`GET .../pages/:pageId/content-state` returns these fields: `syncState`, `contentRevision`, `yjsState`, `stateDigest` and `htmlDigest`. `yjsState` is the stored state in base64, without the encryption at rest, or `null`. Each digest is the SHA-256 value of a stored copy, or `none`. The member must be able to edit the page. The response has the header `Cache-Control: no-store`.

`POST .../pages/:pageId/adoption` needs the header `Idempotency-Key`. The body has `expectedRevision`, `outcome`, `stateDigest` and `htmlDigest`. For the outcome `ONLY_HTML` it also has `yjsState`, which is the new state in base64. The other outcomes are `ONLY_YJS`, `EQUAL` and `BOTH_EMPTY`. They carry no state.

The server runs the adoption in one transaction with a lock on the page row. It checks the revision, the two digests and the outcome against the stored copies. It stores the saved text and the old state as saved copies (`PageContentBackup`, reason `ADOPTION`), then writes the page. The page gets `syncState` equal to `SYNCED`, a new `yjsLineage` and a `contentRevision` that is 1 higher. The response has `syncState`, `yjsLineage` and `contentRevision`. A repeat request with the same key returns the first response and stores nothing more.

`POST .../pages/:pageId/needs-choice` takes `expectedRevision`. It changes `LEGACY` to `NEEDS_CHOICE`. It changes no content and does not change `contentRevision`. A repeat request is not an error.

| Condition                                      | Response                       |
| ---------------------------------------------- | ------------------------------ |
| The setting is `false`                         | `409 ADOPTION_OFF`             |
| The member cannot edit the page                | `403 PAGE_READ_ONLY`           |
| The page is in the trash                       | `400 PAGE_IN_TRASH`            |
| The page is a canvas, or holds canvas elements | `409 PAGE_NOT_ADOPTABLE`       |
| The revision or a digest is not current        | `409 CONTENT_CHANGED`          |
| Another request made the page `SYNCED`         | `409 CONTENT_CHANGED`          |
| The outcome or the state is not correct        | `422 ADOPTION_REFUSED`         |
| The state is larger than the limit             | `413 ADOPTION_TOO_LARGE`       |
| Another request used the key                   | `422 IDEMPOTENCY_KEY_REUSED`   |
| The same request is still running              | `409 ADOPTION_IN_PROGRESS`     |
| The header `Idempotency-Key` is not present    | `400 IDEMPOTENCY_KEY_REQUIRED` |

The error `CONTENT_CHANGED` has `details` with `contentRevision`, `syncState` and `yjsLineage`. Get the page again.

The `ETag` of a page includes `syncState`, `contentRevision` and `yjsLineage`. A client that holds the old page gets the new page after an adoption.

### Trash

| Method | Path                                  | Auth   | Description        |
| ------ | ------------------------------------- | ------ | ------------------ |
| GET    | `/organizations/:orgId/trash`         | Member | List trashed pages |
| DELETE | `/organizations/:orgId/trash/:pageId` | Member | Permanently delete |

### Favourites

| Method | Path                                      | Auth   | Description        |
| ------ | ----------------------------------------- | ------ | ------------------ |
| GET    | `/organizations/:orgId/favorites`         | Member | Get favourites     |
| PATCH  | `/organizations/:orgId/favorites/reorder` | Member | Reorder favourites |

---

## Page Versions (`/organizations/:orgId/pages/:pageId/versions`)

| Method | Path                              | Auth   | Description        |
| ------ | --------------------------------- | ------ | ------------------ |
| GET    | `.../versions`                    | Member | List versions      |
| GET    | `.../versions/:versionId`         | Member | Get version        |
| POST   | `.../versions`                    | Member | Create snapshot    |
| GET    | `.../versions/:versionId/diff`    | Member | Compare versions   |
| POST   | `.../versions/:versionId/restore` | Member | Restore to version |

| Method | Path                                | Auth   | Description          |
| ------ | ----------------------------------- | ------ | -------------------- |
| GET    | `.../versions/:versionId/yjs-state` | Member | Get the stored state |

### Contents of a version

A new version holds the title, `htmlContent` and `yjsState` of the page. The server stores `htmlContent` as the page stores it. In an encrypted workspace, this text is encrypted.

Version responses contain the boolean field `hasSavedText`. It is `false` when `htmlContent` of the version is `null`. The version list does not contain `htmlContent`. The request for one version contains it.

A version from an older release has no `htmlContent`. Its `yjsState` can contain older text than the date of the version shows.

The field `beforeRestoreOf` is not `null` on a version that a restore made. It gives the number of the restored version.

The comparison route uses the text of `htmlContent` when the server can read it. If not, it uses the text of `yjsState`.

### Restore a version

Send `expectedRevision` with the `contentRevision` of the page. This field is also necessary for a page with no text.

In one transaction, the server does these steps:

1. It compares `expectedRevision` with the stored number.
2. It makes a new version from the present page.
3. It writes the title and `htmlContent` of the restored version to the page.
4. It adds 1 to `contentRevision` and sets `htmlFromYjs` to `false`.

The server does not change `yjsState` of the page. Thus, drawings and notes on images and PDF files do not change.

Some versions have no text that the server can use. The version has no `htmlContent`, or it has readable text in an encrypted workspace. For these versions, make the text in the client and send it in `htmlContent`. In an encrypted workspace, encrypt the text first.

| Condition                                             | Response                           |
| ----------------------------------------------------- | ---------------------------------- |
| The member cannot edit the page                       | `403 PAGE_READ_ONLY`               |
| No `expectedRevision`                                 | `428 REVISION_REQUIRED`            |
| `expectedRevision` is different from the stored one   | `409 CONTENT_CHANGED`              |
| `htmlContent` is necessary and the request has none   | `409 RESTORE_IN_BROWSER`           |
| The page is `SYNCED`                                  | `409 RESTORE_IN_BROWSER`           |
| The request has `htmlContent` and it is not necessary | `400 RESTORE_BODY_NOT_ALLOWED`     |
| The form of `htmlContent` is wrong for the workspace  | `400 CONTENT_FORM_MISMATCH`        |
| Encrypted text in a workspace with no encryption      | `422 VERSION_UNREADABLE`           |
| The page is a canvas                                  | `422 CANVAS_RESTORE_NOT_SUPPORTED` |

When the server refuses a restore, it changes no page and makes no version.

This rule changes the API. A client that sends no `expectedRevision` cannot restore a version.

### State of a version

`GET .../versions/:versionId/yjs-state` returns `state` (base64) for a version with no `htmlContent`. The member must be able to edit the page. The server removes its own encryption. The response has the header `Cache-Control: no-store`.

| Condition                  | Response                       |
| -------------------------- | ------------------------------ |
| The version has saved text | `409 VERSION_HAS_SAVED_TEXT`   |
| The version has no state   | `404 VERSION_STATE_NOT_FOUND`  |
| The server cannot read it  | `422 VERSION_STATE_UNREADABLE` |

---

## Permissions (`/organizations/:orgId/pages/:pageId/permissions`)

| Method | Path                                       | Auth   | Description           |
| ------ | ------------------------------------------ | ------ | --------------------- |
| GET    | `.../permissions`                          | Member | List page permissions |
| POST   | `.../permissions`                          | Member | Grant permission      |
| PATCH  | `.../permissions/:permissionId`            | Member | Update permission     |
| DELETE | `.../permissions/:permissionId`            | Member | Revoke permission     |
| POST   | `.../permissions/share-link`               | Member | Create share link     |
| GET    | `.../permissions/share-links`              | Member | List share links      |
| DELETE | `.../permissions/share-link/:permissionId` | Member | Delete share link     |

---

## Comments (`/organizations/:orgId/pages/:pageId/comments`)

| Method | Path                              | Auth   | Description       |
| ------ | --------------------------------- | ------ | ----------------- |
| GET    | `.../comments`                    | Member | Get page comments |
| GET    | `.../comments/count`              | Member | Get comment count |
| POST   | `.../comments`                    | Member | Create comment    |
| PATCH  | `.../comments/:commentId`         | Member | Update comment    |
| DELETE | `.../comments/:commentId`         | Member | Delete comment    |
| POST   | `.../comments/:commentId/resolve` | Member | Resolve/unresolve |

---

## Mentions (`/organizations/:orgId/mentions`)

| Method | Path                        | Auth   | Description               |
| ------ | --------------------------- | ------ | ------------------------- |
| GET    | `.../mentions/users/search` | Member | Search users for @mention |
| GET    | `.../mentions`              | Member | Get user's mentions       |

---

## Notifications (`/notifications`)

| Method | Path                                  | Auth | Description         |
| ------ | ------------------------------------- | ---- | ------------------- |
| GET    | `/notifications`                      | Yes  | Get notifications   |
| GET    | `/notifications/unread-count`         | Yes  | Get unread count    |
| GET    | `/notifications/preferences`          | Yes  | Get preferences     |
| PATCH  | `/notifications/preferences`          | Yes  | Update preferences  |
| GET    | `/notifications/:notificationId`      | Yes  | Get notification    |
| PATCH  | `/notifications/:notificationId/read` | Yes  | Mark as read        |
| PATCH  | `/notifications/read-all`             | Yes  | Mark all as read    |
| DELETE | `/notifications/:notificationId`      | Yes  | Delete notification |

---

## Search (`/organizations/:orgId/search`)

| Method | Path                | Auth   | Description  |
| ------ | ------------------- | ------ | ------------ |
| GET    | `.../search?q=term` | Member | Search pages |

**Query parameters:** `q` (required), `limit`, `offset`, `dateFrom`, `dateTo`, `createdById`, `facets`

Uses Meilisearch when available, falls back to PostgreSQL full-text search.

---

## Databases (`/organizations/:orgId/databases`)

| Method | Path                        | Auth   | Description     |
| ------ | --------------------------- | ------ | --------------- |
| POST   | `.../databases`             | Member | Create database |
| GET    | `.../databases`             | Member | List databases  |
| GET    | `.../databases/:databaseId` | Member | Get database    |
| PATCH  | `.../databases/:databaseId` | Member | Update database |
| DELETE | `.../databases/:databaseId` | Member | Delete database |

### Properties

| Method | Path                                               | Auth   | Description        |
| ------ | -------------------------------------------------- | ------ | ------------------ |
| POST   | `.../databases/:databaseId/properties`             | Member | Create property    |
| PATCH  | `.../databases/:databaseId/properties/:propertyId` | Member | Update property    |
| DELETE | `.../databases/:databaseId/properties/:propertyId` | Member | Delete property    |
| POST   | `.../databases/:databaseId/properties/reorder`     | Member | Reorder properties |

### Rows

| Method | Path                                         | Auth   | Description      |
| ------ | -------------------------------------------- | ------ | ---------------- |
| POST   | `.../databases/:databaseId/rows`             | Member | Create row       |
| PATCH  | `.../databases/:databaseId/rows`             | Member | Bulk update rows |
| PATCH  | `.../databases/:databaseId/rows/:rowId`      | Member | Update row       |
| DELETE | `.../databases/:databaseId/rows/:rowId`      | Member | Delete row       |
| POST   | `.../databases/:databaseId/rows/reorder`     | Member | Reorder rows     |
| POST   | `.../databases/:databaseId/rows/bulk-delete` | Member | Bulk delete rows |

`PATCH .../databases/:databaseId/rows` changes the cells of more than one row in one request. Send `{ "rows": [{ "rowId": "...", "cells": { ... } }] }` with 1 to 200 items. Each `rowId` can occur only one time. The server merges the new cells into the cells of each row.

The server saves all rows in one transaction. If one row fails, the server saves no row. A `rowId` that is not in the database returns `404 ROW_NOT_FOUND`. An empty list, a list with more than 200 items or a duplicate `rowId` returns `400 VALIDATION_ERROR`. The response contains the saved rows in the request order.

`POST .../databases/:databaseId/rows` takes an optional `id` in the body and an optional `Idempotency-Key` header. The web app sends both for a row that it added offline. A second request with the same key returns the first response and creates no second row. An `id` that another row uses returns `409 ROW_ID_TAKEN`.

`PATCH .../databases/:databaseId/rows/:rowId` takes optional `baseVersion` and `baseCells` fields. Send both or neither. They are the row version and the cell values before an offline edit. The new values always replace the server values. The response contains `conflicts`, a list of the server values that the edit replaced.

### Views

| Method | Path                                      | Auth   | Description   |
| ------ | ----------------------------------------- | ------ | ------------- |
| POST   | `.../databases/:databaseId/views`         | Member | Create view   |
| PATCH  | `.../databases/:databaseId/views/:viewId` | Member | Update view   |
| DELETE | `.../databases/:databaseId/views/:viewId` | Member | Delete view   |
| POST   | `.../databases/:databaseId/views/reorder` | Member | Reorder views |

---

## Templates (`/organizations/:orgId/templates`)

| Method | Path                            | Auth   | Description               |
| ------ | ------------------------------- | ------ | ------------------------- |
| POST   | `.../templates`                 | Member | Create template           |
| POST   | `.../templates/from-page`       | Member | Create from existing page |
| GET    | `.../templates`                 | Member | List templates            |
| GET    | `.../templates/:templateId`     | Member | Get template              |
| PATCH  | `.../templates/:templateId`     | Member | Update template           |
| DELETE | `.../templates/:templateId`     | Member | Delete template           |
| POST   | `.../templates/:templateId/use` | Member | Create page from template |
| POST   | `.../templates/import/notion`   | Member | Import a Notion export    |

A template that you create from a page contains the `htmlContent` and the `yjsState` of that page. A page that you create from the template contains both. The server does not create a template from a page in the trash (`400 PAGE_IN_TRASH`).

A template can have `htmlContent` from before you changed the encryption of the workspace. A page from such a template gets only the `yjsState`.

`POST .../templates/import/notion` imports a Notion export zip as templates. Send the zip as a multipart field named `file`, at most 25 MB. Send an `Idempotency-Key` header with 8 to 128 letters, digits, `-` or `_`. A second request with the same key and the same zip returns the first response and creates no templates. The same key with a different zip returns `422 IDEMPOTENCY_KEY_REUSED`. A request while the first one runs returns `409 IMPORT_IN_PROGRESS`. Other errors: `400 NOT_A_ZIP`, `400 ZIP_UNSAFE_PATH`, `413 ZIP_TOO_LARGE`, `413 ZIP_TOO_MANY_FILES`, `422 NO_PAGES` and `403 ENCRYPTED_ORG`.

---

## Files (`/organizations/:orgId/files`)

| Method | Path                         | Auth   | Description             |
| ------ | ---------------------------- | ------ | ----------------------- |
| POST   | `.../files`                  | Member | Upload file (multipart) |
| GET    | `.../files`                  | Member | List files              |
| GET    | `.../files/:fileId`          | Member | Get file metadata       |
| GET    | `.../files/:fileId/download` | Member | Download file           |
| DELETE | `.../files/:fileId`          | Member | Delete file             |

`POST .../files` takes an optional `Idempotency-Key` header with 8 to 128 letters, digits, `-` or `_`. The web app sends it for an image that it added offline. A second request with the same key and the same file returns the first response and stores no second file. The same key with a different file returns `422 IDEMPOTENCY_KEY_REUSED`. A request while the first one runs returns `409 FILE_UPLOAD_IN_PROGRESS`. A key with other characters returns `400 INVALID_IDEMPOTENCY_KEY`.

---

## Backups

### Organisation Backups (`/organizations/:orgId/backups`)

| Method | Path                             | Auth   | Description     |
| ------ | -------------------------------- | ------ | --------------- |
| GET    | `.../backups`                    | Member | List backups    |
| POST   | `.../backups`                    | Member | Create backup   |
| GET    | `.../backups/:backupId`          | Member | Get backup      |
| GET    | `.../backups/:backupId/download` | Member | Download backup |
| DELETE | `.../backups/:backupId`          | Member | Delete backup   |
| POST   | `.../backups/:backupId/restore`  | Member | Restore backup  |

**Create backup body:**

```json
{ "encrypt": false, "password": "optional-min-8-chars" }
```

**Restore backup body:**

```json
{ "password": "required-if-encrypted" }
```

### Admin Backups (`/admin/backups`) — Super Admin

| Method | Path                                       | Description                |
| ------ | ------------------------------------------ | -------------------------- |
| GET    | `/admin/backups/settings`                  | Get backup settings        |
| GET    | `/admin/backups/pg-dump-check`             | Check pg_dump availability |
| GET    | `/admin/backups`                           | List all backups           |
| POST   | `/admin/backups/system`                    | Create system backup       |
| GET    | `/admin/backups/system/:backupId`          | Get system backup          |
| GET    | `/admin/backups/system/:backupId/download` | Download system backup     |
| DELETE | `/admin/backups/system/:backupId`          | Delete system backup       |
| POST   | `/admin/backups/system/:backupId/restore`  | Restore system backup      |

---

## API Tokens (`/api-tokens`)

| Method | Path                   | Auth | Description      |
| ------ | ---------------------- | ---- | ---------------- |
| POST   | `/api-tokens`          | Yes  | Create API token |
| GET    | `/api-tokens`          | Yes  | List tokens      |
| DELETE | `/api-tokens/:tokenId` | Yes  | Revoke token     |

---

## Webhooks (`/organizations/:orgId/webhooks`)

| Method | Path                                 | Auth   | Description        |
| ------ | ------------------------------------ | ------ | ------------------ |
| GET    | `.../webhooks`                       | Member | List webhooks      |
| POST   | `.../webhooks`                       | Member | Create webhook     |
| GET    | `.../webhooks/:webhookId`            | Member | Get webhook        |
| PUT    | `.../webhooks/:webhookId`            | Member | Update webhook     |
| DELETE | `.../webhooks/:webhookId`            | Member | Delete webhook     |
| POST   | `.../webhooks/:webhookId/test`       | Member | Send test event    |
| GET    | `.../webhooks/:webhookId/deliveries` | Member | List delivery logs |

Webhook payloads are signed with HMAC-SHA256 via the `X-Webhook-Signature` header. Failed deliveries are retried automatically.

---

## AI

### Writing (`/organizations/:orgId/ai/write`)

| Method | Path           | Auth   | Description                                       |
| ------ | -------------- | ------ | ------------------------------------------------- |
| POST   | `.../ai/write` | Member | AI writing (generate, expand, summarise, improve) |

### Translation (`/organizations/:orgId/ai/translate`)

| Method | Path               | Auth   | Description                   |
| ------ | ------------------ | ------ | ----------------------------- |
| POST   | `.../ai/translate` | Member | Translate text (31 languages) |

AI features require both system-level and organisation-level AI to be enabled.

---

## Admin (`/admin`) — Super Admin

### Statistics & Health

| Method | Path            | Description       |
| ------ | --------------- | ----------------- |
| GET    | `/admin/stats`  | System statistics |
| GET    | `/admin/health` | System health     |

### User Management

| Method | Path                           | Description                        |
| ------ | ------------------------------ | ---------------------------------- |
| GET    | `/admin/users`                 | List users (paginated, searchable) |
| GET    | `/admin/users/:userId`         | Get user details                   |
| PATCH  | `/admin/users/:userId`         | Update user                        |
| DELETE | `/admin/users/:userId`         | Soft delete user                   |
| POST   | `/admin/users/:userId/restore` | Restore user                       |

### Organisation Management

| Method | Path                                  | Description              |
| ------ | ------------------------------------- | ------------------------ |
| GET    | `/admin/organizations`                | List organisations       |
| GET    | `/admin/organizations/:orgId`         | Get organisation         |
| PATCH  | `/admin/organizations/:orgId`         | Update organisation      |
| DELETE | `/admin/organizations/:orgId`         | Soft delete organisation |
| POST   | `/admin/organizations/:orgId/restore` | Restore organisation     |

### System Settings

| Method | Path              | Description            |
| ------ | ----------------- | ---------------------- |
| GET    | `/admin/settings` | Get system settings    |
| PATCH  | `/admin/settings` | Update system settings |

### AI

| Method | Path             | Description        |
| ------ | ---------------- | ------------------ |
| POST   | `/admin/ai/test` | Test AI connection |

### Storage

| Method | Path                     | Description               |
| ------ | ------------------------ | ------------------------- |
| GET    | `/admin/storage/info`    | Get storage info          |
| POST   | `/admin/storage/test`    | Test storage connection   |
| POST   | `/admin/storage/migrate` | Migrate storage providers |

### Audit Logs

| Method | Path                        | Description                  |
| ------ | --------------------------- | ---------------------------- |
| GET    | `/admin/audit-logs`         | List audit logs (filterable) |
| GET    | `/admin/audit-logs/actions` | Get distinct action types    |

### Search Admin

| Method | Path                           | Description                 |
| ------ | ------------------------------ | --------------------------- |
| POST   | `/admin/search/reindex`        | Trigger Meilisearch reindex |
| GET    | `/admin/search/reindex/status` | Get reindex status          |

---

## GDPR (`/gdpr`)

| Method | Path                         | Auth | Description                     |
| ------ | ---------------------------- | ---- | ------------------------------- |
| POST   | `/gdpr/export`               | Yes  | Request data export             |
| GET    | `/gdpr/exports`              | Yes  | List exports                    |
| GET    | `/gdpr/exports/:id`          | Yes  | Get export                      |
| GET    | `/gdpr/exports/:id/download` | Yes  | Download export                 |
| GET    | `/gdpr/deletion-status`      | Yes  | Check deletion status           |
| POST   | `/gdpr/delete-account`       | Yes  | Request deletion (30-day grace) |
| POST   | `/gdpr/cancel-deletion`      | Yes  | Cancel pending deletion         |

---

## WebSocket — Collaboration

| Protocol  | Path                            | Auth | Description                |
| --------- | ------------------------------- | ---- | -------------------------- |
| WebSocket | `/collaboration/:orgId/:pageId` | Yes  | Page sync (Hocuspocus/Yjs) |

The client sends a WebSocket token or a session token in its messages. The server also accepts the session cookie of the upgrade request.

The server accepts the upgrade request only from these origins:

- An origin in `CORS_ORIGIN`.
- The origin of `APP_URL` or `FRONTEND_URL`.
- The host that the request is for.

A request with no `Origin` header is also accepted. All other requests get the status `403`.

The path does not give access. The document name in the messages is `orgId/pageId/yjsLineage`. The server examines this name before it reads the page. The server gives no answer to a name of two parts, `orgId/pageId`, which older web apps send. A member with only the right to view a page can read it, but cannot change it.

The server refuses the document with one of these reasons:

| Reason             | Condition                                            |
| ------------------ | ---------------------------------------------------- |
| `page-not-synced`  | `syncState` of the page is not `SYNCED`.             |
| `update-or-reload` | The name has a lineage that is not that of the page. |

---

## Rate Limiting

All endpoints are rate-limited. Limits vary by endpoint type:

- **Auth endpoints** (login, register): stricter limits
- **General API**: standard limits
- **File uploads**: size-based limits

Rate limit headers are included in responses:

- `X-RateLimit-Limit`
- `X-RateLimit-Remaining`
- `X-RateLimit-Reset`

---

Developed by [Akaal Creatives](https://www.akaalcreatives.com)
