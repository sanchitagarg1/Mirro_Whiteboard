import { getObjects } from '@mirro/shared';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError, api, type Me } from '../lib/api';
import { boardToken, forgetBoardToken, urlToken } from '../lib/url-token';
import { mountAccessibleList } from './accessible-list';
import { BoardSession, type ConnectionState, type Participant } from './board-session';

type Problem = { title: string; detail: string };

/** `/board/{id}`: needs a token this tab received through a board link (or, from P3, a signed-in session). */
export function BoardPage({ boardId }: { boardId: string }) {
  const [token] = useState(() => boardToken(boardId));
  const [me, setMe] = useState<Me | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    api<Me>(`/api/boards/${boardId}/me`, { token })
      .then((result) => !cancelled && setMe(result))
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 401) {
          forgetBoardToken(boardId);
          setProblem({
            title: 'This link no longer works',
            detail: 'The token in it is invalid or has expired. Ask for a new link.',
          });
        } else if (error instanceof ApiError && error.status === 404) {
          setProblem({
            title: 'Board not found',
            detail: 'It may have been deleted (test boards are removed after 7 days).',
          });
        } else {
          setProblem({ title: 'Could not reach the server', detail: 'Check your connection and reload the page.' });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [boardId, token]);

  if (!token) {
    return (
      <Message title="You need a link to open this board">
        {urlToken.rejected
          ? 'This link carried a kind of token that cannot be used in a link, so it was ignored.'
          : 'Board links include an access token. Open the link you were given again, in this tab.'}{' '}
        For testing, create a board with four ready-made users on the <a href="/test">test page</a>.
      </Message>
    );
  }
  if (problem) return <Message title={problem.title}>{problem.detail}</Message>;
  if (!me) return <Message title="Opening the board…">Checking your access.</Message>;
  return <BoardView boardId={boardId} token={token} me={me} />;
}

function BoardView({ boardId, token, me }: { boardId: string; token: string; me: Me }) {
  const [session, setSession] = useState<BoardSession | null>(null);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    const created = new BoardSession(boardId, token);
    setSession(created);
    return () => created.destroy();
  }, [boardId, token]);

  useEffect(() => {
    if (!session || !listRef.current) return;
    return mountAccessibleList(session.doc, listRef.current);
  }, [session]);

  return (
    <div className="board-page">
      <header className="board-bar">
        <a className="brand" href="/">
          Mirro
        </a>
        <span className="board-title">Board {boardId.slice(0, 8)}</span>
        <span className="spacer" />
        {session && <ConnectionBadge session={session} />}
        <span className="you" title="You">
          <Avatar name={me.user.name} color={me.user.color} />
          <span>
            {me.user.name} <span className="muted">· {me.role}</span>
          </span>
        </span>
        {!me.canEdit && <span className="badge">Read-only</span>}
        {session && <Participants session={session} />}
      </header>

      <main className="board-stage">
        <section className="empty-state" aria-live="polite">
          <h1>Board connected</h1>
          <p>
            {session ? <ObjectCount session={session} /> : 'Loading…'} The canvas that draws them arrives in the next
            build step.
          </p>
          <p className="muted">
            {me.canEdit
              ? 'You can edit this board. Changes made through the API appear here live.'
              : `As a ${me.role} you can see everything but not change the board.`}
          </p>
        </section>
      </main>

      <ul ref={listRef} className="visually-hidden" aria-label="Objects on this board" data-testid="board-objects" />
    </div>
  );
}

const STATE_LABEL: Record<ConnectionState, string> = {
  connecting: 'Connecting…',
  live: 'Live',
  reconnecting: 'Reconnecting…',
  offline: 'Offline',
  refused: 'Access refused',
};

function ConnectionBadge({ session }: { session: BoardSession }) {
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  return (
    <span className={`pill pill-${snapshot.state}`} role="status" data-state={snapshot.state}>
      {STATE_LABEL[snapshot.state]}
    </span>
  );
}

function ObjectCount({ session }: { session: BoardSession }) {
  const count = useSyncExternalStore(
    (onChange) => {
      session.doc.on('update', onChange);
      return () => session.doc.off('update', onChange);
    },
    () => getObjects(session.doc).length,
  );
  return (
    <span data-testid="object-count">
      {count === 0 ? 'No objects yet.' : `${count} object${count === 1 ? '' : 's'} on this board.`}
    </span>
  );
}

function Participants({ session }: { session: BoardSession }) {
  const people: Participant[] = useSyncExternalStore(session.subscribeParticipants, session.getParticipants);
  if (people.length === 0) return <span className="muted here-now">Only you here</span>;
  return (
    <ul className="here-now" aria-label="Also here" data-testid="participants">
      {people.map(({ clientId, user }) => (
        <li key={clientId}>
          <Avatar name={user.name} color={user.color} />
        </li>
      ))}
    </ul>
  );
}

export function Avatar({ name, color }: { name: string; color: string }) {
  const initials = name
    .split(/\s+/)
    .map((part) => part[0] ?? '')
    .join('')
    .slice(0, 2)
    .toUpperCase();
  return (
    <span className="avatar" style={{ background: color }} title={name} data-name={name}>
      {initials}
    </span>
  );
}

function Message({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="shell">
      <h1>{title}</h1>
      <p>{children}</p>
      <p>
        <a href="/">Back to the start page</a>
      </p>
    </main>
  );
}
