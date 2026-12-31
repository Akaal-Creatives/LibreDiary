import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import sodium from 'libsodium-wrappers-sumo';
import {
  type AcvpFile,
  type XwingVector,
  runEncapsulationKeyChecks,
  runMlkemDecap,
  runMlkemEncap,
  runMlkemKeygen,
  runXwing,
} from './kat/kat.js';

const load = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./kat/${name}`, import.meta.url), 'utf8')) as T;

const xwing = load<XwingVector[]>('xwing-draft.json');
const keygen = load<AcvpFile>('acvp-mlkem768-keygen.json');
const encdec = load<AcvpFile>('acvp-mlkem768-encapdecap.json');

const otherFirstDigit = (hex: string) => (hex[0] === '0' ? '1' : '0') + hex.slice(1);

beforeAll(async () => {
  await sodium.ready;
});

describe('known answers of libsodium for X-Wing and ML-KEM-768 (Node)', () => {
  it('matches the X-Wing draft vectors', () => {
    expect(runXwing(sodium, xwing)).toMatchObject({ total: 3, failed: [] });
  });

  it.each([
    ['key generation', runMlkemKeygen, keygen, 25],
    ['encapsulation', runMlkemEncap, encdec, 25],
    ['decapsulation', runMlkemDecap, encdec, 10],
  ] as const)('matches the NIST ACVP vectors for ML-KEM-768 %s', (_name, run, file, total) => {
    expect(run(sodium, file)).toMatchObject({ total, failed: [] });
  });

  it('refuses every invalid encapsulation key, also inside an X-Wing key', () => {
    expect(runEncapsulationKeyChecks(sodium, encdec)).toMatchObject({ total: 10, failed: [] });
  });

  it('reports a wrong expected value, so the checks above can fail', () => {
    const vectors = xwing.map((v, i) => (i === 0 ? { ...v, ss: otherFirstDigit(v.ss) } : v));
    expect(runXwing(sodium, vectors).failed).toEqual(['#0 enc ss', '#0 dec ss']);

    const file = structuredClone(keygen);
    const test = file.testGroups[0]!.tests[0]!;
    test['ek'] = otherFirstDigit(String(test['ek']).toLowerCase());
    expect(runMlkemKeygen(sodium, file).failed).toEqual([`tc${test.tcId} ek`]);
  });
});
