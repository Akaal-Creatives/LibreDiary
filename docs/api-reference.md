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

In an encrypted workspace, these two endpoints return `404 PAGE_NOT_FOUND`. This also applies to pages and share links that a member made before the workspace used encryption.

---

## Encrypted workspaces

An encrypted workspace is a workspace with end-to-end encryption. The browser encrypts the page content. The server keeps only the encrypted text, which is an envelope. The server refuses each request that sends readable page content to an encrypted workspace, or that reads readable content from it.

| Request                                                                               | Answer in an encrypted workspace     |
| ------------------------------------------------------------------------------------- | ------------------------------------ |
| `PATCH .../pages/:pageId` with `htmlContent` that is not an envelope                  | `422 CONTENT_NOT_ENCRYPTED`          |
| `POST .../pages/:pageId/permissions/share-link`                                       | `403 SHARE_LINKS_DISABLED_ENCRYPTED` |
| `GET /public/pages/:slug` and `GET /public/pages/share/:token`                        | `404 PAGE_NOT_FOUND`                 |
| `POST .../ai/write` and `POST .../ai/translate`                                       | `403 AI_DISABLED_ENCRYPTED`          |
| `GET` and `POST .../pages/:pageId/markdown`, `POST .../pages/:pageId/markdown/import` | `403 ENCRYPTED_ORG`                  |
| `POST .../backups/:backupId/restore` with page content that is not an envelope        | `422 CONTENT_NOT_ENCRYPTED`          |

The server accepts an empty `htmlContent` and a `null` `htmlContent`. An envelope is base64 text. Its first byte is the version `1`, then the 12-byte IV, then the ciphertext.

A backup restore into an encrypted workspace sets `isPublic` to `false` on each restored page.

When an admin enables encryption, the server removes the readable copy (`plainContent`) of each page in the workspace. The server also removes the pages of the workspace from the search index. If the search index cannot remove them, the request fails with `503 SEARCH_INDEX_UNAVAILABLE` and the workspace stays plain.

The admin search reindex does not add pages of an encrypted workspace. It removes them from the search index first. If the search index cannot remove them, the reindex fails with `503 SEARCH_INDEX_UNAVAILABLE` and adds no pages.

### Encryption keys and key shares

Each member has one or two key pairs. The browser makes the keys. The server keeps the public keys, and it keeps the private keys in encrypted form only.

- The **classical key** is an X25519 key pair. Each member with a passphrase has one.
- The **hybrid key** is an X-Wing key pair. X-Wing uses X25519 and ML-KEM-768 together. A member who has only a classical key adds the hybrid key later.

A **key share** is the workspace key, encrypted for one member. It has one of these forms:

| Field               | Version 1 (classical)           | Version 2 (hybrid)                                |
| ------------------- | ------------------------------- | ------------------------------------------------- |
| `version`           | `1`                             | `2`                                               |
| `encryptedKey`      | The X25519 box                  | 60 bytes: the IV (12), the ciphertext and the tag |
| `nonce`             | The nonce of the box            | An empty string                                   |
| `sharedByPublicKey` | The classical key of the sender | An empty string                                   |
| `kemCiphertext`     | `null`                          | 1,120 bytes: the X-Wing ciphertext                |

All values are standard base64 with padding. HKDF-SHA-256 makes the AES-256-GCM key of a version 2 share from the X-Wing shared secret. The `info` value is `librediary-wks-v2`, then the context. The additional data is the context. The context has these parts, in this order:

1. The workspace ID, with its length in front as a 32-bit big-endian number
2. The user ID of the member who gets the share, with its length in front
3. The SHA-256 value of the hybrid public key of that member

| Method | Path                                             | Auth   | Description                                 |
| ------ | ------------------------------------------------ | ------ | ------------------------------------------- |
| POST   | `/encryption/setup`                              | Yes    | Store the first keys of the user            |
| GET    | `/encryption/status`                             | Yes    | Get the public data of the user's keys      |
| GET    | `/encryption/data`                               | Yes    | Get the encrypted keys of the user          |
| POST   | `/encryption/pq-keys`                            | Yes    | Add the hybrid key                          |
| GET    | `/encryption/workspace/:orgId/key-share`         | Member | Get the member's own key share              |
| POST   | `/encryption/workspace/:orgId/key-share/upgrade` | Member | Replace the member's own version 1 share    |
| POST   | `/encryption/workspace/:orgId/key-share/confirm` | Member | Delete the kept copy of the version 1 share |
| GET    | `/encryption/workspace/:orgId/key-shares`        | Admin  | List the key shares of the current members  |
| POST   | `/encryption/workspace/:orgId/key-shares`        | Admin  | Give a member a key share                   |
| GET    | `/encryption/workspace/:orgId/pending-members`   | Admin  | List the members who have no key share      |

#### Status and data

The status response and the data response have these fields:

| Field                   | In     | Description                                                              |
| ----------------------- | ------ | ------------------------------------------------------------------------ |
| `keyVersion`            | Both   | `2` if the user has a hybrid key, or `1`                                 |
| `pqPublicKey`           | Both   | The hybrid public key, or `null`                                         |
| `encryptedPqPrivateKey` | Data   | The hybrid private key, encrypted with the master key, or `null`         |
| `minClientVersion`      | Status | The lowest client version that can use all key formats. At present, `2`. |

`minClientVersion` is a number for key formats. It is not a release number. The status response always has it, also for a user with no keys. A client with a lower number must tell the user to update the app.

Send the number of the client as `GET /encryption/data?clientVersion=2`. Without this parameter, the server uses `1`. If the user has a key share that this client cannot open, the server returns `409 CLIENT_TOO_OLD`. A value that is not a whole number above zero returns `400 VALIDATION_ERROR`.

#### Add the hybrid key

`POST /encryption/setup` takes `pqPublicKey` and `encryptedPqPrivateKey`. Send the two fields together, or send neither.

A user who already has a classical key sends `POST /encryption/pq-keys`:

| Field                   | Type   | Description                                                     |
| ----------------------- | ------ | --------------------------------------------------------------- |
| `pqPublicKey`           | string | The hybrid public key, 1,216 bytes                              |
| `encryptedPqPrivateKey` | string | The hybrid private key, encrypted with the master key, 40 bytes |
| `keySalt`               | string | The `keySalt` from which the client made that master key        |

The server returns `201`. It adds the hybrid key one time and never replaces a key.

| Condition                                                | Answer                      |
| -------------------------------------------------------- | --------------------------- |
| A field is missing, unknown or has a different size      | `400 VALIDATION_ERROR`      |
| The user has no encryption keys                          | `400 ENCRYPTION_NOT_SET_UP` |
| The user already has a hybrid key                        | `409 HYBRID_KEY_EXISTS`     |
| `keySalt` is not the stored salt: the passphrase changed | `409 PASSPHRASE_CHANGED`    |

After `409 HYBRID_KEY_EXISTS`, delete the new key pair. Read the stored key with `GET /encryption/data`.

#### Give a member a key share

`POST .../key-shares` takes `targetUserId` and the fields of one version. For version 1, the fields are `encryptedKey`, `nonce` and `sharedByPublicKey`. For version 2, the fields are `version`, `encryptedKey`, `kemCiphertext` and `recipientKeyHash`. The field `recipientKeyHash` is the SHA-256 value of the hybrid public key that the client used.

`POST .../enable` takes the same fields for the share of the caller, without `targetUserId`.

The column "Request" shows which of the two requests can return the answer:

| Condition                                                             | Request      | Answer                          |
| --------------------------------------------------------------------- | ------------ | ------------------------------- |
| The share is version 1 and the member has a hybrid key                | Both         | `409 KEY_SHARE_VERSION_TOO_OLD` |
| `recipientKeyHash` is not for the stored key, or there is no such key | Both         | `409 RECIPIENT_KEY_MISMATCH`    |
| The member already has a key share                                    | `key-shares` | `409 KEY_SHARE_EXISTS`          |
| `sharedByPublicKey` is not the key of the caller                      | `key-shares` | `400 SENDER_KEY_MISMATCH`       |
| The caller has no encryption keys                                     | `key-shares` | `400 SENDER_KEY_MISMATCH`       |
| The share is version 1 and the key does not have the number 1         | `key-shares` | `409 HYBRID_KEY_REQUIRED`       |

