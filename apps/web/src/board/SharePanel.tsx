import { ROLES, type Role, WORKSPACE_ACCESS, type WorkspaceAccess } from '@mirro/shared';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { friendlyError } from '../lib/errors';
import {
  type BoardMembers,
  getBoardMembers,
  ROLE_LABELS,
  removeBoardMember,
  setBoardMember,
  updateBoard,
  WORKSPACE_ACCESS_LABELS,
} from '../lib/workspaces';
import { Avatar } from './BoardPage';
import { ShareLinks } from './ShareLinks';

/**
 * Who can open this board (owners only): what everyone in the workspace may do, and people added directly by email.
 * Every change takes effect at once, also for people who have the board open. Share links are managed here too.
 */
export function SharePanel({ boardId, onClose }: { boardId: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<BoardMembers | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await getBoardMembers(boardId));
    } catch (caught) {
      setError(friendlyError(caught));
    }
  }, [boardId]);

  useEffect(() => {
    dialog.current?.showModal(); // modal: focus moves in, Escape closes, the page behind is inert
    void load();
  }, [load]);

  const run = async (change: () => Promise<unknown>) => {
    setError(null);
    try {
      await change();
    } catch (caught) {
      setError(friendlyError(caught));
    }
    await load();
  };

  return (
    <dialog ref={dialog} className="dialog" aria-labelledby="share-heading" onClose={onClose}>
      <div className="dialog-head">
        <h2 id="share-heading">Share this board</h2>
        <button type="button" className="button subtle" aria-label="Close" onClick={() => dialog.current?.close()}>
          ✕
        </button>
      </div>
      {!data && !error && <p className="muted">Loading…</p>}
      {data?.workspace && (
        <label className="field-row">
          <span>
            Everyone in <strong>{data.workspace.name}</strong>
          </span>
          <select
            value={data.workspace.access}
            onChange={(event) =>
              void run(() => updateBoard(boardId, { workspaceAccess: event.target.value as WorkspaceAccess }))
            }
          >
            {WORKSPACE_ACCESS.map((access) => (
              <option key={access} value={access}>
                {WORKSPACE_ACCESS_LABELS[access]}
              </option>
            ))}
          </select>
        </label>
      )}
      {data && (
        <>
          <h3>People added to this board</h3>
          <ul className="member-list">
            {data.members.map((member) => (
              <li key={member.userId} className="member-row">
                <Avatar name={member.name} color={member.color} />
                <span className="member-name">
                  {member.name}
                  <span className="muted member-email">{member.email}</span>
                </span>
                <select
                  aria-label={`Role of ${member.name}`}
                  value={member.role}
                  onChange={(event) =>
                    void run(() => setBoardMember(boardId, member.email ?? '', event.target.value as Role))
                  }
                >
                  {ROLES.map((role) => (
                    <option key={role} value={role}>
                      {ROLE_LABELS[role]}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="button subtle"
                  aria-label={`Remove ${member.name}`}
                  onClick={() => void run(() => removeBoardMember(boardId, member.userId))}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
          <form
            className="inline-form"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              const form = event.currentTarget;
              const fields = new FormData(form);
              void run(async () => {
                await setBoardMember(boardId, String(fields.get('email') ?? ''), fields.get('role') as Role);
                form.reset();
              });
            }}
          >
            <label>
              Add a person by email
              <input name="email" type="email" required placeholder="They need a Mirro account" />
            </label>
            <label>
              Role
              <select name="role" defaultValue="editor">
                {ROLES.map((role) => (
                  <option key={role} value={role}>
                    {ROLE_LABELS[role]}
                  </option>
                ))}
              </select>
            </label>
            <button className="button" type="submit">
              Add
            </button>
          </form>
          <ShareLinks boardId={boardId} />
        </>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </dialog>
  );
}
