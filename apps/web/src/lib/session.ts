import type { PrivateNoteInfo, SessionAction, SessionState } from '@mirro/shared';
import { api } from './api';

/** Guided session API (section 6, extra). `token`: the tab's own token (guests, eval links), or null for the sign-in. */
const at = (boardId: string, path = '') => `/api/boards/${boardId}/session${path}`;

/** Starts, steps, times, reveals or ends the board's session. */
export const sessionAction = (boardId: string, token: string | null, action: SessionAction) =>
  api<{ session: SessionState | null; revealed?: number; now: number }>(at(boardId), {
    method: 'POST',
    token,
    body: action,
  });

/** This person's own private notes, and how many everyone has written. */
export const listNotes = (boardId: string, token: string | null) =>
  api<{ sessionId: string | null; notes: PrivateNoteInfo[]; count: number }>(at(boardId, '/notes'), { token });

export const addNote = (
  boardId: string,
  token: string | null,
  input: { sessionId: string; text: string; column: number },
) => api<{ note: PrivateNoteInfo }>(at(boardId, '/notes'), { method: 'POST', token, body: input });

export const deleteNote = (boardId: string, token: string | null, noteId: string) =>
  api<Record<string, never>>(at(boardId, `/notes/${noteId}`), { method: 'DELETE', token });

/** The server's clock: how far this tab's clock is from it (ms), measured over one round trip. */
export async function serverClockOffset(): Promise<number> {
  const sent = Date.now();
  const { now } = await api<{ now: number }>('/api/time');
  return now - (sent + Date.now()) / 2;
}
