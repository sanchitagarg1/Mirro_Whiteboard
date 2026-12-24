import { describe, expect, it } from 'vitest';
import { ACTIONS, type Action, can, canWriteDocument } from './permissions';
import { ROLES, type Role } from './roles';

/**
 * The full permissions matrix, written out by hand so a change to the rules has to change this table too.
 * Columns follow ACTIONS; ✓ = allowed.
 */
const EXPECTED: Record<Role, Record<Action, boolean>> = {
  owner: {
    'board.read': true,
    'board.edit': true,
    'comment.write': true,
    'ai.run': true,
    'version.save': true,
    'version.restore': true,
    'board.share': true,
    'board.members': true,
    'board.delete': true,
  },
  editor: {
    'board.read': true,
    'board.edit': true,
    'comment.write': true,
    'ai.run': true,
    'version.save': true,
    'version.restore': true,
    'board.share': false,
    'board.members': false,
    'board.delete': false,
  },
  commenter: {
    'board.read': true,
    'board.edit': false,
    'comment.write': true,
    'ai.run': false,
    'version.save': false,
    'version.restore': false,
    'board.share': false,
    'board.members': false,
    'board.delete': false,
  },
  viewer: {
    'board.read': true,
    'board.edit': false,
    'comment.write': false,
    'ai.run': false,
    'version.save': false,
    'version.restore': false,
    'board.share': false,
    'board.members': false,
    'board.delete': false,
  },
};

describe('can(role, action)', () => {
  for (const role of ROLES) {
    for (const action of ACTIONS) {
      it(`${role} ${EXPECTED[role][action] ? 'may' : 'may not'} ${action}`, () => {
        expect(can(role, action)).toBe(EXPECTED[role][action]);
      });
    }
  }

  it('only owners and editors get a writable socket', () => {
    expect(ROLES.filter(canWriteDocument)).toEqual(['owner', 'editor']);
  });

  it('the table above covers every role and action', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...ROLES].sort());
    for (const role of ROLES) expect(Object.keys(EXPECTED[role]).sort()).toEqual([...ACTIONS].sort());
  });
});
