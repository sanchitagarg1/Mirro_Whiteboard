/** Board roles, from most to least privileged (section 2, M1). Permissions per role arrive with `can()` in P1. */
export const ROLES = ['owner', 'editor', 'commenter', 'viewer'] as const;

export type Role = (typeof ROLES)[number];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** The more privileged of two roles (either may be missing). */
export function higherRole(a: Role | null | undefined, b: Role | null | undefined): Role | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return ROLES.indexOf(a) <= ROLES.indexOf(b) ? a : b;
}

/** Workspace roles (P3): owners manage the workspace and own every board in it; members get each board's access. */
export const WORKSPACE_ROLES = ['owner', 'member'] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

/**
 * What everyone in a board's workspace may do on it. `none` keeps the board to the people added to it directly.
 * The default for a new board is `editor`: a team's boards are open to the team, like a shared folder.
 */
export const WORKSPACE_ACCESS = ['editor', 'commenter', 'viewer', 'none'] as const;
export type WorkspaceAccess = (typeof WORKSPACE_ACCESS)[number];

/** The board role a workspace membership gives. */
export function roleFromWorkspace(
  workspaceRole: WorkspaceRole | null | undefined,
  access: WorkspaceAccess,
): Role | null {
  if (workspaceRole === 'owner') return 'owner';
  if (workspaceRole === 'member' && access !== 'none') return access;
  return null;
}

/**
 * Why the server ended a live board connection after an access change (section 5: "live sockets are updated or
 * closed right away"). The client then re-checks its role and reconnects, or shows that access is gone.
 */
export const ACCESS_CLOSE_REASONS = { changed: 'access-changed', revoked: 'access-revoked' } as const;

/**
 * What a signed-in browser sends as its sync token: its session cookie is HttpOnly, so the page cannot read it, and
 * the server takes the session from the cookie on the WebSocket handshake instead (the Origin check guards that).
 */
export const COOKIE_SESSION_TOKEN = 'cookie-session';

/** Roles a share link can grant (section 5). Ownership is never handed out by link. */
export const SHARE_LINK_ROLES = ['editor', 'commenter', 'viewer'] as const;
export type ShareLinkRole = (typeof SHARE_LINK_ROLES)[number];
