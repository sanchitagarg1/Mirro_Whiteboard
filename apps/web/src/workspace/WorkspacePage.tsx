import { WORKSPACE_ROLES, type WorkspaceRole } from '@mirro/shared';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { Avatar, RenameInput } from '../board/BoardPage';
import { useAccount } from '../lib/account';
import { ApiError } from '../lib/api';
import { friendlyError } from '../lib/errors';
import { navigate } from '../lib/router';
import {
  addWorkspaceMember,
  createBoard,
  deleteBoard,
  getWorkspace,
  ROLE_LABELS,
  removeWorkspaceMember,
  renameWorkspace,
  setWorkspaceMemberRole,
  type WorkspaceDetail,
} from '../lib/workspaces';

const WORKSPACE_ROLE_LABELS: Record<WorkspaceRole, string> = { owner: 'Owner', member: 'Member' };

/** `/w/{id}`: a workspace's boards and members. Owners manage members and settings; everyone can create boards. */
export function WorkspacePage({ workspaceId }: { workspaceId: string }) {
  const account = useAccount();
  const [detail, setDetail] = useState<WorkspaceDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setDetail(await getWorkspace(workspaceId));
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 404) setMissing(true);
      else setError(friendlyError(caught));
    }
  }, [workspaceId]);

  useEffect(() => {
    if (account.status === 'signed-out') navigate(`/login?next=${encodeURIComponent(`/w/${workspaceId}`)}`);
    if (account.status === 'signed-in') void load();
  }, [account.status, load, workspaceId]);

  /** Runs a change, shows its error if any, and reloads the workspace. */
  const run = async (change: () => Promise<unknown>) => {
    setError(null);
    try {
      await change();
    } catch (caught) {
      setError(friendlyError(caught));
    }
    await load();
  };

  if (missing) {
    return (
      <main className="shell">
        <h1>Workspace not found</h1>
        <p>It does not exist, or you are not a member. Ask one of its owners to add you.</p>
        <p>
          <a href="/">Back to your workspaces</a>
        </p>
      </main>
    );
  }
  if (account.status !== 'signed-in' || !detail) {
    return (
      <main className="shell">
        <p className="muted">{error ?? 'Loading…'}</p>
      </main>
    );
  }

  const me = account.user;
  const isOwner = detail.role === 'owner';

  return (
    <main className="shell wide">
      <p>
        <a href="/">← Your workspaces</a>
      </p>
      <WorkspaceTitle
        name={detail.workspace.name}
        canRename={isOwner}
        onRename={(name) => run(() => renameWorkspace(workspaceId, name))}
      />
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      <section className="card" aria-labelledby="boards-heading">
        <h2 id="boards-heading">Boards</h2>
        {detail.boards.length === 0 ? (
          <p className="muted">No boards yet. Create the first one below.</p>
        ) : (
          <ul className="tile-list">
            {detail.boards.map((board) => (
              <li key={board.id} className="tile-row">
                <a className="tile" href={`/board/${board.id}`}>
                  <strong>{board.name}</strong>
                  <span className="muted">{ROLE_LABELS[board.role]}</span>
                </a>
                {board.role === 'owner' && (
                  <button
                    type="button"
                    className="button subtle"
                    aria-label={`Delete board ${board.name}`}
                    onClick={() => {
                      if (window.confirm(`Delete "${board.name}" for everyone? This cannot be undone.`)) {
                        void run(() => deleteBoard(board.id));
                      }
                    }}
                  >
                    Delete
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        <form
          className="inline-form"
          onSubmit={async (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            const name = String(new FormData(event.currentTarget).get('name') ?? '');
            try {
              const { board } = await createBoard(workspaceId, name);
              navigate(`/board/${board.id}`);
            } catch (caught) {
              setError(friendlyError(caught));
            }
          }}
        >
          <label>
            New board
            <input name="name" required maxLength={80} placeholder="Retro, roadmap, brainstorm…" />
          </label>
          <button className="button primary" type="submit">
            Create board
          </button>
        </form>
      </section>

      <section className="card" aria-labelledby="members-heading">
        <h2 id="members-heading">Members</h2>
        <p className="muted">
          Members open the workspace's boards with each board's workspace access (set in the board's Share dialog).
          Owners own every board here.
        </p>
        <ul className="member-list">
          {detail.members.map((member) => (
            <li key={member.userId} className="member-row">
              <Avatar name={member.name} color={member.color} />
              <span className="member-name">
                <span>
                  {member.name}
                  {member.userId === me.id && <span className="muted"> (you)</span>}
                </span>
                <span className="muted member-email">{member.email}</span>
              </span>
              {isOwner ? (
                <select
                  aria-label={`Role of ${member.name}`}
                  value={member.role}
                  onChange={(event) =>
                    void run(() =>
                      setWorkspaceMemberRole(workspaceId, member.userId, event.target.value as WorkspaceRole),
                    )
                  }
                >
                  {WORKSPACE_ROLES.map((role) => (
                    <option key={role} value={role}>
                      {WORKSPACE_ROLE_LABELS[role]}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="muted">{WORKSPACE_ROLE_LABELS[member.role]}</span>
              )}
              {member.userId === me.id ? (
                <button
                  type="button"
                  className="button subtle"
                  onClick={() =>
                    void run(async () => {
                      await removeWorkspaceMember(workspaceId, me.id);
                      navigate('/');
                    })
                  }
                >
                  Leave
                </button>
              ) : (
                isOwner && (
                  <button
                    type="button"
                    className="button subtle"
                    aria-label={`Remove ${member.name}`}
                    onClick={() => void run(() => removeWorkspaceMember(workspaceId, member.userId))}
                  >
                    Remove
                  </button>
                )
              )}
            </li>
          ))}
        </ul>
        {isOwner && (
          <form
            className="inline-form"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              const form = event.currentTarget;
              const data = new FormData(form);
              void run(async () => {
                await addWorkspaceMember(
                  workspaceId,
                  String(data.get('email') ?? ''),
                  data.get('role') as WorkspaceRole,
                );
                form.reset();
              });
            }}
          >
            <label>
              Add a member by email
              <input name="email" type="email" required placeholder="They need a Mirro account" />
            </label>
            <label>
              Role
              <select name="role" defaultValue="member">
                {WORKSPACE_ROLES.map((role) => (
                  <option key={role} value={role}>
                    {WORKSPACE_ROLE_LABELS[role]}
                  </option>
                ))}
              </select>
            </label>
            <button className="button" type="submit">
              Add member
            </button>
          </form>
        )}
      </section>
    </main>
  );
}

function WorkspaceTitle({
  name,
  canRename,
  onRename,
}: {
  name: string;
  canRename: boolean;
  onRename: (name: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  if (!editing) {
    return (
      <div className="title-row">
        <h1>{name}</h1>
        {canRename && (
          <button type="button" className="button subtle" onClick={() => setEditing(true)}>
            Rename
          </button>
        )}
      </div>
    );
  }
  return (
    <form
      className="inline-form title-form"
      onSubmit={(event) => {
        event.preventDefault();
        onRename(String(new FormData(event.currentTarget).get('name') ?? ''));
        setEditing(false);
      }}
    >
      <RenameInput label="Workspace name" defaultValue={name} onCancel={() => setEditing(false)} />
      <button className="button primary" type="submit">
        Save
      </button>
      <button className="button" type="button" onClick={() => setEditing(false)}>
        Cancel
      </button>
    </form>
  );
}
