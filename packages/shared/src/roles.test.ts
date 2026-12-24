import { describe, expect, it } from 'vitest';
import { isRole, ROLES } from './roles';

describe('roles', () => {
  it('lists the four roles from most to least privileged', () => {
    expect(ROLES).toEqual(['owner', 'editor', 'commenter', 'viewer']);
  });

  it('accepts every known role', () => {
    for (const role of ROLES) expect(isRole(role)).toBe(true);
  });

  it.each(['admin', 'Owner', '', ' viewer', null, undefined, 1, {}])('rejects %j', (value) => {
    expect(isRole(value)).toBe(false);
  });
});
