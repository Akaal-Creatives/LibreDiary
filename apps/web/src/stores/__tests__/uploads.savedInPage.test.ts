import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useUploadsStore } from '../uploads';
import { useAuthStore } from '../auth';
import { listUploads, queueUpload } from '@/services/upload-offline';
import { openLocalDb } from '@/services/local-db';
import { resolveUploadUrl } from '@/utils/uploadUrl';

const URL_PATH = '/api/v1/uploads/org-1/a.png';

describe('uploads.savedInPage', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    useAuthStore().user = { id: 'user-1' } as ReturnType<typeof useAuthStore>['user'];
    await queueUpload('user-1', {
      id: 'img-1',
      orgId: 'org-1',
      pageId: 'page-1',
      file: new File(['x'], 'a.png', { type: 'image/png' }),
      cipher: null,
    });
    const db = await openLocalDb('user-1');
    await db.put('uploadOutbox', { ...(await db.get('uploadOutbox', 'img-1'))!, url: URL_PATH });
  });

  it('keeps the entry until the saved HTML holds the server URL', async () => {
    const uploads = useUploadsStore();
    await uploads.refresh();

    await uploads.savedInPage('<img src="pending-upload:img-1">');
    expect(await listUploads('user-1')).toHaveLength(1);

    await uploads.savedInPage(`<img src="${resolveUploadUrl(URL_PATH)}">`);
    expect(await listUploads('user-1')).toEqual([]);
  });
});
