<script setup lang="ts">
/** Give a member the workspace key, after a look at the fingerprint of the member's keys. */
import { ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import BaseModal from '@/components/ui/BaseModal.vue';
import KeyFingerprint from '@/components/KeyFingerprint.vue';
import { grantAccess, isKeyChange, memberFingerprint } from '@/composables/keySharing';
import { isApiError } from '@/services/api';
import { encryptionService, type PendingMember } from '@/services/encryption.service';
import type { MemberKeys } from '@/services/key-shares';

type Problem = 'keyChanged' | 'keyMissing' | 'grantFailed';

const props = defineProps<{
  /** The member to grant access to. Null closes the dialog */
  member: PendingMember | null;
  organizationId: string;
}>();

const emit = defineEmits<{
  close: [];
  /** The member has a key share now, from this dialog or from another admin */
  granted: [];
}>();

const { t } = useI18n();

/** The keys that the fingerprint on the screen belongs to: the share is sealed to these */
const keys = ref<MemberKeys | null>(null);
const fingerprint = ref('');
const problem = ref<Problem | null>(null);
const busy = ref(false);

async function showKeys(member: PendingMember): Promise<void> {
  if (!member.publicKey) throw new Error('This member has no encryption keys');
  const next = { publicKey: member.publicKey, pqPublicKey: member.pqPublicKey };
  const digits = await memberFingerprint(next);
  if (props.member?.userId !== member.userId) return;
  keys.value = next;
  fingerprint.value = digits;
}

function fail(error: unknown): void {
  console.error('Failed to grant access to the workspace:', error);
  problem.value = 'grantFailed';
}

watch(
  () => props.member,
  (member) => {
    keys.value = null;
    fingerprint.value = '';
    problem.value = null;
    if (member) showKeys(member).catch(fail);
  },
  { immediate: true }
);

/** The member has other keys than the ones on the screen: show the new ones, grant nothing. */
async function readKeysAgain(userId: string): Promise<void> {
  const pending = await encryptionService.getPendingMembers(props.organizationId);
  const member = pending.find((entry) => entry.userId === userId);
  if (!member) return emit('granted');
  // A hybrid key never goes away. A server that says so must not get a classical share
  if (!member.publicKey || (keys.value?.pqPublicKey && !member.pqPublicKey)) {
    keys.value = null;
    problem.value = 'keyMissing';
    return;
  }
  await showKeys(member);
  problem.value = 'keyChanged';
}

async function send(userId: string, memberKeys: MemberKeys): Promise<void> {
  try {
    await grantAccess(props.organizationId, { userId, ...memberKeys });
    emit('granted');
  } catch (error) {
    if (isKeyChange(error)) await readKeysAgain(userId);
    else if (isApiError(error, 'KEY_SHARE_EXISTS')) emit('granted');
    else throw error;
  }
}

async function submit() {
  if (busy.value || !props.member || !keys.value) return;
  busy.value = true;
  problem.value = null;
  try {
    await send(props.member.userId, keys.value);
  } catch (error) {
    fail(error);
  } finally {
    busy.value = false;
  }
}

function leave() {
  if (!busy.value) emit('close');
}
</script>

<template>
  <BaseModal
    :open="!!member"
    :close-on-backdrop="false"
    aria-labelledby="grant-access-title"
    @close="leave"
  >
    <form
      class="passphrase-modal"
      data-testid="grant-form"
      :aria-busy="busy"
      @submit.prevent="submit"
    >
      <div class="passphrase-modal__header">
        <h2 id="grant-access-title" class="passphrase-modal__title">
          {{ t('keyShares.grantTitle', { name: member?.name || member?.email }) }}
        </h2>
      </div>

      <KeyFingerprint
        v-if="keys"
        :fingerprint="fingerprint"
        :how-to="t('keyShares.memberCompare')"
      />
      <p v-if="keys && !keys.pqPublicKey" class="passphrase-modal__hint">
        {{ t('keyShares.classicalNote') }}
      </p>
      <p v-if="problem" class="passphrase-modal__error" role="alert">
        {{ t(`keyShares.${problem}`) }}
      </p>

      <div class="passphrase-modal__actions">
        <button
          type="button"
          class="passphrase-modal__btn passphrase-modal__btn--secondary"
          :disabled="busy"
          @click="leave"
        >
          {{ t('common.cancel') }}
        </button>
        <button
          type="submit"
          data-testid="grant-confirm"
          class="passphrase-modal__btn passphrase-modal__btn--primary"
          :disabled="busy || !keys"
        >
          {{ t(busy ? 'keyShares.granting' : 'keyShares.grant') }}
        </button>
      </div>
    </form>
  </BaseModal>
</template>

<style scoped src="./passphrase-modal.css"></style>
