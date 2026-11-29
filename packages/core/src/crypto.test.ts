import { describe, expect, it } from 'vitest';
import { SecretBox } from './crypto.js';

const [old, fresh] = ['11'.repeat(32), Buffer.alloc(32, 7).toString('base64')];
const secret = Buffer.from('whsec');

describe('SecretBox', () => {
  it('opens what it sealed, in the same place only', () => {
    const box = new SecretBox(old);
    const sealed = box.seal(secret, 'tenant:a');
    expect(box.open(sealed, 'tenant:a')).toEqual(secret);
    expect(() => box.open(sealed, 'tenant:b')).toThrow();
    expect(() => new SecretBox(fresh).open(sealed, 'tenant:a')).toThrow();
    sealed[20]! ^= 1;
    expect(() => box.open(sealed, 'tenant:a')).toThrow();
    expect(() => box.open(Buffer.alloc(5), 'tenant:a')).toThrow('not a sealed secret');
  });

  it('never seals the same way twice', () => {
    const box = new SecretBox(old);
    expect(box.seal(secret, 'x')).not.toEqual(box.seal(secret, 'x'));
  });

  it('changes keys without losing anything', () => {
    const sealed = new SecretBox(old).seal(secret, 'x');
    const rotating = new SecretBox(`${fresh}, ${old}`);
    expect(rotating.open(sealed, 'x')).toEqual(secret);
    // What is sealed from now on does not need the old key.
    const again = rotating.seal(rotating.open(sealed, 'x'), 'x');
    expect(new SecretBox(fresh).open(again, 'x')).toEqual(secret);
    expect(() => new SecretBox(old).open(again, 'x')).toThrow();
  });

  it.each(['', 'short', '11'.repeat(31), `${'11'.repeat(32)},short`])(
    'refuses %j as a key',
    (k) => {
      expect(() => new SecretBox(k)).toThrow('32 bytes');
    },
  );
});