Each entry of `GET .../key-shares` has the `version` of the share. A member with version 1 must unlock the workspace one time in a current client. Each entry of `GET .../pending-members` has `pqPublicKey`, or `null` if the member has no hybrid key.

#### Upgrade the member's own share

A member who has a hybrid key replaces their own version 1 share. The request has no user ID, and it changes only the share of the caller. The workspace key stays the same. The request also works after encryption stops, if the server keeps the key shares.

`POST .../key-share/upgrade` has this body:

| Field                 | Type   | Description                                            |
| --------------------- | ------ | ------------------------------------------------------ |
| `currentEncryptedKey` | string | The `encryptedKey` of the share that the client opened |
| `version`             | number | `2`                                                    |
| `encryptedKey`        | string | The `encryptedKey` of the new version 2 share          |
| `kemCiphertext`       | string | The `kemCiphertext` of the new share                   |
| `recipientKeyHash`    | string | The SHA-256 value of the member's hybrid public key    |

The server keeps a copy of the replaced version 1 share. `GET .../key-share` returns this copy in `previousShare`, with `encryptedKey`, `nonce` and `sharedByPublicKey`. If there is no copy, `previousShare` is `null`. If the new share does not open, use the copy. You can then send a new upgrade, with the `encryptedKey` of the damaged share in `currentEncryptedKey`.

When the new share opens, send `POST .../key-share/confirm` with its `encryptedKey`. The server then deletes the copy. You can send this request again.

| Condition                                                  | Answer                           |
| ---------------------------------------------------------- | -------------------------------- |
| A field is missing, unknown or has a different size        | `400 VALIDATION_ERROR`           |
| The member has no key share                                | `404 KEY_SHARE_NOT_FOUND`        |
| The stored share is a different one                        | `409 KEY_SHARE_CHANGED`          |
| The share is version 2 and there is no copy                | `409 KEY_SHARE_ALREADY_UPGRADED` |
| `recipientKeyHash` is not for the stored key of the member | `409 RECIPIENT_KEY_MISMATCH`     |

After each `409`, read the key share again.

The server also deletes the copy when it deletes the share, and when the member leaves the workspace.

### Number of the workspace key

An encrypted workspace can get a new key. Each key has a number. The first key has the number 1, and each new key has the next number. Only the start of the upgrade to content format 2 makes a new key. If the workspace has no such upgrade, the number is 1.

The server cannot see which key encrypted the content. Thus the client sends the number of the key in `keyEpoch`. If a request has no `keyEpoch`, the server uses the number 1.

| Request                                                      | `keyEpoch` tells which key encrypted |
| ------------------------------------------------------------ | ------------------------------------ |
| `PATCH .../pages/:pageId` with `htmlContent`                 | `htmlContent`                        |
| `POST .../pages/:pageId/device-copies`                       | `payload`                            |
| `POST .../pages/:pageId/adoption` with `htmlContent`         | `htmlContent`                        |
| `POST .../versions/:versionId/restore` with `htmlContent`    | `htmlContent`                        |
| `POST .../templates/:templateId/use` with `sealedState`      | `sealedState`                        |
| `POST .../files` with `encrypted` set to `true` (form field) | The file                             |
| `POST .../key-shares`                                        | Nothing. It is the key in the share  |

If the number is not the number of the present key, the server saves nothing. It returns `409 KEY_EPOCH_OUTDATED`, and `details.keyEpoch` contains the present number. Get your key share again with `GET .../key-share`. Encrypt the content with the new key. Then send the request again.

A restore without `htmlContent` uses the saved text of the version. If that text has an older key and no upgrade is running, the server returns the same error.

A workspace that is not encrypted ignores `keyEpoch`.

The server keeps the number with the content:

- Pages, versions and templates have `htmlKeyEpoch` for the saved text, and `yjsKeyEpoch` for an envelope document.
- Files, key shares and saved copies have `keyEpoch`.
- The answer of `GET .../versions/:versionId/yjs-state` has `yjsKeyEpoch` if the state is an envelope document.
- The content of an encrypted saved copy has `keyEpoch`. The same applies to an encrypted incoming copy, in the list and in the answer to a claim.

Decrypt each item with the key that has the number of the item. If an item has no number, use the key with the number 1.

`GET .../key-share` returns the share of the present key. To get your share of an older key, send its number:

```
GET /api/v1/encryption/workspace/:orgId/key-share?keyEpoch=1
```

You can read only your own shares. The same access rules and limits apply as without the number.

| Condition                                                | Answer                    |
| -------------------------------------------------------- | ------------------------- |
| `keyEpoch` is not a whole number from 1 to 2147483647    | `400 VALIDATION_ERROR`    |
| You have no share of that key, or no key has that number | `404 KEY_SHARE_NOT_FOUND` |

The content of a file is not JSON. Thus the number of its key is in the header `X-Key-Epoch`. `GET .../files/:fileId/download` always sends this header. `GET /uploads/...` sends it only if the number is not 1, and only to a member of the workspace. If there is no header, the number is 1.

An upload with an `Idempotency-Key` can succeed while the client does not get the answer. If the workspace gets a new key after that, send the same request again with the same `Idempotency-Key` and the old number. The server returns the first answer and does not save a second file. If the server did not save the file, it returns `409 KEY_EPOCH_OUTDATED`.

### Upgrade to content format 2

In content format 2, the server stores the live copy of a page only as entries that a browser encrypted. The upgrade changes an encrypted workspace from format 1 to format 2. The browser of an owner or an admin does the work, because the server has no keys.

The upgrade is not complete. Use it on a test server only. The server setting `E2EE_UPGRADE_ENABLED` controls the routes. The default is `false`. When it is `false`, each route returns `409 UPGRADE_OFF`. Only the words `true` and `false` are valid. After a change, restart the server. After an upgrade starts, the server cannot go back to an older release.

| Method | Path                                                          | Auth  | Description                             |
| ------ | ------------------------------------------------------------- | ----- | --------------------------------------- |
| GET    | `/encryption/workspace/:orgId/upgrade`                        | Admin | Get the state of the upgrade            |
| POST   | `/encryption/workspace/:orgId/upgrade/start`                  | Admin | Start the upgrade                       |
| GET    | `/encryption/workspace/:orgId/upgrade/items`                  | Admin | List the items that are not converted   |
| GET    | `/encryption/workspace/:orgId/upgrade/items/:kind/:itemId`    | Admin | Get one item                            |
| PUT    | `/encryption/workspace/:orgId/upgrade/items/:kind/:itemId`    | Admin | Store the converted item                |
| GET    | `/encryption/workspace/:orgId/upgrade/files/:fileId`          | Admin | Get the content of one file             |
| PUT    | `/encryption/workspace/:orgId/upgrade/files/:fileId`          | Admin | Store the encrypted content of the file |
| DELETE | `/encryption/workspace/:orgId/upgrade/items/:kind/:itemId`    | Admin | Delete a copy that does not convert     |
| PUT    | `/encryption/workspace/:orgId/upgrade/unopened/:kind/:itemId` | Admin | Confirm that an item stays as it is     |
| POST   | `/encryption/workspace/:orgId/upgrade/finish`                 | Admin | Finish the upgrade                      |

API tokens cannot use these routes.

`GET .../upgrade` returns these fields. The response has the header `Cache-Control: no-store`.

| Field          | Description                                                                                |
| -------------- | ------------------------------------------------------------------------------------------ |
| `status`       | `not-started`, `running` or `finished`                                                     |
| `startedAt`    | The time of the start, or `null`                                                           |
| `finishedAt`   | The time of the finish, or `null`                                                          |
| `keyEpoch`     | The number of the present key                                                              |
| `holders`      | Before the start: the members who have a share of the present key                          |
| `remaining`    | During the upgrade: the number of items that are not converted. If not, `null`             |
| `unopened`     | The items that an admin confirmed. Each one has `kind`, `itemId`, `reason` and `createdAt` |
| `lockedOldKey` | The old key, encrypted with the present key, or `null`                                     |

