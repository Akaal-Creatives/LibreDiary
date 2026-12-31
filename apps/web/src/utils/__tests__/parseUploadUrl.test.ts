import { describe, it, expect } from 'vitest';
import { parseUploadUrl } from '../uploadUrl';

describe('parseUploadUrl', () => {
  it('reads the workspace and the path, on any host', () => {
    const expected = { orgId: 'org-1', path: '/uploads/org-1/a-1.png' };
    expect(parseUploadUrl('/uploads/org-1/a-1.png')).toEqual(expected);
    expect(parseUploadUrl('https://old.example.com/uploads/org-1/a-1.png?sig=x')).toEqual(expected);
    expect(parseUploadUrl('/uploads/org-1/no-extension')?.orgId).toBe('org-1');
  });

  it.each([
    null,
    '',
    'https://example.com/a.png',
    'pending-upload:abc',
    'blob:https://example.com/uploads/org-1/a.png',
    'data:image/png;base64,AAAA',
    '/uploads/org-1/../../api/secret',
    '/uploads/org-1/sub/a.png',
    '/files/uploads/org-1/a.png',
  ])('refuses %o', (src) => {
    expect(parseUploadUrl(src)).toBeNull();
  });
});
