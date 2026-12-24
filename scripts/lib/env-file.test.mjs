import { describe, expect, it } from 'vitest';
import { fillSecrets } from './env-file.mjs';

const generate = () => 'GENERATED';

describe('fillSecrets', () => {
  it('fills an empty value', () => {
    expect(fillSecrets('PORT=4000\nINTERNAL_SECRET=\n', ['INTERNAL_SECRET'], generate)).toEqual({
      text: 'PORT=4000\nINTERNAL_SECRET=GENERATED\n',
      filled: ['INTERNAL_SECRET'],
    });
  });

  it('appends a missing key (a .env created before the setting existed)', () => {
    expect(fillSecrets('PORT=4000', ['INTERNAL_SECRET'], generate)).toEqual({
      text: 'PORT=4000\nINTERNAL_SECRET=GENERATED\n',
      filled: ['INTERNAL_SECRET'],
    });
  });

  it('never changes a value that is already set', () => {
    const text = 'INTERNAL_SECRET=keep-me\n';
    expect(fillSecrets(text, ['INTERNAL_SECRET'], generate)).toEqual({ text, filled: [] });
  });

  it('ignores commented-out lines', () => {
    expect(fillSecrets('# INTERNAL_SECRET=\n', ['INTERNAL_SECRET'], generate).text).toBe(
      '# INTERNAL_SECRET=\nINTERNAL_SECRET=GENERATED\n',
    );
  });
});
