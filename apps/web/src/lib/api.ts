/** Calls the server with relative URLs (section 3: the same build works on localhost, a LAN address or a tunnel). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Per-field problems of a 400 answer, e.g. `[{ path: 'password', message: 'use at least 8 characters' }]`. */
    readonly issues?: Array<{ path: string; message: string }>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function api<T>(
  path: string,
  { method = 'GET', token, body }: { method?: string; token?: string | null; body?: unknown } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!response.ok) {
    const issues = Array.isArray(data.issues) ? (data.issues as Array<{ path: string; message: string }>) : undefined;
    throw new ApiError(
      response.status,
      String(data.error ?? 'error'),
      String(data.message ?? response.statusText),
      issues,
    );
  }
  return data as T;
}

export interface Me {
  user: { id: string; name: string; color: string };
  role: 'owner' | 'editor' | 'commenter' | 'viewer';
  canEdit: boolean;
  canComment: boolean;
  /** Owners: members, workspace access, share links. */
  canManage: boolean;
  board: {
    id: string;
    name: string;
    isEval: boolean;
    workspace: { id: string; name: string | null } | null;
    workspaceAccess: 'editor' | 'commenter' | 'viewer' | 'none';
  } | null;
}

export interface EvalSession {
  board_id: string;
  owner_token: string;
  editor_token: string;
  commenter_token: string;
  viewer_token: string;
}