Each entry of `holders` has `userId`, `name`, `email` and `pqPublicKey`. If the member has no hybrid key, `pqPublicKey` is `null`.

`remaining` has the kinds `PAGE`, `VERSION`, `TEMPLATE`, `SAVED_COPY` and `FILE`. Each kind has two numbers. `exposed` counts the items that the server can possibly read. `sealed` counts the other items. They have an older key, or they are pages that are not live.

To start the upgrade, make a new workspace key in the browser. Then send this body:

| Field          | Type   | Description                                                                              |
| -------------- | ------ | ---------------------------------------------------------------------------------------- |
| `keyEpoch`     | number | The number of the present key. If it is absent, the server uses `1`                      |
| `shares`       | array  | One version 2 share of the new key for each holder with a hybrid key. Include the caller |
| `waiting`      | array  | The user IDs of the holders with no hybrid key. The admin must accept that they wait     |
| `lockedOldKey` | string | The present key, encrypted with the new key. It has 61 bytes: version, IV, key and tag   |

Each entry of `shares` has `userId`, `encryptedKey`, `kemCiphertext` and `recipientKeyHash`.

The server makes all these changes in one step, or it makes no change:

1. It gives the workspace the next key number and content format 2.
2. It keeps the old key shares of the members as shares of an older key. When a member leaves, the server deletes that share. Members read them with `GET .../key-share?keyEpoch=N`.
3. It stores the new shares.

Then it closes the live pages with the reason `update-or-reload`. It still stores the edits that it has in memory. The response is `201` with the new `keyEpoch`.

A member in `waiting` cannot open the workspace. This member must unlock the workspace one time in a current app. Then an owner or an admin gives the member a new share.

| Condition                                                     | Answer                        |
| ------------------------------------------------------------- | ----------------------------- |
| The setting is `false`                                        | `409 UPGRADE_OFF`             |
| The workspace is not encrypted                                | `400 NOT_ENCRYPTED`           |
| The upgrade started before                                    | `409 UPGRADE_ALREADY_STARTED` |
| `keyEpoch` is not the present number                          | `409 KEY_EPOCH_OUTDATED`      |
| The caller has no share of the present key                    | `409 WORKSPACE_KEY_NOT_HELD`  |
| `shares` or `waiting` does not agree with the present holders | `409 UPGRADE_MEMBERS_CHANGED` |
| A share is not for the stored key of the member               | `409 RECIPIENT_KEY_MISMATCH`  |
| A field is missing, unknown or has a different size           | `400 VALIDATION_ERROR`        |

The error `UPGRADE_MEMBERS_CHANGED` has `details` with `needShare` and `mustWait`. Each one is a list of user IDs. Read the state again. Then make the shares again.

#### Convert the items

`GET .../upgrade/items?kind=PAGE` returns `items`. Each item has `id` and `exposed`. One answer has 200 items at most. For the next items, send the last `id` in `after`. The list includes pages in the trash, and saved copies that only their sender sees.

`GET .../upgrade/items/:kind/:itemId` returns one item that is not converted. It is available for the kinds `PAGE`, `VERSION`, `TEMPLATE` and `SAVED_COPY`. The role in the workspace gives access, not the rights on a page. The admin must also hold the present key. If not, each route for items, files and the finish returns `409 WORKSPACE_KEY_NOT_HELD`. The app must not show this content to the admin. The response has the header `Cache-Control: no-store`.

| Field             | Description                                                                              |
| ----------------- | ---------------------------------------------------------------------------------------- |
| `digest`          | The SHA-256 value of the item. Send it back with the converted item                      |
| `htmlContent`     | The saved text as stored, or `null`. Its key has the number `htmlKeyEpoch`               |
| `yjsState`        | The state in base64, or `null`. If `yjsFormat` is 1, a browser did not encrypt it        |
| `yjsKeyEpoch`     | The number of the key for a state with `yjsFormat` 2                                     |
| `stateUnreadable` | `true` if the server cannot open the state with its own key. If not, the field is absent |
| `type`            | Pages only: `document` or `canvas`                                                       |
| `syncState`       | Pages only                                                                               |
| `payloadFormat`   | Saved copies only. The content is in `htmlContent` or in `yjsState`                      |

Encrypt each body with the present key. Then send this body with `PUT`:

| Field             | Description                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------------- |
| `digest`          | The `digest` of the item that you read                                                                   |
| `keyEpoch`        | The number of the present key                                                                            |
| `htmlContent`     | The encrypted saved text. Necessary if the item has one                                                  |
| `yjsState`        | An envelope document in base64. For a saved copy, the encrypted state. Necessary if the item has a state |
| `needsChoice`     | `true` if the two bodies of a page that is not live are different                                        |
| `savedTextIsBody` | `true` if the two bodies of a version or a template are different, and the app shows the text            |

If a page has a saved text and no state, make the state from the text. A page becomes `SYNCED`, or `NEEDS_CHOICE` if a member must choose. The server keeps the two bodies in each case. It deletes the old form in the same step. The times of the last edit do not change.

| Condition                                                     | Answer                       |
| ------------------------------------------------------------- | ---------------------------- |
| No upgrade is running                                         | `409 UPGRADE_NOT_RUNNING`    |
| The workspace has no such item                                | `404 ITEM_NOT_FOUND`         |
| The item is already converted                                 | `409 ITEM_ALREADY_CONVERTED` |
| The item changed after you read it                            | `409 ITEM_CHANGED`           |
| `keyEpoch` is not the present number                          | `409 KEY_EPOCH_OUTDATED`     |
| A body is missing or not encrypted, or a field does not apply | `422 ITEM_REFUSED`           |
| The state is larger than the limits for envelope documents    | `413 ITEM_TOO_LARGE`         |
| The server cannot store the last edits of an open page        | `503 PAGE_FLUSH_FAILED`      |

After `ITEM_CHANGED`, read the item again. If you get no answer to a `PUT`, send it again. `ITEM_ALREADY_CONVERTED` then shows that the first request was successful.

#### Convert the files

`GET .../upgrade/items?kind=FILE` lists the files that are not converted. The list does not include the logo of the workspace, because the logo stays readable.

`GET .../upgrade/files/:fileId` returns the stored bytes of one file. The header `X-Key-Epoch` has the number of the key. Some files are not encrypted, so look at the bytes before you decrypt them.

Encrypt the file with the present key. Then send it with `PUT` as `multipart/form-data`. Put the fields before the file:

| Field          | Description                                                  |
| -------------- | ------------------------------------------------------------ |
| `sourceDigest` | The SHA-256 value of the bytes that you read, in hexadecimal |
| `keyEpoch`     | The number of the present key                                |
| `file`         | The encrypted file                                           |

The address of the file does not change. The server stores the new bytes in a different location, and then it deletes the old bytes. If it cannot delete them, the file stays in the list. The server tries again when you get the list.

The conditions of the other items apply. These are the conditions for files only:

| Condition                                           | Answer                     |
| --------------------------------------------------- | -------------------------- |
| The request has no file                             | `400 NO_FILE`              |
| The storage does not have the content of the file   | `404 ITEM_CONTENT_MISSING` |
| `sourceDigest` does not agree with the stored bytes | `409 ITEM_CHANGED`         |
| The file is larger than the limit for uploads       | `413 ITEM_TOO_LARGE`       |
| The file storage failed                             | `503 STORAGE_FAILED`       |

#### Items that do not convert

An item with the value `true` for `exposed` stops the finish. Convert it, or delete the copy that does not convert. If the answer is `413 ITEM_TOO_LARGE`, first increase the limit on the server:

- For a page, a version or a template, increase `E2EE_ENTRY_MAX_BYTES` and `E2EE_DOCUMENT_MAX_BYTES`.
- For a file, increase `STORAGE_MAX_FILE_SIZE`.

