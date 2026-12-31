/** The grant dialog with real crypto and an in-memory key server. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import * as e2ee from '@librediary/shared/crypto';
import { checkAccessibility } from '@/test/a11y-helpers';
import {
  ORG,
  USER,
  classicalShare,
  fakeKeyServer,
  fromBase64,
  oldUserKeys,
  toBase64,
  type FakeKeyServer,
} from '@/test/fake-key-server';
import { setKeyHolder } from '@/composables/keyHolder';
import { useEncryption } from '@/composables/useEncryption';
import { encryptionService, type PendingMember } from '@/services/encryption.service';
import { i18n } from '@/i18n';
import GrantAccessDialog from '../GrantAccessDialog.vue';

const MEMBER = 'user-2';
const messages = i18n.global.messages.value['en-GB'].keyShares;
const $ = <T extends HTMLElement>(id: string) =>
  document.body.querySelector<T>(`[data-testid="${id}"]`);
const text = () => document.body.querySelector('[role="dialog"]')!.textContent!;

describe('GrantAccessDialog', () => {
  const encryption = useEncryption();
  let admin: Awaited<ReturnType<typeof oldUserKeys>>;
  let member: Awaited<ReturnType<typeof oldUserKeys>>;
  let hybrid: Awaited<ReturnType<typeof e2ee.generateHybridKeyPair>>;
  let server: FakeKeyServer;
  let wrapper: VueWrapper;

  beforeAll(async () => {
    admin = await oldUserKeys('admin passphrase');
    member = await oldUserKeys('member passphrase');
    hybrid = await e2ee.generateHybridKeyPair();
  });

  beforeEach(async () => {
    server = fakeKeyServer();
    server.users.set(USER, structuredClone(admin.keys));
    server.users.set(MEMBER, structuredClone(member.keys));
    server.members.set(ORG, [USER, MEMBER]);
    server.setShare(await classicalShare(await e2ee.generateKey(), admin.keys.publicKey));
    encryption.clearKeys();
    setKeyHolder(USER);
    encryption.privateKey.value = admin.privateKey.slice();
    encryption.isUnlocked.value = true;
  });

  afterEach(() => {
    wrapper.unmount();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function giveHybridKey() {
    server.users.get(MEMBER)!.pqPublicKey = toBase64(hybrid.publicKey);
  }

  async function openDialog() {
    const [pending] = await encryptionService.getPendingMembers(ORG);
    wrapper = mount(GrantAccessDialog, {
      props: { member: null as PendingMember | null, organizationId: ORG },
      attachTo: document.body,
    });
    await wrapper.setProps({ member: pending! });
    await vi.waitFor(() => expect($('key-fingerprint')?.textContent).toMatch(/\d{5}/));
  }

  async function grant() {
    $<HTMLButtonElement>('grant-confirm')!.click();
    await vi.waitFor(() =>
      expect(wrapper.find('[aria-busy="true"]').exists() || $('grant-form')?.ariaBusy).not.toBe(
        'true'
      )
    );
    await flushPromises();
  }

  const fingerprint = (pq: Uint8Array | null) =>
    e2ee.keyFingerprint(fromBase64(member.keys.publicKey), pq);

  it('shows the fingerprint of the member and how to compare it', async () => {
    giveHybridKey();
    await openDialog();
    expect($('key-fingerprint')!.textContent!.trim()).toBe(await fingerprint(hybrid.publicKey));
    expect(text()).toContain(messages.memberCompare);
    expect(text()).not.toContain(messages.classicalNote);
  });

  it('writes version 2 for a member with a hybrid key', async () => {
    giveHybridKey();
    await openDialog();
    await grant();
    await vi.waitFor(() => expect(wrapper.emitted('granted')).toHaveLength(1));
    expect(server.share(ORG, MEMBER)!.version).toBe(2);
  });

  it('writes version 1 with a visible note for a member with no hybrid key', async () => {
    await openDialog();
    expect(text()).toContain(messages.classicalNote);
    await grant();
    await vi.waitFor(() => expect(wrapper.emitted('granted')).toHaveLength(1));
    expect(server.share(ORG, MEMBER)!.version).toBe(1);
  });

  it('shows the new fingerprint and asks again when the member got a hybrid key', async () => {
    await openDialog();
    giveHybridKey();
    await grant();
    await vi.waitFor(() => expect(text()).toContain(messages.keyChanged));
    // Nothing is granted for a key that nobody compared
    expect(server.share(ORG, MEMBER)).toBeUndefined();
    expect(wrapper.emitted('granted')).toBeUndefined();
    expect($('key-fingerprint')!.textContent!.trim()).toBe(await fingerprint(hybrid.publicKey));

    await grant();
    await vi.waitFor(() => expect(wrapper.emitted('granted')).toHaveLength(1));
    expect(server.share(ORG, MEMBER)!.version).toBe(2);
  });

  it('never goes back to version 1 when the hybrid key is gone on the second read', async () => {
    giveHybridKey();
    await openDialog();
    server.users.get(MEMBER)!.pqPublicKey = null;
    await grant();
    await vi.waitFor(() => expect(text()).toContain(messages.keyMissing));
    expect($<HTMLButtonElement>('grant-confirm')!.disabled).toBe(true);
    expect(server.share(ORG, MEMBER)).toBeUndefined();
  });

  it('is done when another admin granted access first', async () => {
    await openDialog();
    server.setShare(
      await classicalShare(await e2ee.generateKey(), member.keys.publicKey),
      ORG,
      MEMBER
    );
    await grant();
    await vi.waitFor(() => expect(wrapper.emitted('granted')).toHaveLength(1));
  });

  it('says so when the grant fails, and can try again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await openDialog();
    server.cutAt(1, 'request');
    await grant();
    await vi.waitFor(() => expect(text()).toContain(messages.grantFailed));
    server.reconnect();
    await grant();
    await vi.waitFor(() => expect(wrapper.emitted('granted')).toHaveLength(1));
  });

  it('has no axe violation', async () => {
    await openDialog();
    await checkAccessibility({
      element: document.body.querySelector('[role="dialog"]'),
    } as unknown as VueWrapper);
  });
});
