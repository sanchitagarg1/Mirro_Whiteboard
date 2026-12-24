import { type FormEvent, useEffect, useState } from 'react';
import { friendlyError } from '../lib/errors';
import { navigate } from '../lib/router';
import {
  type BoardSummary,
  createWorkspace,
  listWorkspaces,
  ROLE_LABELS,
  type WorkspaceSummary,
} from '../lib/workspaces';

/** The signed-in start page: your workspaces, a new one, and boards shared with you directly. */
export function Dashboard() {
  const [data, setData] = useState<{ workspaces: WorkspaceSummary[]; sharedBoards: BoardSummary[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    listWorkspaces()
      .then(setData)
      .catch((caught: unknown) => setError(friendlyError(caught)));
  }, []);

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name') ?? '');
    try {
      const { workspace } = await createWorkspace(name);
      navigate(`/w/${workspace.id}`);
    } catch (caught) {
      setError(friendlyError(caught));
    }
  }

  return (
    <>
      <section className="card" aria-labelledby="workspaces-heading">
        <h2 id="workspaces-heading">Your workspaces</h2>
        {!data && !error && <p className="muted">Loading…</p>}
        {data && (
          <ul className="tile-list">
            {data.workspaces.map((workspace) => (
              <li key={workspace.id}>
                <a className="tile" href={`/w/${workspace.id}`}>
                  <strong>{workspace.name}</strong>
                  <span className="muted">{workspace.role === 'owner' ? 'Owner' : 'Member'}</span>
                </a>
              </li>
            ))}
          </ul>
        )}
        <form className="inline-form" onSubmit={onCreate}>
          <label>
            New workspace
            <input name="name" required maxLength={80} placeholder="Team or project name" />
          </label>
          <button className="button" type="submit">
            Create workspace
          </button>
        </form>
      </section>
      {data && data.sharedBoards.length > 0 && (
        <section className="card" aria-labelledby="shared-heading">
          <h2 id="shared-heading">Shared with you</h2>
          <ul className="tile-list">
            {data.sharedBoards.map((board) => (
              <li key={board.id}>
                <a className="tile" href={`/board/${board.id}`}>
                  <strong>{board.name}</strong>
                  <span className="muted">{ROLE_LABELS[board.role]}</span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