If no key opens an item with the value `false` for `exposed`, an admin can confirm it. The item then stays as it is. Send `PUT .../upgrade/unopened/:kind/:itemId` with these fields:

| Field    | Description                                                                                |
| -------- | ------------------------------------------------------------------------------------------ |
| `digest` | The `digest` of the item. For a file, the SHA-256 value of the bytes                       |
| `reason` | `DOES_NOT_OPEN` if no key opens it. `NOT_READABLE` if it opens, but its content is damaged |

If the item changes after that, the confirmation is not valid.

`DELETE .../upgrade/items/:kind/:itemId` deletes a copy. You cannot get it back. Send these values in the query:

| Parameter | Description                                                                                         |
| --------- | --------------------------------------------------------------------------------------------------- |
| `digest`  | The same value as for a confirmation. Omit it only for a file with no content in the storage        |
| `part`    | `text` or `state`. Necessary for the kinds `PAGE`, `VERSION` and `TEMPLATE`, and not for the others |

The server never deletes a page here. It deletes only the saved text or the state of the page. If a version or a template then has no body, the server deletes it.

| Condition                                              | Answer             |
| ------------------------------------------------------ | ------------------ |
| The server can possibly read the item that you confirm | `409 ITEM_EXPOSED` |
| `part` does not agree with the item                    | `422 ITEM_REFUSED` |

#### Finish the upgrade

The finish deletes the key shares of the old key. Before you send the request, do these steps in the browser:

1. Read `lockedOldKey` from `GET .../upgrade`.
2. Decrypt it with the present key.
3. Compare the result with the old key.

Then send `POST .../upgrade/finish` with these fields:

| Field                | Description                                                      |
| -------------------- | ---------------------------------------------------------------- |
| `keyEpoch`           | The number of the present key                                    |
| `lockedOldKeyDigest` | The SHA-256 value of the bytes of `lockedOldKey`, in hexadecimal |

After the finish, `status` is `finished`. The server keeps `lockedOldKey`. A member without a share gets access when an owner or an admin gives the member a new share.

| Condition                                                 | Answer                       |
| --------------------------------------------------------- | ---------------------------- |
| No upgrade is running                                     | `409 UPGRADE_NOT_RUNNING`    |
| An item is not converted and not confirmed                | `409 UPGRADE_ITEMS_LEFT`     |
| `keyEpoch` is not the present number                      | `409 KEY_EPOCH_OUTDATED`     |
| `lockedOldKeyDigest` does not agree with the stored value | `409 OLD_KEY_NOT_CHECKED`    |
| The caller has no share of the present key                | `409 WORKSPACE_KEY_NOT_HELD` |
| The server cannot delete the old bytes of a file          | `503 STORAGE_FAILED`         |

The error `UPGRADE_ITEMS_LEFT` has `details` with the first such item: `kind`, `itemId` and `exposed`.

The audit log records the start, the finish and each deleted copy.

### Recovery with the recovery key (`POST /encryption/recover`)

A user who forgot the passphrase uses the recovery key to set a new passphrase. The browser opens the private key with the recovery key. Then it encrypts the same private key with a key from the new passphrase. It also makes a new recovery key.

The body has these fields:

| Field                        | Type   | Description                                                                                           |
| ---------------------------- | ------ | ----------------------------------------------------------------------------------------------------- |
| `currentRecoveryKeyHash`     | string | SHA-256 value of the current recovery key, in base64                                                  |
| `encryptedPrivateKey`        | string | The same private key, encrypted with the new master key                                               |
| `encryptedPqPrivateKey`      | string | The same hybrid private key, encrypted with the new master key. Required if the user has a hybrid key |
| `keySalt`                    | string | Salt for the new passphrase, in base64                                                                |
| `keyParams`                  | object | `memoryLimit` and `opsLimit` (numbers) for the new passphrase                                         |
| `recoveryEncryptedMasterKey` | object | The new master key, encrypted with the new recovery key                                               |
| `recoverySalt`               | string | Salt for the new recovery key, in base64                                                              |
| `recoveryKeyHash`            | string | SHA-256 value of the new recovery key, in base64                                                      |

The server does not accept `publicKey`, `pqPublicKey` or other fields. The public keys and the workspace key shares of the user stay the same. After the request, the old passphrase and the old recovery key do not open the private keys.

The two private keys always change together. If they did not, the new passphrase could not open the hybrid private key. Thus the server refuses a request without `encryptedPqPrivateKey` for a user who has a hybrid key. A refused request changes nothing, and the recovery key continues to work. After `409`, read `GET /encryption/data` again and make a new request.

| Condition                                                              | Answer                      |
| ---------------------------------------------------------------------- | --------------------------- |
| The body has a missing field or an unknown field                       | `400 VALIDATION_ERROR`      |
| The user has no encryption keys                                        | `400 ENCRYPTION_NOT_SET_UP` |
| `currentRecoveryKeyHash` is not the stored hash                        | `403 RECOVERY_KEY_MISMATCH` |
| The user has a hybrid key, and the body has no `encryptedPqPrivateKey` | `409 HYBRID_KEY_REQUIRED`   |
| The body has `encryptedPqPrivateKey`, and the user has no hybrid key   | `409 HYBRID_KEY_NOT_SET_UP` |
| Too many requests in the time window                                   | `429 RATE_LIMIT_EXCEEDED`   |

The limit for each user is `RATE_LIMIT_E2EE_REKEY_ATTEMPTS` requests in `RATE_LIMIT_E2EE_REKEY_DECAY_SECONDS` seconds. The defaults are `5` and `900`. The `429` answer has the header `Retry-After`. The server writes the audit entry `E2EE_RECOVERY_USED`.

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

The responses of `/auth/register`, `/auth/login`, `/auth/me` and `POST /auth/accept-invite` have the field `e2eeEntryMaxBytes`. The value is `E2EE_ENTRY_MAX_BYTES`, in bytes. Refer to "Content format".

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

The editor of a `SYNCED` page sends the copy with `derived: true`, `yjsLineage` and `htmlContent`. In an encrypted workspace it also sends `keyEpoch`. The request has no other field. It needs no `expectedRevision`, because all editors make the copy from one document. The server saves the copy only when the page is `SYNCED` and `yjsLineage` is equal to the stored value. The server does not add 1 to `contentRevision`.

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
| The workspace uses encryption and the text is not an envelope | `422 CONTENT_NOT_ENCRYPTED`    |
| The workspace uses no encryption and the text is an envelope  | `400 CONTENT_FORM_MISMATCH`    |
| `fromYjs` is `true`                                           | `409 CONTENT_CHANGED`          |

When the server refuses the text, it stores nothing. Keep the text and try again later.

The server does not restore a version of a `SYNCED` page. It returns `409 RESTORE_IN_BROWSER` for each version. In this case, `error.details.syncState` is `SYNCED`. Do not send `htmlContent`. The client must restore the version as an edit in the shared document.

When a client creates a version of a `SYNCED` page, the server stores the open document first. The version then holds the stored state and the copy of `htmlContent`. If the server cannot store the open document, it makes no version. It returns `503 PAGE_FLUSH_FAILED`. A duplicate of a `SYNCED` page also stores the open document first.

A duplicate of a `NEEDS_CHOICE` page stays `NEEDS_CHOICE` and keeps both copies. A duplicate of a `LEGACY` page is `LEGACY`.

#### Source of an incoming copy

A `PATCH` request can contain `source: "quick-capture"`. Quick capture sends it. The server then keeps the copy with the source `quick-capture`. Other writers, such as the MCP server, have the source `external`. If you send the same text again with `source: "quick-capture"`, the copy gets the source `quick-capture`.

When the server keeps a new incoming copy, it sends the stateless message `{"type":"incoming-copy"}` to the members who have the page open. If the server cannot send the message, the write still works.

#### Settle an incoming copy

Each route in this section needs a member who can edit the page. A member who can only view receives `403 PAGE_READ_ONLY`. If the page is not `SYNCED`, the server returns `409 PAGE_NOT_SYNCED`. The responses have the header `Cache-Control: no-store`.

