import { describe, expect, it } from 'vitest';
import { normalizeEmail } from './accounts';
import { hashPassword, verifyPassword } from './passwords';

describe('passwords', () => {
  it('hashes with a fresh salt and verifies only the right password', async () => {
    const first = await hashPassword('correct horse battery');
    const second = await hashPassword('correct horse battery');
    expect(first).toMatch(/^scrypt\$32768\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{86}$/);
    expect(second).not.toBe(first); // salted
    expect(await verifyPassword('correct horse battery', first)).toBe(true);
    expect(await verifyPassword('correct horse batterY', first)).toBe(false);
    expect(await verifyPassword('', first)).toBe(false);
  });

  it('treats the composed and decomposed forms of an accented letter as the same password', async () => {
    const stored = await hashPassword('café-au-lait');
    expect(await verifyPassword('café-au-lait', stored)).toBe(true);
  });

  it('never matches a malformed or out-of-bounds hash', async () => {
    const good = await hashPassword('password123');
    const parts = good.split('$');
    for (const bad of [
      '',
      'plain',
      `bcrypt$${parts.slice(1).join('$')}`,
      ['scrypt', String(2 ** 30), ...parts.slice(2)].join('$'), // would need gigabytes
      ['scrypt', ...parts.slice(1, 5), 'short'].join('$'),
    ]) {
      expect(await verifyPassword('password123', bad)).toBe(false);
    }
  });

  it('normalises emails for comparison', () => {
    expect(normalizeEmail('  Ana.Silva@Example.COM ')).toBe('ana.silva@example.com');
  });
});
