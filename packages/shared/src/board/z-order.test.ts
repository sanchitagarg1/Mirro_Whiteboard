import { describe, expect, it } from 'vitest';
import { clientSuffix, compareByZ, isValidZ, keysAbove, keysBelow, makeZ, zKey } from './z-order';

describe('z-order', () => {
  it('plain string comparison of z gives key order, then suffix order for equal keys', () => {
    const zs = [makeZ('a0V', 'b'), makeZ('a0', 'z'), makeZ('a0', 'a'), makeZ('a1', '0')];
    expect([...zs].sort()).toEqual([makeZ('a0', 'a'), makeZ('a0', 'z'), makeZ('a0V', 'b'), makeZ('a1', '0')]);
  });

  it('makes keys above and below existing ones, ignoring malformed values', () => {
    const existing = [makeZ('a1', 'x'), makeZ('a0', 'y'), 'garbage'];
    const [above] = keysAbove(existing, 1);
    const [below] = keysBelow(existing, 1);
    expect(above && above > 'a1').toBe(true);
    expect(below && below < 'a0').toBe(true);
    expect(keysAbove([], 3)).toEqual(['a0', 'a1', 'a2']);
  });

  it('validates z values', () => {
    expect(isValidZ(makeZ('a0', clientSuffix(123456789)))).toBe(true);
    for (const bad of ['', 'a0', '.abc', 'a0.', 'a0.UPPER', '!!.x', 'a0.x.y']) expect(isValidZ(bad)).toBe(false);
  });

  it('extracts the key and breaks full ties by id', () => {
    expect(zKey('a0V.k3')).toBe('a0V');
    expect(compareByZ({ z: 'a0.x', id: 'b' }, { z: 'a0.x', id: 'a' })).toBe(1);
  });
});
