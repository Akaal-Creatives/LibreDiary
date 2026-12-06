import { describe, it, expect } from 'vitest';
import { encrypt, generateKey, serialise } from '../../crypto/symmetric.js';
import { isSealedContent } from '../index.js';

/** The stored form, made as the web app makes it. */
async function seal(text: string): Promise<string> {
  const encrypted = await encrypt(new TextEncoder().encode(text), await generateKey());
  return Buffer.from(serialise(encrypted)).toString('base64');
}

const envelope = (version: number, length: number) =>
  Buffer.concat([Buffer.from([version]), Buffer.alloc(length - 1, 7)]).toString('base64');

describe('isSealedContent', () => {
  it.each(['', 'x', '<p>Body of a page</p>', 'a longer body'.repeat(20)])(
    'accepts what the web app stores for %j',
    async (text) => {
      expect(isSealedContent(await seal(text))).toBe(true);
    }
  );

  it.each([
    ['nothing', ''],
    ['HTML', '<p>Readable</p>'],
    ['a SHA-256 hex hash', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['an upper case hex hash', 'E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855'],
    ['a long word', 'Donaudampfschifffahrtsgesellschaft'.repeat(2)],
    [
      'base64 of readable text',
      Buffer.from('readable text, long enough to look like it').toString('base64'),
    ],
    ['another version byte', envelope(2, 40)],
    ['fewer bytes than an IV and a tag', envelope(1, 28)],
    ['padding left off', envelope(1, 31).replace(/=+$/, '')],
    ['unused bits set before the padding', `${envelope(1, 31).slice(0, -3)}9==`],
    ['a line break', `${envelope(1, 33)}\n`],
    ['a short word', 'Hello'],
    ['one letter', 'A'],
    ['a run one over a multiple of four', 'a'.repeat(33)],
  ])('rejects %s', (_name, content) => {
    expect(isSealedContent(content)).toBe(false);
  });
});
