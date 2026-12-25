import { ApiError, api } from './api';

/** Version history (section 5). `token`: the tab's own token (guests, eval links), or null for the sign-in. */
export type VersionKind = 'auto' | 'manual' | 'pre-ai' | 'pre-restore';

export interface Version {
  id: string;
  name: string | null;
  kind: VersionKind;
  objectCount: number | null;
  createdByName: string | null;
  createdAt: string;
}

export const listVersions = (boardId: string, token: string | null) =>
  api<{ versions: Version[] }>(`/api/boards/${boardId}/versions`, { token });

export const saveVersion = (boardId: string, token: string | null, name: string) =>
  api<{ version: Version }>(`/api/boards/${boardId}/versions`, { method: 'POST', token, body: { name } });

export const restoreVersion = (boardId: string, token: string | null, versionId: string) =>
  api<{ restored: { created: number; deleted: number; changed: number } }>(
    `/api/boards/${boardId}/versions/${versionId}/restore`,
    { method: 'POST', token },
  );

/** A version's Yjs state, to draw it read-only exactly like the board. */
export async function versionState(boardId: string, token: string | null, versionId: string): Promise<Uint8Array> {
  const response = await fetch(`/api/boards/${boardId}/versions/${versionId}/state`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) throw new ApiError(response.status, 'error', 'could not load the version');
  return new Uint8Array(await response.arrayBuffer());
}

/** How a version is named in the list. */
export function versionLabel(version: Version): string {
  if (version.name) return version.name;
  switch (version.kind) {
    case 'auto':
      return 'Automatic';
    case 'pre-restore':
      return 'Before a restore';
    case 'pre-ai':
      return 'Before an AI change';
    default:
      return 'Saved version';
  }
}
