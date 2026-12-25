import { describe, expect, it } from 'vitest';
import { bodySegments, createThreadSchema, excerptOf } from './comments';

describe('comment mentions (section 2, M5)', () => {
  const people = [
    { id: 'a', name: 'Ana' },
    { id: 'al', name: 'Ana Lopez' },
    { id: 'b', name: 'Bo' },
  ];

  it('splits a comment into text and mentions of the people recorded as mentioned, longest name first', () => {
    expect(bodySegments('Hi @Ana Lopez and @Bo, see @Carl', people)).toEqual([
      { kind: 'text', text: 'Hi ' },
      { kind: 'mention', text: '@Ana Lopez', personId: 'al' },
      { kind: 'text', text: ' and ' },
      { kind: 'mention', text: '@Bo', personId: 'b' },
      { kind: 'text', text: ', see @Carl' },
    ]);
  });

  it('an @ for anyone not recorded as mentioned stays plain text (never HTML)', () => {
    expect(bodySegments('mail me @ home <b>@Ana</b>', [])).toEqual([
      { kind: 'text', text: 'mail me @ home <b>@Ana</b>' },
    ]);
  });

  it('validates new threads and makes short excerpts', () => {
    expect(createThreadSchema.parse({ x: 1, y: 2, body: '  hi  ' })).toEqual({
      objectId: null,
      x: 1,
      y: 2,
      body: 'hi',
      mentions: [],
    });
    expect(createThreadSchema.safeParse({ x: 1, y: 2, body: '' }).success).toBe(false);
    expect(excerptOf(`${'word '.repeat(50)}`, 20)).toBe('word word word word…');
  });
});
