/**
 * Colours for people on a board: cursors, selections, avatars. Chosen to be distinguishable from each other and
 * readable on both the light and the dark canvas. The server assigns one per user (section 5: the server sets the
 * user's id, name and colour in presence).
 */
export const PRESENCE_COLORS = [
  '#e5484d', // red
  '#f76b15', // orange
  '#ffb224', // amber
  '#30a46c', // green
  '#12a594', // teal
  '#0090ff', // blue
  '#6e56cf', // violet
  '#d6409f', // pink
] as const;

/** Stable colour for a user id (same id, same colour, on every device). */
export function colorForUser(userId: string): string {
  let hash = 0;
  for (let index = 0; index < userId.length; index++) hash = (hash * 31 + userId.charCodeAt(index)) >>> 0;
  return PRESENCE_COLORS[hash % PRESENCE_COLORS.length] as string;
}

/** What every client sees about another person in awareness. Written by the server, never trusted from a client. */
export interface PresenceUser {
  id: string;
  name: string;
  color: string;
}
