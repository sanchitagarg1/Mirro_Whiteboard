import { describe, expect, it } from 'vitest';
import { createObjectInputSchema, objectPatchSchema } from './validation';

const valid = { type: 'sticky', x: 10, y: 20, w: 100, h: 80, text: 'hi' };

describe('createObjectInputSchema (POST body)', () => {
  it('accepts the section 1 body and defaults text to an empty string', () => {
    expect(createObjectInputSchema.parse(valid)).toMatchObject(valid);
    const { text: _text, ...withoutText } = valid;
    expect(createObjectInputSchema.parse(withoutText).text).toBe('');
  });

  it('accepts every object type, and connectors with negative size or endpoints', () => {
    for (const type of ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame']) {
      expect(createObjectInputSchema.safeParse({ ...valid, type }).success).toBe(true);
    }
    expect(createObjectInputSchema.safeParse({ ...valid, type: 'connector', w: -50, from: 'a', to: 'b' }).success).toBe(
      true,
    );
  });

  it('drops unknown keys and any id in the body (the server makes ids)', () => {
    const parsed = createObjectInputSchema.parse({ ...valid, id: 'mine', extra: true });
    expect(parsed).not.toHaveProperty('id');
    expect(parsed).not.toHaveProperty('extra');
  });

  it.each([
    ['unknown type', { ...valid, type: 'hexagon' }],
    ['missing x', { type: 'sticky', y: 0, w: 1, h: 1 }],
    ['x as a string', { ...valid, x: '10' }],
    ['NaN', { ...valid, x: Number.NaN }],
    ['Infinity', { ...valid, y: Number.POSITIVE_INFINITY }],
    ['absurd coordinate', { ...valid, x: 1e12 }],
    ['negative width on a shape', { ...valid, w: -1 }],
    ['text too long', { ...valid, text: 'x'.repeat(20_001) }],
    ['bad colour', { ...valid, color: 'url(javascript:x)' }],
    ['bad z', { ...valid, z: 'zzz' }],
  ])('rejects %s', (_label, body) => {
    expect(createObjectInputSchema.safeParse(body).success).toBe(false);
  });
});

describe('objectPatchSchema (PATCH body)', () => {
  it('accepts any subset of fields', () => {
    expect(objectPatchSchema.parse({ x: 5 })).toEqual({ x: 5 });
    expect(objectPatchSchema.parse({ text: 'new', color: null, parentId: null })).toEqual({
      text: 'new',
      color: null,
      parentId: null,
    });
  });

  it.each([
    ['a change to id', { id: 'other' }],
    ['a change to createdBy', { createdBy: 'someone' }],
    ['an unknown field', { colour: 'red' }],
    ['a non-finite value', { x: Number.POSITIVE_INFINITY }],
    ['NaN', { w: Number.NaN }],
    ['a wrong type', { locked: 'yes' }],
    ['an empty body', {}],
    ['a negative size with a shape type', { type: 'rect', w: -10 }],
  ])('rejects %s', (_label, body) => {
    expect(objectPatchSchema.safeParse(body).success).toBe(false);
  });

  it('names the problem in the error message', () => {
    const result = objectPatchSchema.safeParse({ id: 'other' });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain('id');
  });
});

describe('objectPatchSchema messages', () => {
  it('reports only the forbidden key for {"id": ...}, not also "nothing to change"', () => {
    const result = objectPatchSchema.safeParse({ id: 'x' });
    expect(result.error?.issues.map((issue) => issue.message)).toEqual(['Unrecognized key: "id"']);
  });

  it('reports "nothing to change" for an empty body', () => {
    const result = objectPatchSchema.safeParse({});
    expect(result.error?.issues.map((issue) => issue.message)).toEqual(['nothing to change: send at least one field']);
  });
});
