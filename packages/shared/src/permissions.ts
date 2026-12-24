import type { Role } from './roles';

/**
 * Everything a role can be allowed to do on a board. One `can(role, action)` answers for the API, the sync server
 * and the worker (section 5), so the rules cannot drift apart.
 */
export const ACTIONS = [
  'board.read', // open the board, GET objects, receive live updates, export
  'board.edit', // change the shared document: socket writes, POST/PATCH objects
  'comment.write', // create and reply to comment threads, mention people
  'ai.run', // start AI jobs; the result is an edit, checked again when applied (section 6)
  'version.save', // save a named version
  'version.restore', // restore a version (a forward edit of the document)
  'board.share', // create and revoke share links
  'board.members', // add, remove and change the role of members
  'board.delete',
] as const;
export type Action = (typeof ACTIONS)[number];

const READ: Action[] = ['board.read'];
const COMMENT: Action[] = [...READ, 'comment.write'];
const EDIT: Action[] = [...COMMENT, 'board.edit', 'ai.run', 'version.save', 'version.restore'];
const OWN: Action[] = [...EDIT, 'board.share', 'board.members', 'board.delete'];

const ALLOWED: Record<Role, ReadonlySet<Action>> = {
  owner: new Set(OWN),
  editor: new Set(EDIT),
  commenter: new Set(COMMENT),
  viewer: new Set(READ),
};

export function can(role: Role, action: Action): boolean {
  return ALLOWED[role].has(action);
}

/** Viewers and commenters get a read-only socket: the server drops any document update they send (section 5). */
export function canWriteDocument(role: Role): boolean {
  return can(role, 'board.edit');
}