| Method | Path                                               | Description                                 |
| ------ | -------------------------------------------------- | ------------------------------------------- |
| GET    | `.../pages/:pageId/incoming-copies`                | List the incoming copies that wait          |
| POST   | `.../pages/:pageId/incoming-copies/:copyId/claim`  | Take one copy, to apply it to the page      |
| POST   | `.../pages/:pageId/incoming-copies/:copyId/settle` | End the claim, with `applied` or `released` |

The list returns `data.copies`, oldest copy first. Each copy has `id`, `source`, `createdAt`, `htmlContent` and `contentRevision`. In an encrypted workspace, `htmlContent` is an envelope. The list has the copies that nobody holds, the copies that the member holds, and the copies with an old claim.

A claim lasts `INCOMING_COPY_CLAIM_LEASE_SECONDS` seconds. The default is `300`. When two requests claim one copy, only one receives `200`. This is also true for two tabs of one member. The response has `id`, `source` and `htmlContent`. The other member receives `409 INCOMING_COPY_TAKEN` and no text. After the lease ends, any member who can edit can claim the copy again.

The settle request has the body `{ "result": "applied" }` or `{ "result": "released" }`. Only the member who holds the claim can send it. With `applied`, the copy stops waiting. The row stays as a saved copy, and the server deletes nothing. With `released`, the claim ends and the copy waits again. In all other cases, the server returns `409 INCOMING_COPY_TAKEN`.

### Copies from a device

A browser can keep a copy that it held before the page became `SYNCED`. The browser stores the copy on the server before it merges the copy into the page. The route does not change the page.

`POST .../pages/:pageId/device-copies` has this body:

| Field         | Type   | Description                                                                                                 |
| ------------- | ------ | ----------------------------------------------------------------------------------------------------------- |
| `format`      | string | `YJS_PLAIN`, `YJS_CLIENT_ENCRYPTED`, `HTML_PLAIN` or `HTML_ENVELOPE`                                        |
| `payload`     | string | The copy, in base64                                                                                         |
| `contentHash` | string | 64 lowercase hex characters. Optional in a workspace with no encryption. Required in an encrypted workspace |
| `deviceLabel` | string | A name for the device, 1 to 80 characters                                                                   |
| `reason`      | string | Optional. `DEVICE_MERGE` (the default), `OFFLINE_MERGE` or `RESTORE`. The event that makes the copy         |

A member who can read the page can send the request, also a member who can only view it. With the reason `RESTORE`, the member must be able to edit the page. The page must be `SYNCED` and not in the trash. The response shows only the copies of the member.

In a workspace with no encryption, use `YJS_PLAIN` or `HTML_PLAIN`. The server calculates the SHA-256 value of the bytes. If the body has `contentHash`, it must be equal to that value. A `YJS_PLAIN` payload must be a Yjs update.

In an encrypted workspace, use `YJS_CLIENT_ENCRYPTED` or `HTML_ENVELOPE`. The browser seals the copy before it sends the copy. The `contentHash` is a keyed hash that the browser makes. The server cannot read the copy and cannot check the hash.

The response is `201` for a new copy and `200` for a copy that the server has. The response has `data.stored` equal to `true`, `data.contentHash` and, for a copy of the member, `data.id`. If another member sent the same content, `data.id` is not present. One member can keep one copy for each content. The server stores each copy as a `PageContentBackup` with the kind `DEVICE_COPY` and the reason from the body.

| Condition                                                                                    | Response                       |
| -------------------------------------------------------------------------------------------- | ------------------------------ |
| The member cannot read the page                                                              | `403 PAGE_NO_ACCESS`           |
| The reason is `RESTORE` and the member cannot edit the page                                  | `403 PAGE_READ_ONLY`           |
| The page is not `SYNCED`, or is in the trash                                                 | `409 PAGE_NOT_SYNCED`          |
| The payload is not base64, or is not a Yjs update                                            | `400 INVALID_COPY`             |
| `contentHash` is not equal to the calculated value                                           | `400 CONTENT_HASH_MISMATCH`    |
| The workspace uses encryption and `contentHash` is not present                               | `400 CONTENT_HASH_REQUIRED`    |
| The workspace uses encryption and the format is a plain format                               | `422 CONTENT_NOT_ENCRYPTED`    |
| The workspace uses no encryption and the format is a sealed one                              | `400 CONTENT_FORM_MISMATCH`    |
| The copy is larger than `DEVICE_COPY_MAX_BYTES`                                              | `413 DEVICE_COPY_TOO_LARGE`    |
| The member has `DEVICE_COPY_MAX_PER_USER_PAGE` copies                                        | `409 TOO_MANY_DEVICE_COPIES`   |
| The copies of the member in the workspace reach `DEVICE_COPY_MAX_TOTAL_BYTES_PER_USER` bytes | `409 DEVICE_COPY_STORAGE_FULL` |
| In an encrypted workspace, `YJS_CLIENT_ENCRYPTED` bytes are too short, or are readable Yjs   | `422 CONTENT_NOT_ENCRYPTED`    |

The count limit does not stop a repeat of a copy that the server has. The total limit is a soft limit. Two uploads by one member to two different pages at the same time can each pass the check, so the total can be more than the limit by one copy for each upload.

### Saved copies

A saved copy is a copy of a page body that the server keeps before a change replaces the body. The server stores each saved copy as a `PageContentBackup` row. No automatic process removes a saved copy.

Each route in this section needs a member who can read the page. If the page is not in the workspace, the server returns `404 PAGE_NOT_FOUND`. If the page is in the trash, the server returns `400 PAGE_IN_TRASH`. The responses have the header `Cache-Control: no-store`.

| Method | Path                                     | Description                        |
| ------ | ---------------------------------------- | ---------------------------------- |
| GET    | `.../pages/:pageId/saved-copies`         | List the saved copies of the page  |
| GET    | `.../pages/:pageId/saved-copies/:copyId` | Read the content of one saved copy |

The list returns `data.copies`, newest copy first. Each copy has these fields:

| Field           | Type           | Description                                                                 |
| --------------- | -------------- | --------------------------------------------------------------------------- |
| `id`            | string         | The identifier of the copy                                                  |
| `kind`          | string         | `SERVER_HTML`, `SERVER_YJS`, `DEVICE_COPY` or `INCOMING_HTML`               |
| `reason`        | string         | The event that made the copy, for example `ADOPTION`, `CHOICE` or `RESTORE` |
| `payloadFormat` | string         | The stored form of the content                                              |
| `deviceLabel`   | string or null | The name of the device, for a copy from a device                            |
| `createdAt`     | string         | ISO 8601 UTC time                                                           |
| `createdBy`     | object or null | `id` and `name` of the member who made the copy                             |
| `size`          | number         | The size of the stored content, in bytes                                    |

The list does not show an incoming copy that waits for a member. Use the incoming copy routes for these copies. Only the member who sent a copy from a device sees it in the list, if its reason is `DEVICE_MERGE` or `OFFLINE_MERGE`.

The read route returns `data.format` and `data.payload`. The payload is base64. The format is one of these values:

- `HTML_PLAIN`: the page text as HTML.
- `HTML_ENVELOPE`: the page text as an envelope that the browser decrypts.
- `YJS_PLAIN`: a Yjs update.
- `YJS_CLIENT_ENCRYPTED`: a Yjs update that the browser sealed.

The server sends most copies in the stored form. A copy with the stored form `YJS_LDYE` has the server encryption at rest. The server removes this encryption and sends the copy as `YJS_PLAIN`. Only a member who can edit the page receives this copy. A member who can only view receives `403 PAGE_READ_ONLY`.

