import { describe, expect, it } from 'vitest';
import { newId } from './ids';

describe('newId', () => {
  it('returns 21 base-62 characters by default', () => {
    expect(newId()).toMatch(/^[0-9A-Za-z]{21}$/);
    expect(newId(8)).toHaveLength(8);
  });

  it('does not repeat across many calls', () => {
    const ids = new Set(Array.from({ length: 10_000 }, () => newId()));
    expect(ids.size).toBe(10_000);
  });

  it('uses every character of the alphabet (no biased or missing characters)', () => {
    const seen = new Set(Array.from({ length: 2_000 }, () => newId()).join(''));
    expect(seen.size).toBe(62);
  });
});
