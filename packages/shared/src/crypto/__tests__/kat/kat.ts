/**
 * Known-answer tests for X-Wing and ML-KEM-768 in libsodium. kat.test.ts runs them in
 * Node, scripts/crypto-browser-check.mjs in a browser. Sources of the vectors:
 *
 * - xwing-draft.json: spec/test-vectors.json of dconnolly/draft-connolly-cfrg-xwing-kem,
 *   commit 5cb311d. The same in drafts -05 to -11.
 * - acvp-mlkem768-*.json: usnistgov/ACVP-Server, commit c719d09, only the ML-KEM-768 groups.
 */
import type Sodium from 'libsodium-wrappers-sumo';

type S = typeof Sodium;

export interface XwingVector {
  seed: string;
  eseed: string;
  ss: string;
  sk: string;
  pk: string;
  ct: string;
}

interface AcvpTest {
  tcId: number;
  [field: string]: unknown;
}
interface AcvpGroup {
  tgId: number;
  parameterSet: string;
  function?: string;
  tests: AcvpTest[];
}
export interface AcvpFile {
  testGroups: AcvpGroup[];
}

export interface KatResult {
  name: string;
  total: number;
  failed: string[];
}

function hex(t: AcvpTest, field: string): string {
  const v = t[field];
  if (typeof v !== 'string') throw new Error(`tcId ${t.tcId}: field ${field} is not a string`);
  return v.toLowerCase();
}

function group(file: AcvpFile, fn: string | undefined): AcvpGroup {
  const g = file.testGroups.find((x) => x.parameterSet === 'ML-KEM-768' && x.function === fn);
  if (!g) throw new Error(`no ML-KEM-768 group for function ${String(fn)}`);
  return g;
}

export function runXwing(s: S, vectors: XwingVector[]): KatResult {
  const failed: string[] = [];
  vectors.forEach((v, i) => {
    const kp = s.crypto_kem_xwing_seed_keypair(s.from_hex(v.seed));
    if (s.to_hex(kp.publicKey) !== v.pk) failed.push(`#${i} pk`);
    if (s.to_hex(kp.privateKey) !== v.sk) failed.push(`#${i} sk`);
    const enc = s.crypto_kem_xwing_enc_deterministic(s.from_hex(v.pk), s.from_hex(v.eseed));
    if (s.to_hex(enc.ciphertext) !== v.ct) failed.push(`#${i} ct`);
    if (s.to_hex(enc.sharedSecret) !== v.ss) failed.push(`#${i} enc ss`);
    const ss = s.crypto_kem_xwing_dec(s.from_hex(v.ct), s.from_hex(v.sk));
    if (s.to_hex(ss) !== v.ss) failed.push(`#${i} dec ss`);
  });
  return { name: 'X-Wing draft vectors', total: vectors.length, failed };
}

export function runMlkemKeygen(s: S, file: AcvpFile): KatResult {
  const g = group(file, undefined);
  const failed: string[] = [];
  for (const t of g.tests) {
    // FIPS 203 ML-KEM.KeyGen_internal(d, z): libsodium takes the 64-byte seed d || z.
    const kp = s.crypto_kem_mlkem768_seed_keypair(s.from_hex(hex(t, 'd') + hex(t, 'z')));
    if (s.to_hex(kp.publicKey) !== hex(t, 'ek')) failed.push(`tc${t.tcId} ek`);
    if (s.to_hex(kp.privateKey) !== hex(t, 'dk')) failed.push(`tc${t.tcId} dk`);
  }
  return { name: 'ACVP ML-KEM-768 keyGen', total: g.tests.length, failed };
}

export function runMlkemEncap(s: S, file: AcvpFile): KatResult {
  const g = group(file, 'encapsulation');
  const failed: string[] = [];
  for (const t of g.tests) {
    const r = s.crypto_kem_mlkem768_enc_deterministic(
      s.from_hex(hex(t, 'ek')),
      s.from_hex(hex(t, 'm'))
    );
    if (s.to_hex(r.ciphertext) !== hex(t, 'c')) failed.push(`tc${t.tcId} c`);
    if (s.to_hex(r.sharedSecret) !== hex(t, 'k')) failed.push(`tc${t.tcId} k`);
  }
  return { name: 'ACVP ML-KEM-768 encapsulation', total: g.tests.length, failed };
}

// Each case gives the key that decapsulation must output: the real shared secret for a valid
// ciphertext, the implicit-rejection key for a modified one. Both must match exactly.
export function runMlkemDecap(s: S, file: AcvpFile): KatResult {
  const g = group(file, 'decapsulation');
  const failed: string[] = [];
  for (const t of g.tests) {
    const k = s.crypto_kem_mlkem768_dec(s.from_hex(hex(t, 'c')), s.from_hex(hex(t, 'dk')));
    if (s.to_hex(k) !== hex(t, 'k')) failed.push(`tc${t.tcId} k (${String(t['reason'])})`);
  }
  return { name: 'ACVP ML-KEM-768 decapsulation', total: g.tests.length, failed };
}

/** FIPS 203 section 7.2: an invalid encapsulation key must be refused, a valid one taken. */
export function runEncapsulationKeyChecks(s: S, file: AcvpFile): KatResult {
  const g = group(file, 'encapsulationKeyCheck');
  const refuses = (call: () => unknown): boolean => {
    try {
      call();
      return false;
    } catch {
      return true;
    }
  };
  const failed: string[] = [];
  for (const t of g.tests) {
    const ek = s.from_hex(hex(t, 'ek'));
    const mustRefuse = t['testPassed'] !== true;
    if (refuses(() => s.crypto_kem_mlkem768_enc(ek)) !== mustRefuse) failed.push(`tc${t.tcId}`);
    // The X-Wing public key is the ML-KEM key, then the X25519 key
    const xwing = new Uint8Array([...ek, ...s.randombytes_buf(32)]);
    if (refuses(() => s.crypto_kem_xwing_enc(xwing)) !== mustRefuse) {
      failed.push(`tc${t.tcId} X-Wing`);
    }
  }
  return { name: 'ACVP ML-KEM-768 encapsulation key check', total: g.tests.length, failed };
}
