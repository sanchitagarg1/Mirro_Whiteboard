import type { Role, WorkspaceAccess, WorkspaceRole } from '@mirro/shared';
import { api } from './api';

/** Workspaces, boards and members (P3). All calls use the sign-in cookie. */
export interface Person {
  userId: string;
  name: string;
  email: string | null;
  color: string;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  role: WorkspaceRole;
}

export interface BoardSummary {
  id: string;
  name: string;
  role: Role;
  workspaceId: string | null;
}

export interface WorkspaceDetail {
  workspace: { id: string; name: string };
  role: WorkspaceRole;
  members: Array<Person & { role: WorkspaceRole }>;
  boards: BoardSummary[];
}

export interface BoardMembers {
  members: Array<Person & { role: Role }>;
  workspace: { id: string; name: string | null; access: WorkspaceAccess } | null;
}

export const listWorkspaces = () =>
  api<{ workspaces: WorkspaceSummary[]; sharedBoards: BoardSummary[] }>('/api/workspaces');

export const createWorkspace = (name: string) =>
  api<{ workspace: WorkspaceSummary }>('/api/workspaces', { method: 'POST', body: { name } });

export const getWorkspace = (id: string) => api<WorkspaceDetail>(`/api/workspaces/${id}`);

export const renameWorkspace = (id: string, name: string) =>
  api(`/api/workspaces/${id}`, { method: 'PATCH', body: { name } });

export const addWorkspaceMember = (id: string, email: string, role: WorkspaceRole) =>
  api(`/api/workspaces/${id}/members`, { method: 'POST', body: { email, role } });

export const setWorkspaceMemberRole = (id: string, userId: string, role: WorkspaceRole) =>
  api(`/api/workspaces/${id}/members/${userId}`, { method: 'PATCH', body: { role } });

export const removeWorkspaceMember = (id: string, userId: string) =>
  api(`/api/workspaces/${id}/members/${userId}`, { method: 'DELETE' });

export const createBoard = (workspaceId: string, name: string) =>
  api<{ board: BoardSummary }>(`/api/workspaces/${workspaceId}/boards`, { method: 'POST', body: { name } });

export const deleteBoard = (boardId: string) => api(`/api/boards/${boardId}`, { method: 'DELETE' });

export const updateBoard = (boardId: string, change: { name?: string; workspaceAccess?: WorkspaceAccess }) =>
  api(`/api/boards/${boardId}`, { method: 'PATCH', body: change });

export const getBoardMembers = (boardId: string) => api<BoardMembers>(`/api/boards/${boardId}/members`);

export const setBoardMember = (boardId: string, email: string, role: Role) =>
  api(`/api/boards/${boardId}/members`, { method: 'PUT', body: { email, role } });

export const removeBoardMember = (boardId: string, userId: string) =>
  api(`/api/boards/${boardId}/members/${userId}`, { method: 'DELETE' });

/** What each role means, in the words the UI uses. */
export const ROLE_LABELS: Record<Role, string> = {
  owner: 'Owner',
  editor: 'Can edit',
  commenter: 'Can comment',
  viewer: 'Can view',
};

export const WORKSPACE_ACCESS_LABELS: Record<WorkspaceAccess, string> = {
  editor: 'can edit',
  commenter: 'can comment',
  viewer: 'can view',
  none: 'have no access',
};