| Condition                                                                                | Response                           |
| ---------------------------------------------------------------------------------------- | ---------------------------------- |
| The member cannot read the page                                                          | `403 PAGE_NO_ACCESS`               |
| The copy is not a copy of this page, waits for a member, or is not shown                 | `404 SAVED_COPY_NOT_FOUND`         |
| The copy has the form `YJS_LDYE` and the member cannot edit the page                     | `403 PAGE_READ_ONLY`               |
| The server cannot remove its encryption from the copy                                    | `422 SAVED_COPY_UNREADABLE`        |
| The copy has the form `YJS_LDYE` or `YJS_PLAIN`, and the workspace has `contentFormat` 2 | `409 CONTENT_FORMAT_NOT_SUPPORTED` |

The server does not restore a saved copy. The browser restores it as an edit in the shared document of a `SYNCED` page. Before the edit, the browser sends the present page to `POST .../pages/:pageId/device-copies` with the reason `RESTORE`.

A canvas has no text. On a canvas, the browser adds the elements of the copy to the shared document. The browser does not remove an element.

### Saved copies of a workspace (`/organizations/:orgId/saved-copies`)

These routes need a member with the role `OWNER` or `ADMIN`. Another member receives `403 INSUFFICIENT_ROLE`.

| Method | Path                         | Description                                          |
| ------ | ---------------------------- | ---------------------------------------------------- |
| GET    | `.../saved-copies`           | Show the count and the size of all saved copies      |
| DELETE | `.../saved-copies?before=..` | Delete the saved copies that are older than the date |

The GET route returns these fields in `data`:

| Field          | Type   | Description                                                                          |
| -------------- | ------ | ------------------------------------------------------------------------------------ |
| `count`        | number | The number of saved copies in the workspace, with the incoming copies                |
| `totalBytes`   | number | The total size of the stored content of these copies, in bytes                       |
| `waitingPages` | array  | The pages with the state `NEEDS_CHOICE`. Each page has `id`, `title` and `updatedAt` |

A page in the trash is not in `waitingPages`.

The DELETE route needs the query value `before`. This value is an ISO 8601 UTC time. The server deletes each saved copy of the workspace that has a `createdAt` value before this time. The server does not delete an incoming copy that waits for a member. The route returns `data.deleted`, the number of deleted copies. The server writes the event `SAVED_COPIES_DELETED` to the audit log. You cannot undo this delete.

| Condition                                                     | Response           |
| ------------------------------------------------------------- | ------------------ |
| `before` is missing, is not a valid time, or is in the future | `400 INVALID_DATE` |

Only three events delete a saved copy:

1. This DELETE route.
2. The deletion of the page. The server also deletes a page from the trash after the trash period.
3. The deletion of the workspace.

A fourth event is in a workspace that had encryption. When an owner stops the encryption, the server deletes the encrypted copies after the grace period of 7 days. After this period, no member can decrypt these copies.

### Pages with no saved text

A page from a template, from an import or from an old duplicate can have `htmlContent` equal to `null`. Its text is then only in `yjsState`. The web app makes the saved text when a member who can edit opens the page.

`GET .../pages/:pageId/yjs-state` returns `state` (the stored state in base64) and `contentRevision`. The server removes its own encryption from the state. The response has the header `Cache-Control: no-store`.

For a page with `yjsFormat` 2, `state` is the stored bytes with no change, and the response also has `yjsFormat`. The server sends this state when the page has saved text too. Refer to "Content format".

| Condition                                                         | Response                           |
| ----------------------------------------------------------------- | ---------------------------------- |
| The member cannot edit the page                                   | `403 PAGE_READ_ONLY`               |
| The page is in the trash                                          | `400 PAGE_IN_TRASH`                |
| The state has `yjsFormat` 1 in a workspace with `contentFormat` 2 | `409 CONTENT_FORMAT_NOT_SUPPORTED` |
| `htmlContent` is not `null`                                       | `409 PAGE_HAS_SAVED_TEXT`          |
| The page has no state                                             | `404 PAGE_STATE_NOT_FOUND`         |
| The server cannot read it                                         | `422 PAGE_STATE_UNREADABLE`        |

To save the text that you made from the state, send a `PATCH` request with `htmlContent`, `expectedRevision` and `fromYjs: true`. The server saves it only when `htmlContent` is still `null` and the number is correct. If not, the server returns `409 CONTENT_CHANGED`. The server then sets the field `htmlFromYjs` of the page to `true`. The server does not change `yjsState`.

A duplicate of a page has the same `type`, `htmlContent`, `yjsState`, `yjsFormat` and `htmlFromYjs` as its source. Its `contentRevision` is `0`. It has the `syncState` of its source, as the section "Pages open for live editing" describes.

When a workspace ends encryption and the grace period ends, the server deletes the ciphertext. It also sets each page to `LEGACY` with `yjsLineage` equal to `null`, and adds 1 to `contentRevision`. It deletes the incoming copies that are ciphertext. It keeps the readable copies. It also keeps all files. If the workspace has a file, the server keeps the key shares of the members, because an encrypted file opens only with that key.

### Adoption of a page

An adoption changes a page from `LEGACY` or `NEEDS_CHOICE` to `SYNCED`. The browser compares the two copies of the page and decides. The server does not judge the content. It checks the request and stores the copies that it replaces.

The server setting `LIVE_ADOPTION_ENABLED` controls the three routes. Its default is `false`. When it is `false`, each route returns `409 ADOPTION_OFF`, no page changes state, and a new page is `LEGACY`. When it is `true`, a new document page is `SYNCED` with a new `yjsLineage`. Only the words `true` and `false` are valid. Any other value prevents the server from running. After a change, restart the server. The setting `ADOPTION_MAX_BYTES` sets the largest Yjs state that one adoption can carry.

`GET .../pages/:pageId/content-state` returns these fields: `syncState`, `contentRevision`, `yjsState`, `stateDigest` and `htmlDigest`. `yjsState` is the stored state in base64, without the encryption at rest, or `null`. Each digest is the SHA-256 value of a stored copy, or `none`. The member must be able to edit the page. The response has the header `Cache-Control: no-store`.

`POST .../pages/:pageId/adoption` needs the header `Idempotency-Key`. The body has `expectedRevision`, `outcome`, `stateDigest` and `htmlDigest`. For the outcome `ONLY_HTML` it also has `yjsState`, which is the new state in base64. The other outcomes are `ONLY_YJS`, `EQUAL` and `BOTH_EMPTY`. They carry no state.

The server runs the adoption in one transaction with a lock on the page row. It checks the revision, the two digests and the outcome against the stored copies. It stores the saved text and the old state as saved copies (`PageContentBackup`, reason `ADOPTION`), then writes the page. The page gets `syncState` equal to `SYNCED`, a new `yjsLineage` and a `contentRevision` that is 1 higher. The response has `syncState`, `yjsLineage` and `contentRevision`. A repeat request with the same key returns the first response and stores nothing more.

A canvas has no saved text. A page is a canvas when its `type` is `canvas`. A page is also a canvas when its state holds canvas elements, because the web app stored older canvases with the type `document`. A canvas can use only two outcomes. Use `ONLY_YJS` when the state holds elements. Use `BOTH_EMPTY` when it holds none. The server stores the old state as a saved copy and keeps the state as it is. A canvas with saved text, or with a document outcome, receives `409 PAGE_NOT_ADOPTABLE`. A canvas never changes to `NEEDS_CHOICE`.

`POST .../pages/:pageId/needs-choice` takes `expectedRevision`. It changes `LEGACY` to `NEEDS_CHOICE`. It changes no content and does not change `contentRevision`. A repeat request is not an error.

| Condition                                           | Response                           |
| --------------------------------------------------- | ---------------------------------- |
| The setting is `false`                              | `409 ADOPTION_OFF`                 |
| The workspace has `contentFormat` 2                 | `409 CONTENT_FORMAT_NOT_SUPPORTED` |
| The member cannot edit the page                     | `403 PAGE_READ_ONLY`               |
| The page is in the trash                            | `400 PAGE_IN_TRASH`                |
| A canvas gets a document outcome, or has saved text | `409 PAGE_NOT_ADOPTABLE`           |
| The outcome is not correct for the canvas           | `422 ADOPTION_REFUSED`             |
| The revision or a digest is not current             | `409 CONTENT_CHANGED`              |
| Another request made the page `SYNCED`              | `409 CONTENT_CHANGED`              |
| The outcome or the state is not correct             | `422 ADOPTION_REFUSED`             |
| The state is larger than the limit                  | `413 ADOPTION_TOO_LARGE`           |
| Another request used the key                        | `422 IDEMPOTENCY_KEY_REUSED`       |
| The same request is still running                   | `409 ADOPTION_IN_PROGRESS`         |
| The header `Idempotency-Key` is not present         | `400 IDEMPOTENCY_KEY_REQUIRED`     |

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

