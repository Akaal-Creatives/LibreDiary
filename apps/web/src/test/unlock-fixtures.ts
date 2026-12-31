import type { Organization, User } from '@librediary/shared';
import { setKeyHolder } from '@/composables/keyHolder';
import { useAuthStore } from '@/stores/auth';

/** Sign a user in with one workspace per entry of `encrypted` (org-1, org-2, ...). */
export function signIn(encrypted: boolean[] = [true], userId = 'user-1') {
  const auth = useAuthStore();
  auth.user = { id: userId } as User;
  setKeyHolder(userId);
  auth.organizations = encrypted.map(
    (isEncrypted, i) => ({ id: `org-${i + 1}`, isEncrypted }) as Organization
  );
  auth.currentOrganizationId = 'org-1';
  return auth;
}
