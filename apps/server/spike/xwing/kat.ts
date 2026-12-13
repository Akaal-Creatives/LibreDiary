// LD-19.2 spike: known-answer tests for X-Wing and ML-KEM-768 in libsodium.
// Erasable TypeScript only (no enums, no parameter properties), so the browser page can use
// node:module stripTypeScriptTypes on this file and load it as plain ES module.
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

export interface KeyCheckCase {
  tcId: number;
  expectedValid: boolean;
  reason: string;
  threw: boolean;
}

// Not a known-answer test: shows if libsodium refuses keys that FIPS 203 section 7 says to refuse.
export function runKeyChecks(s: S, file: AcvpFile): { ek: KeyCheckCase[]; dk: KeyCheckCase[] } {
  const probe = (fn: string, call: (t: AcvpTest) => void): KeyCheckCase[] =>
    group(file, fn).tests.map((t) => {
      let threw = false;
      try {
        call(t);
      } catch {
        threw = true;
      }
      return {
        tcId: t.tcId,
        expectedValid: t['testPassed'] === true,
        reason: String(t['reason']),
        threw,
      };
    });
  return {
    ek: probe('encapsulationKeyCheck', (t) => {
      s.crypto_kem_mlkem768_enc(s.from_hex(hex(t, 'ek')));
    }),
    dk: probe('decapsulationKeyCheck', (t) => {
      s.crypto_kem_mlkem768_dec(
        new Uint8Array(s.crypto_kem_mlkem768_CIPHERTEXTBYTES),
        s.from_hex(hex(t, 'dk'))
      );
    }),
  };
}

export interface Timing {
  sizes: { publicKey: number; secretKey: number; ciphertext: number; sharedSecret: number };
  msPerCall: { keypair: number; enc: number; dec: number };
  roundTrips: number;
  tamperedCiphertextGivesOtherSecret: boolean;
}

export function measureXwing(s: S, rounds: number, now: () => number): Timing {
  let tk = 0;
  let te = 0;
  let td = 0;
  let last: { publicKey: Uint8Array; privateKey: Uint8Array } = {
    publicKey: new Uint8Array(),
    privateKey: new Uint8Array(),
  };
  let ct: Uint8Array = new Uint8Array();
  for (let i = 0; i < rounds; i++) {
    let t0 = now();
    const kp = s.crypto_kem_xwing_keypair();
    tk += now() - t0;
    t0 = now();
    const enc = s.crypto_kem_xwing_enc(kp.publicKey);
    te += now() - t0;
    t0 = now();
    const ss = s.crypto_kem_xwing_dec(enc.ciphertext, kp.privateKey);
    td += now() - t0;
    if (s.to_hex(ss) !== s.to_hex(enc.sharedSecret))
      throw new Error(`round ${i}: shared secrets differ`);
    last = kp;
    ct = enc.ciphertext;
  }
  const ref = s.crypto_kem_xwing_dec(ct, last.privateKey);
  const bad = ct.slice();
  bad[17] = bad[17]! ^ 0x01; // inside the ML-KEM part of the ciphertext
  const tampered = s.crypto_kem_xwing_dec(bad, last.privateKey);
  return {
    sizes: {
      publicKey: last.publicKey.length,
      secretKey: last.privateKey.length,
      ciphertext: ct.length,
      sharedSecret: ref.length,
    },
    msPerCall: { keypair: tk / rounds, enc: te / rounds, dec: td / rounds },
    roundTrips: rounds,
    tamperedCiphertextGivesOtherSecret: s.to_hex(tampered) !== s.to_hex(ref),
  };
}