The comparison route uses the text of `htmlContent` when the server can read it. If not, it uses the text of `yjsState`. In a workspace with `contentFormat` 2, the route returns `409 CONTENT_FORMAT_NOT_SUPPORTED`. The server cannot read the text of such a workspace.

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

For a version with `yjsFormat` 2, `state` is the stored bytes with no change, and the response also has `yjsFormat`. The server sends this state also if the version has `htmlContent`. Use the state for a restore, because `htmlContent` contains no drawings and no notes.

| Condition                                                         | Response                           |
| ----------------------------------------------------------------- | ---------------------------------- |
| The version has saved text and `yjsFormat` 1                      | `409 VERSION_HAS_SAVED_TEXT`       |
| The version has no state                                          | `404 VERSION_STATE_NOT_FOUND`      |
| The server cannot read it                                         | `422 VERSION_STATE_UNREADABLE`     |
| The state has `yjsFormat` 1 in a workspace with `contentFormat` 2 | `409 CONTENT_FORMAT_NOT_SUPPORTED` |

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

| Method | Path                                  | Auth   | Description                          |
| ------ | ------------------------------------- | ------ | ------------------------------------ |
| GET    | `.../templates/:templateId/yjs-state` | Member | Get the state of a built-in template |

A template that you create from a page contains the `htmlContent` and the `yjsState` of that page. A page that you create from the template contains both. The server does not create a template from a page in the trash (`400 PAGE_IN_TRASH`). In a workspace with `contentFormat` 2, the server stores the open document first. If the server cannot store it, it creates no template (`503 PAGE_FLUSH_FAILED`).

A template can have `htmlContent` from before you changed the encryption of the workspace. A page from such a template gets only the `yjsState`.

A template and a page from it have the `yjsFormat` of their source. If the `yjsFormat` of a template is not the `contentFormat` of the workspace, the server creates no page (`409 CONTENT_FORMAT_NOT_SUPPORTED`). A template with no `yjsState` and no `htmlContent` has no such limit. In a workspace with `contentFormat` 2, the server also refuses a template that has `htmlContent` but no `yjsState`. The same rule applies when you duplicate a page or create a template from a page.

A built-in template has `yjsFormat` 1, because its content is public. To use it in a workspace with `contentFormat` 2, do these steps in the client:

1. Get the state with `GET .../templates/:templateId/yjs-state`. The response contains `state` (base64).
2. Encrypt the state as one entry. Put the entry in a new envelope document.
3. Send the document (base64) in `sealedState` with `POST .../templates/:templateId/use`.

The server creates no page when one of these conditions is true:

| Condition                                                             | Response                           |
| --------------------------------------------------------------------- | ---------------------------------- |
| `sealedState` is necessary and the request has none                   | `409 CONTENT_FORMAT_NOT_SUPPORTED` |
| The template or the workspace does not use `sealedState`              | `400 SEALED_STATE_NOT_ALLOWED`     |
| `sealedState` is not an envelope document with a minimum of one entry | `400 SEALED_STATE_REFUSED`         |
| `sealedState` is larger than the limits for an entry or a page        | `400 SEALED_STATE_REFUSED`         |

For a template that is not built-in, the request for the state returns `403 TEMPLATE_NOT_BUILT_IN`.

`POST .../templates/import/notion` imports a Notion export zip as templates. Send the zip as a multipart field named `file`, at most 25 MB. Send an `Idempotency-Key` header with 8 to 128 letters, digits, `-` or `_`. A second request with the same key and the same zip returns the first response and creates no templates. The same key with a different zip returns `422 IDEMPOTENCY_KEY_REUSED`. A request while the first one runs returns `409 IMPORT_IN_PROGRESS`. Other errors: `400 NOT_A_ZIP`, `400 ZIP_UNSAFE_PATH`, `413 ZIP_TOO_LARGE`, `413 ZIP_TOO_MANY_FILES`, `422 NO_PAGES` and `403 ENCRYPTED_ORG`.

---

## Files (`/organizations/:orgId/files`)

| Method | Path                         | Auth   | Description             |
| ------ | ---------------------------- | ------ | ----------------------- |
| POST   | `.../files`                  | Member | Upload file (multipart) |
| GET    | `.../files`                  | Member | List files              |
| GET    | `.../files/limits`           | Member | Get the upload limits   |
| GET    | `.../files/:fileId`          | Member | Get file metadata       |
| GET    | `.../files/:fileId/download` | Member | Download file           |
| DELETE | `.../files/:fileId`          | Member | Delete file             |

`POST .../files` takes an optional `Idempotency-Key` header with 8 to 128 letters, digits, `-` or `_`. The web app sends it for an image that it added offline. A second request with the same key and the same file returns the first response and stores no second file. The same key with a different file returns `422 IDEMPOTENCY_KEY_REUSED`. A request while the first one runs returns `409 FILE_UPLOAD_IN_PROGRESS`. A key with other characters returns `400 INVALID_IDEMPOTENCY_KEY`.

`POST .../files` takes these multipart fields. Send the other fields before `file`.

