import { readFileSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import sodium from 'libsodium-wrappers-sumo';
import {
  type AcvpFile,
  type XwingVector,
  measureXwing,
  runKeyChecks,
  runMlkemDecap,
  runMlkemEncap,
  runMlkemKeygen,
  runXwing,
} from './kat.js';

const load = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./vectors/${name}`, import.meta.url), 'utf8')) as T;

const xwing = load<XwingVector[]>('xwing-draft.json');
const keygen = load<AcvpFile>('acvp-mlkem768-keygen.json');
const encdec = load<AcvpFile>('acvp-mlkem768-encapdecap.json');

beforeAll(async () => {
  await sodium.ready;
});

describe('libsodium X-Wing and ML-KEM-768 known answers (Node)', () => {
  it('runs libsodium 1.0.22 with X-Wing as the default KEM', () => {
    expect(sodium.SODIUM_VERSION_STRING).toBe('1.0.22');
    expect(sodium.crypto_kem_primitive()).toBe('xwing');
  });

  it('matches the X-Wing draft vectors', () => {
    const r = runXwing(sodium, xwing);
    expect(r.total).toBe(3);
    expect(r.failed).toEqual([]);
  });

  it('matches the NIST ACVP ML-KEM-768 keyGen, encapsulation and decapsulation vectors', () => {
    for (const r of [
      runMlkemKeygen(sodium, keygen),
      runMlkemEncap(sodium, encdec),
      runMlkemDecap(sodium, encdec),
    ]) {
      expect(r.failed, r.name).toEqual([]);
      expect(r.total, r.name).toBeGreaterThanOrEqual(10);
    }
  });

  it('reports a failure when one expected byte is wrong (the runner can fail)', () => {
    const bad = xwing.map((v) => ({ ...v }));
    const first = bad[0]!;
    first.ss = (first.ss[0] === '0' ? '1' : '0') + first.ss.slice(1);
    expect(runXwing(sodium, bad).failed).toEqual(['#0 enc ss', '#0 dec ss']);

    const kg = structuredClone(keygen);
    const t = kg.testGroups[0]!.tests[0]!;
    t['ek'] = String(t['ek']).replace(/^./, (c) => (c === '0' ? '1' : '0'));
    expect(runMlkemKeygen(sodium, kg).failed).toEqual([`tc${t.tcId} ek`]);
  });

  it('gives the expected sizes, round trips, and a different secret for a tampered ciphertext', () => {
    const m = measureXwing(sodium, 200, () => performance.now());
    expect(m.sizes).toEqual({ publicKey: 1216, secretKey: 32, ciphertext: 1120, sharedSecret: 32 });
    expect(m.tamperedCiphertextGivesOtherSecret).toBe(true);
    const checks = runKeyChecks(sodium, encdec);
    const out = process.env['XWING_OUT'];
    if (out)
      writeFileSync(
        out,
        JSON.stringify({ runtime: `node ${process.version}`, ...m, keyChecks: checks }, null, 2)
      );
  });
});
