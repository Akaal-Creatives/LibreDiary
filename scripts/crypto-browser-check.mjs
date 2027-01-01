/**
 * Runs the known-answer tests of packages/shared in a real browser: X-Wing, ML-KEM-768,
 * the version 2 key share and the sync entry from the built package (libsodium in WebAssembly, and the
 * Web Crypto of the browser). Node runs the same vectors in kat.test.ts.
 *
 *   pnpm --filter @librediary/shared build && pnpm test:crypto-browser
 *
 * In CI it uses the Google Chrome of the GitHub runner, so nothing is downloaded. On other
 * machines it uses the Chromium of Playwright (`pnpm exec playwright install chromium`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import ts from 'typescript';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const KAT = join(ROOT, 'packages/shared/src/crypto/__tests__/kat');
// Web Crypto needs a secure origin. No request leaves the browser: see route() below
const ORIGIN = 'https://crypto-check.invalid';

const file = (...path) => {
  const full = join(ROOT, ...path);
  if (!existsSync(full)) throw new Error(`Missing ${full}. Install and build packages/shared.`);
  return readFileSync(full, 'utf8');
};
const script = (body) => ({ contentType: 'text/javascript', body });
const vectors = (name) => ({
  contentType: 'application/json',
  body: readFileSync(join(KAT, name), 'utf8'),
});

const IMPORTS = {
  'libsodium-sumo': '/libsodium-sumo.mjs',
  'libsodium-wrappers-sumo': '/libsodium-wrappers.mjs',
};

const CHECK = `
import sodium from 'libsodium-wrappers-sumo';
import * as kat from '/kat.js';
import * as e2ee from '/crypto.js';

const load = async (name) => (await fetch('/' + name)).json();
const same = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);
const bytes = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

window.runCheck = async () => {
  await sodium.ready;
  const [xwing, keygen, encdec, frozen, syncEntries] = await Promise.all(
    ['xwing-draft.json', 'acvp-mlkem768-keygen.json', 'acvp-mlkem768-encapdecap.json', 'key-share-v2.json', 'sync-entry-v1.json'].map(load)
  );

  const wrong = structuredClone(xwing);
  wrong[0].ss = (wrong[0].ss[0] === '0' ? '1' : '0') + wrong[0].ss.slice(1);

  const share = (fields) => ({ version: 2, nonce: '', sharedByPublicKey: '', ...fields });
  const failed = [];
  const opened = await e2ee.openKeyShare(
    share(frozen),
    { privateKey: new Uint8Array(32), pqPrivateKey: bytes(frozen.pqPrivateKey) },
    frozen.context
  );
  if (!same(opened, bytes(frozen.workspaceKey))) failed.push('frozen share');

  const pair = await e2ee.generateHybridKeyPair();
  const keys = { privateKey: new Uint8Array(32), pqPrivateKey: pair.privateKey };
  const key = await e2ee.generateKey();
  const context = { organizationId: 'org', userId: 'user' };
  const made = share(await e2ee.wrapKeyForRecipient(key, pair.publicKey, context));
  if (!same(await e2ee.openKeyShare(made, keys, context), key)) failed.push('round trip');
  const refused = await e2ee
    .openKeyShare(made, keys, { ...context, organizationId: 'other' })
    .then(() => false, () => true);
  if (!refused) failed.push('another workspace');

  const entryFailed = [];
  const entryKey = bytes(syncEntries.workspaceKey);
  const openEntry = (entry, org = syncEntries.organizationId) => e2ee.openSyncEntry(entryKey, org, entry);
  for (const [i, { kind, plaintext, entry }] of syncEntries.entries.entries()) {
    const got = await openEntry(bytes(entry)).catch(() => null);
    if (got?.kind !== kind || !same(got.bytes, bytes(plaintext))) entryFailed.push('frozen #' + i);
  }
  const sealed = await e2ee.sealSyncEntry(entryKey, syncEntries.organizationId, 0, key);
  if (!same((await openEntry(sealed)).bytes, key)) entryFailed.push('round trip');
  const entryRefused = await openEntry(sealed, 'other').then(() => false, (e) => e instanceof e2ee.SyncEntryError);
  if (!entryRefused) entryFailed.push('another workspace');

  return {
    results: [
      kat.runXwing(sodium, xwing),
      kat.runMlkemKeygen(sodium, keygen),
      kat.runMlkemEncap(sodium, encdec),
      kat.runMlkemDecap(sodium, encdec),
      kat.runEncapsulationKeyChecks(sodium, encdec),
      { name: 'Key share version 2', total: 3, failed },
      { name: 'Sync entry version 1', total: syncEntries.entries.length + 2, failed: entryFailed },
    ],
    wrongVectorFails: kat.runXwing(sodium, wrong).failed.join() === '#0 enc ss,#0 dec ss',
  };
};
`;

/** How many cases each group must have: a run of nothing must not pass. */
const EXPECTED_TOTALS = [3, 25, 25, 10, 10, 3, 5];

const pages = {
  '/': {
    contentType: 'text/html',
    body: `<!doctype html><script type="importmap">${JSON.stringify({ imports: IMPORTS })}</script><script type="module" src="/check.js"></script>`,
  },
  '/check.js': script(CHECK),
  '/kat.js': script(
    ts.transpileModule(readFileSync(join(KAT, 'kat.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText
  ),
  '/crypto.js': script(file('packages/shared/dist/crypto/index.js')),
  '/libsodium-wrappers.mjs': script(
    file('node_modules/libsodium-wrappers-sumo/dist/modules-sumo-esm/libsodium-wrappers.mjs')
  ),
  '/libsodium-sumo.mjs': script(
    file('node_modules/libsodium-sumo/dist/modules-sumo-esm/libsodium-sumo.mjs')
  ),
  ...Object.fromEntries(
    [
      'xwing-draft.json',
      'acvp-mlkem768-keygen.json',
      'acvp-mlkem768-encapdecap.json',
      'key-share-v2.json',
      'sync-entry-v1.json',
    ].map((name) => [`/${name}`, vectors(name)])
  ),
};

const browser = await chromium.launch(process.env.CI ? { channel: 'chrome' } : {});
try {
  const page = await browser.newPage();
  page.on('pageerror', (error) => console.error('Error in the page:', error));
  await page.route('**/*', (route) => {
    const answer = pages[new URL(route.request().url()).pathname];
    return route.fulfill(answer ?? { status: 404, body: '' });
  });
  await page.goto(ORIGIN);
  await page.waitForFunction('window.runCheck', undefined, { timeout: 30_000 });
  const { results, wrongVectorFails } = await page.evaluate('window.runCheck()');

  console.log(`Chromium ${browser.version()}`);
  let ok = wrongVectorFails && results.length === EXPECTED_TOTALS.length;
  if (!wrongVectorFails) console.error('FAIL: a wrong vector was not reported');
  results.forEach(({ name, total, failed }, i) => {
    const passed = failed.length === 0 && total === EXPECTED_TOTALS[i];
    ok &&= passed;
    console.log(`${passed ? 'ok  ' : 'FAIL'} ${name}: ${total} cases ${failed.join(', ')}`);
  });
  if (!ok) process.exitCode = 1;
} finally {
  await browser.close();
}
