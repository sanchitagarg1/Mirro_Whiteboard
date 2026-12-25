import type { NotificationInfo, PersonInfo, ThreadInfo } from '@mirro/shared';
import { api } from './api';

/** Comments API (section 2, M5). `token`: the tab's own token (guests, eval links), or null for the sign-in. */
const at = (boardId: string, path = '') => `/api/boards/${boardId}${path}`;

export const listThreads = (boardId: string, token: string | null) =>
  api<{ threads: ThreadInfo[] }>(at(boardId, '/comments'), { token });

export const listPeople = (boardId: string, token: string | null) =>
  api<{ people: PersonInfo[] }>(at(boardId, '/people'), { token });

export const createThread = (
  boardId: string,
  token: string | null,
  input: { objectId: string | null; x: number; y: number; body: string; mentions: string[] },
) => api<{ thread: ThreadInfo }>(at(boardId, '/comments'), { method: 'POST', token, body: input });

export const replyToThread = (
  boardId: string,
  token: string | null,
  threadId: string,
  input: { body: string; mentions: string[] },
) => api<{ thread: ThreadInfo }>(at(boardId, `/comments/${threadId}/replies`), { method: 'POST', token, body: input });

export const resolveThread = (boardId: string, token: string | null, threadId: string, resolved: boolean) =>
  api<{ thread: ThreadInfo }>(at(boardId, `/comments/${threadId}`), { method: 'PATCH', token, body: { resolved } });

export const deleteComment = (boardId: string, token: string | null, threadId: string, commentId: string) =>
  api<Record<string, never>>(at(boardId, `/comments/${threadId}/${commentId}`), { method: 'DELETE', token });

export const listNotifications = (boardId: string, token: string | null) =>
  api<{ notifications: NotificationInfo[] }>(at(boardId, '/notifications'), { token });

export const markNotificationsRead = (boardId: string, token: string | null, ids?: string[]) =>
  api<{ marked: number }>(at(boardId, '/notifications/read'), {
    method: 'POST',
    token,
    body: ids ? { ids } : {},
  });

/** "Resolve all": every open thread, or one AI critique's findings. */
export const resolveAllThreads = (boardId: string, token: string | null, jobId?: string) =>
  api<{ resolved: number }>(at(boardId, '/comments/resolve-all'), {
    method: 'POST',
    token,
    body: jobId ? { jobId } : {},
  });

/** "Apply fix" on an AI finding: the server adds the component as an undoable AI batch. */
export const applyFindingFix = (boardId: string, token: string | null, threadId: string) =>
  api<{ batchId: string; thread: ThreadInfo }>(at(boardId, `/comments/${threadId}/apply-fix`), {
    method: 'POST',
    token,
  });