| Field       | Required | Value                                                                                   |
| ----------- | -------- | --------------------------------------------------------------------------------------- |
| `file`      | Yes      | The file                                                                                |
| `pageId`    | No       | The page that the file belongs to                                                       |
| `encrypted` | No       | `true` if the client encrypted the file, or `false` (the default)                       |
| `keyEpoch`  | No       | The [number of the workspace key](#number-of-the-workspace-key) that encrypted the file |
| `purpose`   | No       | `logo` for the workspace logo. The server refuses all other values.                     |

The server refuses other values in `encrypted` and `purpose` with `400 VALIDATION_ERROR`.

Each file object has the field `encrypted`. If it is `true`, `size` is the size of the encrypted file. The server cannot read the type of an encrypted file. Thus `mimeType` is the type that the client sent.

An encrypted workspace takes encrypted files only. A file with `encrypted` set to `false` returns `422 FILE_NOT_ENCRYPTED`. The server also returns this code if `encrypted` is `true` and the file does not have the encrypted form. There is one exception. An owner or admin can send the workspace logo with no encryption. The logo must be an image, `purpose` must be `logo`, and there must be no `pageId`.

An encrypted file has this form:

1. The four letters `LDFE`
2. One version byte with the value 1
3. A random salt of 16 bytes
4. A random initialisation vector of 12 bytes
5. The AES-256-GCM ciphertext, with a tag of 16 bytes at the end

HKDF-SHA-256 makes the key of each file from the workspace key and the salt. The `info` value is `librediary/e2ee/file/v1`. The additional data is the first five bytes of the file, then `|org:` and the workspace ID.

`GET .../files/limits` returns `{ "limits": { "maxFileSize": 10485760 } }`. This is the largest file in bytes, before encryption. A larger file returns `413 FILE_TOO_LARGE`. The server permits 49 more bytes for an encrypted file, because encryption adds that number of bytes.

`GET .../files/:fileId/download` returns the stored bytes. The client must decrypt an encrypted file.

A workspace object has the field `hasFileKeys`. It is `true` while the workspace is encrypted, and stays `true` after encryption stops if the server keeps the key shares. Files of such a workspace can be encrypted, although `isEncrypted` is `false`. The first bytes of a file show its form.

### Enable encryption with the kept key

`POST /encryption/workspace/:orgId/enable` takes one of these bodies:

- A new key: the fields of a key share. Refer to the section "Give a member a key share".
- The kept key: `{ "reuseKey": true }`

Files of a workspace can need the key from an earlier period of encryption. The text of the pages also needs this key in the grace period. The server then refuses a new key with `409 WORKSPACE_KEY_EXISTS`. Send `reuseKey` as a member who has a key share. The server refuses other members with `409 WORKSPACE_KEY_NOT_HELD`.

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

The backup file `manifest.json` has the list `savedCopies`. This list has the saved copies of each page that is not in the trash. The server keeps the content of each copy in the stored form, as base64. In an encrypted workspace, the content stays encrypted. The field `notes` then tells you that the page content is encrypted. A restore of a backup does not restore the saved copies.

The personal data export (`/gdpr`) has the file `data/saved-copies.json`. This file has the saved copies that the member made, in the same form. If the export has encrypted page content or encrypted saved copies, the file `manifest.json` has the field `notes`.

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

The webhook URL must have a public address. LibreDiary does not follow a redirect: a reply with a 3xx status is a failed delivery. LibreDiary keeps the first 1,000 characters of a reply.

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

| Reason             | Condition                                                                        |
| ------------------ | -------------------------------------------------------------------------------- |
| `page-not-synced`  | `syncState` of the page is not `SYNCED`.                                         |
| `page-not-synced`  | The workspace has `contentFormat` 2 and the page has a state with `yjsFormat` 1. |
| `update-or-reload` | The name has a lineage that is not that of the page.                             |
| `update-or-reload` | The name does not have the form for the `contentFormat` of the workspace.        |

The largest message that the socket accepts is `WEBSOCKET_MAX_PAYLOAD_BYTES`. The default is 16777216 bytes. The value must be at least `ADOPTION_MAX_BYTES` plus 65536. It must also be at least `E2EE_ENTRY_MAX_BYTES` plus 65536. If not, the server does not start.

The server checks the access of each open connection again every `COLLAB_ACCESS_RECHECK_SECONDS` seconds. The default is `30`. It also checks when a permission, a member or a page changes. A member who can no longer edit the page gets a read-only connection and the stateless message `{"type":"access-changed"}`. A member who can no longer read the page, or a page that is in the trash, loses the connection.

If the database cannot store an open document, the server keeps the document in memory. It logs an error and tries again every 2 seconds. It does not unload the document until the store works.

### Content format

A workspace has the field `contentFormat`. A page, a version and a template have the field `yjsFormat`. The value is `1` or `2`. At this time, each workspace has the value `1`, and no route changes it.

With the value `1`, `yjsState` is a Yjs state that the server can read. With the value `2`, `yjsState` is an envelope document. An envelope document is a Yjs document with one array, `e2ee`, of encrypted entries. The server has no key for these entries.

In a workspace with `contentFormat` 2, these rules apply:

- The document name is `orgId/pageId/yjsLineage/e2ee2`. If the [number of the workspace key](#number-of-the-workspace-key) is not 1, the name ends with the number: `e2ee2.2` for the second key.
- The server sends and stores the entries with no change.
- Each new page is `SYNCED` from the start. This includes a canvas and a page from a template.
- The server does not turn off the encryption of the workspace. The routes `request-disable` and `disable` return `409 CONTENT_FORMAT_NOT_SUPPORTED`.

The server examines each sync message before it applies it. If it refuses the message, it applies no part of it and closes the document on that connection. The socket stays open. The close message has one of these reasons:

| Reason                  | Condition                                                                     |
| ----------------------- | ----------------------------------------------------------------------------- |
| `plain-content-refused` | The message has content that is not an encrypted entry, or it is not correct. |
| `entry-too-large`       | An entry is larger than `E2EE_ENTRY_MAX_BYTES`.                               |
| `document-full`         | After the message, the page would be larger than `E2EE_DOCUMENT_MAX_BYTES`.   |
| `update-or-reload`      | The `contentFormat` of the workspace changed while the document was open.     |

The server always accepts a message that does not make the page larger. Thus, a client can delete entries from a full page. To replace many entries with one entry, send the new entry and the deletions in one message. Such a message can be above the limit by the size of one entry.

A client must make each entry smaller than or equal to `e2eeEntryMaxBytes`. The client gets this value from `/auth/me` before it opens a page. If the value is not there, the client must not open the page for a sync.

Do not connect again with the same local document after a refusal. The client would send the refused content again. Delete that content first.

---

## Rate Limiting

The server counts requests in a time window. A request over the limit gets the answer `429`.

| Routes                                                                                                                                                          | Counter                        | Default           | Variables                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ----------------- | ----------------------------------------------------------------------- |
| All routes that are not in a row below                                                                                                                          | One for each client address    | 600 in 60 seconds | `RATE_LIMIT_REQUESTS`, `RATE_LIMIT_WINDOW`                              |
| `POST /auth/register`, `/auth/login`, `/auth/verify-email`, `/auth/resend-verification`, `/auth/forgot-password`, `/auth/reset-password`, `/auth/accept-invite` | One for each route and address | 10 in 300 seconds | `RATE_LIMIT_AUTH_ATTEMPTS`, `RATE_LIMIT_AUTH_DECAY_SECONDS`             |
| `/auth/change-password`, `/auth/email`, `GET /auth/invite/:token`                                                                                               | One for each route and address | 10 in 300 seconds | `RATE_LIMIT_AUTH_ATTEMPTS`, `RATE_LIMIT_AUTH_DECAY_SECONDS`             |
| `/oauth/:provider/callback`, `/oauth/:provider/unlink`                                                                                                          | One for each route and address | 20 in 300 seconds | `RATE_LIMIT_OAUTH_ATTEMPTS`, `RATE_LIMIT_OAUTH_DECAY_SECONDS`           |
| `POST /setup/complete`                                                                                                                                          | One for each client address    | 5 in 60 seconds   | `RATE_LIMIT_SETUP_ATTEMPTS`, `RATE_LIMIT_SETUP_DECAY_SECONDS`           |
| `/encryption/workspace/:organizationId/verify-enable`, `/encryption/workspace/:organizationId/verify-disable`                                                   | One for each route and address | 5 in 300 seconds  | `RATE_LIMIT_E2EE_OTP_ATTEMPTS`, `RATE_LIMIT_E2EE_OTP_DECAY_SECONDS`     |
| `POST /encryption/recover`                                                                                                                                      | One for each user              | 5 in 900 seconds  | `RATE_LIMIT_E2EE_REKEY_ATTEMPTS`, `RATE_LIMIT_E2EE_REKEY_DECAY_SECONDS` |

The first row is the global limit. It includes API token requests, files under `/uploads` and new WebSocket connections. Messages on an open WebSocket do not count. `GET /health` has no limit.

A route in the other rows does not use the global counter. The server does not count a request that it refuses before the limit check. An example is a request without a CSRF token.

Users who share one public address also share the counters for that address.

These headers are in each answer from a route with a limit:

- `X-RateLimit-Limit`
- `X-RateLimit-Remaining`
- `X-RateLimit-Reset` (seconds until the counter starts again)

A `429` answer also has the header `Retry-After`, in seconds. Wait for that time before you send the request again. The body is:

```json
{
  "statusCode": 429,
  "success": false,
  "error": {
    "code": "RATE_LIMIT_EXCEEDED",
    "message": "Too many requests. Please try again in 42 seconds."
  }
}
```

### Change a limit

1. Set the variables in the `.env` file. Each value is a positive whole number.
2. Restart the server. With Docker, run `docker compose up -d`. The command `docker compose restart` does not read the `.env` file again.

The server reads the values only when it starts. If a value is not a positive whole number, the server does not start. The counters are in the memory of the server, so a restart sets them to zero.

If `RATE_LIMIT_ENABLED` is `false`, the global limit is 10000 requests in 60 seconds. `RATE_LIMIT_DISABLED_REQUESTS` and `RATE_LIMIT_DISABLED_WINDOW` set these two values. The other limits stay active.

The nginx configuration for Docker has a limit of its own for `/api/`: 10 requests each second for each address, with a burst of 20. These variables do not change it.

---

Developed by [Akaal Creatives](https://www.akaalcreatives.com)
