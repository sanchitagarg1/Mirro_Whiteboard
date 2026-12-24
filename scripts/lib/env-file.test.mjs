import { describe, expect, it } from 'vitest';
import { addNewSettings, fillSecrets } from './env-file.mjs';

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

describe('addNewSettings', () => {
  const example = '# comment\nPORT=4000\n# DATABASE_URL=\nEVAL_MODE=true\nINTERNAL_SECRET=\n';

  it('appends settings the example sets and .env does not mention', () => {
    expect(addNewSettings('PORT=5000\n', example)).toEqual({
      text: 'PORT=5000\nEVAL_MODE=true\n',
      added: ['EVAL_MODE'],
    });
  });

  it('never touches a value the user set, or a setting they commented out', () => {
    expect(addNewSettings('EVAL_MODE=false\nPORT=1\n', example).added).toEqual([]);
    expect(addNewSettings('# EVAL_MODE=true\nPORT=1\n', example).added).toEqual([]);
  });

  it('leaves generated secrets to fillSecrets and ignores commented example lines', () => {
    const { added } = addNewSettings('', example);
    expect(added).toEqual(['PORT', 'EVAL_MODE']);
  });
});
