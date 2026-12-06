/**
 * Every REST route that changes a page, for the "view-only members cannot
 * change a page" tests. The mocked suite and the PostgreSQL suite share it.
 */

export const ORG = 'org-vo';

export const USERS = {
  creator: 'u-creator',
  member: 'u-member',
  editor: 'u-editor',
  expired: 'u-expired',
  viewer: 'u-viewer',
} as const;

/** Everyone who must keep write access. The creator holds a VIEW grant too. */
export const ALLOWED = ['member', 'editor', 'expired', 'creator'] as const;

export const PAGE = 'p-vo';
export const PARENT = 'p-vo-parent';
export const TRASHED = 'p-vo-trashed';
export const VERSION = 'v-vo';
export const FILE = 'f-vo';
export const SHARE = 'g-share';

const NEW_VIEW_GRANT = 'g-viewer';
const base = `/organizations/${ORG}`;
const page = `${base}/pages/${PAGE}`;

export interface WriteCase {
  name: string;
  method: 'POST' | 'PATCH' | 'DELETE';
  url: string;
  body?: Record<string, unknown>;
  /** Multipart upload attached to this page. */
  uploadTo?: string;
  headers?: Record<string, string>;
  ok: number;
}

const patch = (field: string, value: unknown): WriteCase => ({
  name: `PATCH page ${field}`,
  method: 'PATCH',
  url: page,
  body: { [field]: value },
  ok: 200,
});

export const WRITE_CASES: WriteCase[] = [
  {
    ...patch('htmlContent', '<p>written</p>'),
    // A body save names the revision it was made from
    body: { htmlContent: '<p>written</p>', expectedRevision: 0 },
  },
  patch('title', 'Renamed'),
  patch('icon', 'x'),
  patch('coverUrl', 'https://example.com/c.png'),
  patch('isPublic', true),
  patch('publicSlug', 'new-slug'),
  { name: 'trash the page', method: 'DELETE', url: page, ok: 200 },
  {
    name: 'trash the parent of the page',
    method: 'DELETE',
    url: `${base}/pages/${PARENT}`,
    ok: 200,
  },
  { name: 'move', method: 'POST', url: `${page}/move`, body: { position: 3 }, ok: 200 },
  {
    name: 'restore from the bin',
    method: 'POST',
    url: `${base}/pages/${TRASHED}/restore`,
    ok: 200,
  },
  { name: 'permanent delete', method: 'DELETE', url: `${base}/trash/${TRASHED}`, ok: 200 },
  { name: 'create version', method: 'POST', url: `${page}/versions`, ok: 201 },
  {
    name: 'restore version',
    method: 'POST',
    url: `${page}/versions/${VERSION}/restore`,
    // A restore names the revision of the page it replaces
    body: { expectedRevision: 0 },
    ok: 200,
  },
  {
    name: 'upload a file to the page',
    method: 'POST',
    url: `${base}/files`,
    uploadTo: PAGE,
    ok: 201,
  },
  {
    name: 'upload a queued file to the page',
    method: 'POST',
    url: `${base}/files`,
    uploadTo: PAGE,
    headers: { 'idempotency-key': '0b9f6c1e-2f1a-4c55-9d2e-3f6a7b8c9d01' },
    ok: 201,
  },
  { name: 'delete a file of the page', method: 'DELETE', url: `${base}/files/${FILE}`, ok: 200 },
  {
    name: 'grant a permission',
    method: 'POST',
    url: `${page}/permissions`,
    body: { userId: 'u-other', level: 'EDIT' },
    ok: 201,
  },
  {
    name: 'raise a VIEW grant',
    method: 'PATCH',
    url: `${page}/permissions/${NEW_VIEW_GRANT}`,
    body: { level: 'EDIT' },
    ok: 200,
  },
  {
    name: 'revoke a VIEW grant',
    method: 'DELETE',
    url: `${page}/permissions/${NEW_VIEW_GRANT}`,
    ok: 200,
  },
  {
    name: 'create a share link',
    method: 'POST',
    url: `${page}/permissions/share-link`,
    body: { level: 'EDIT' },
    ok: 201,
  },
  {
    name: 'delete a share link',
    method: 'DELETE',
    url: `${page}/permissions/share-link/${SHARE}`,
    ok: 200,
  },
];

/** The grants each suite starts with. `daysLeft: null` never expires. */
export const GRANTS = [
  { id: NEW_VIEW_GRANT, userId: USERS.viewer, level: 'VIEW', daysLeft: null },
  { id: 'g-editor', userId: USERS.editor, level: 'EDIT', daysLeft: null },
  { id: 'g-expired', userId: USERS.expired, level: 'VIEW', daysLeft: -1 },
  { id: 'g-creator', userId: USERS.creator, level: 'VIEW', daysLeft: null },
] as const;

const BOUNDARY = 'vo-boundary';

/** Body and headers of a case, ready for fastify.inject. */
export function payloadOf(write: WriteCase) {
  if (!write.uploadTo) {
    return { payload: write.body, headers: { ...write.headers } };
  }
  const payload = [
    `--${BOUNDARY}`,
    'Content-Disposition: form-data; name="pageId"',
    '',
    write.uploadTo,
    `--${BOUNDARY}`,
    'Content-Disposition: form-data; name="file"; filename="note.txt"',
    'Content-Type: text/plain',
    '',
    'hello',
    `--${BOUNDARY}--`,
    '',
  ].join('\r\n');
  return {
    payload,
    headers: {
      ...write.headers,
      'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
    },
  };
}
