import { COOKIE_SESSION_TOKEN } from '@mirro/shared';
import { type FormEvent, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { BoardCanvas } from '../canvas/BoardCanvas';
import { ApiError, api, type Me } from '../lib/api';
import { navigate } from '../lib/router';
import { boardToken, forgetBoardToken, setBoardToken, urlToken } from '../lib/url-token';
import { updateBoard } from '../lib/workspaces';
import { mountAccessibleList } from './accessible-list';
import { BoardSession, type ConnectionState, type Participant } from './board-session';
import { JoinView } from './JoinView';
import { SharePanel } from './SharePanel';

type Problem = { title: string; detail: string };

/**
 * `/board/{id}`. The tab's own link token wins (section 3: tabs opened from links are separate people); without one
 * the board opens with the browser's sign-in, and someone signed out is sent to log in first.
 */
export function BoardPage({ boardId }: { boardId: string }) {
  const [tabToken, setTabToken] = useState(() => boardToken(boardId));
  /** A share link's token is not an identity: the person joins first (as themselves, or as a guest). */
  const joining = tabToken?.startsWith('msh_') === true;
  const [me, setMe] = useState<Me | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  /** Bumped to start a fresh connection and document (after the server ended ours because access changed). */
  const [generation, setGeneration] = useState(0);

  const loadMe = useCallback(async (): Promise<Me | null> => {
    try {
      return await api<Me>(`/api/boards/${boardId}/me`, { token: tabToken });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401 && tabToken) {
        forgetBoardToken(boardId);
        setProblem({
          title: 'This link no longer works',
          detail: 'Its token is invalid or has expired. Ask for a new link.',
        });
      } else if (error instanceof ApiError && error.status === 401 && urlToken.rejected) {
        setProblem({
          title: 'This link cannot be used',
          detail:
            'It carried a kind of token that is not allowed in links, so it was ignored. Sign in, or open a board link you were given.',
        });
      } else if (error instanceof ApiError && error.status === 401) {
        navigate(`/login?next=${encodeURIComponent(`/board/${boardId}`)}`);
      } else if (error instanceof ApiError && error.status === 404 && tabToken?.startsWith('mgu_')) {
        setProblem({
          title: 'You no longer have access to this board',
          detail: 'The link you joined with was revoked or has expired. Ask for a new link.',
        });
      } else if (error instanceof ApiError && error.status === 404) {
        setProblem({
          title: 'Board not found',
          detail: tabToken
            ? 'It may have been deleted (test boards are removed after 7 days).'
            : 'It does not exist, or you do not have access. Ask one of its owners to add you.',
        });
      } else {
        setProblem({ title: 'Could not reach the server', detail: 'Check your connection and reload the page.' });
      }
      return null;
    }
  }, [boardId, tabToken]);

  useEffect(() => {
    if (joining) return;
    let cancelled = false;
    void loadMe().then((result) => !cancelled && result && setMe(result));
    return () => {
      cancelled = true;
    };
  }, [loadMe, joining]);

  const onJoined = useCallback(
    (guestToken: string | undefined) => {
      if (guestToken) setBoardToken(boardId, guestToken);
      else forgetBoardToken(boardId); // the account joined: its sign-in opens the board from now on
      setTabToken(guestToken ?? null);
    },
    [boardId],
  );
  const onInvalidLink = useCallback(() => {
    forgetBoardToken(boardId);
    setProblem({ title: 'This link no longer works', detail: 'It was revoked or has expired. Ask for a new link.' });
  }, [boardId]);

  /** The server changed our access (section 5): re-check, then carry on, reconnect fresh, or say it is gone. */
  const onAccessChange = useCallback(
    async (change: 'closed' | 'updated') => {
      const next = await loadMe().catch(() => null);
      if (!next) {
        setMe(null);
        setProblem({
          title: 'You no longer have access to this board',
          detail: 'One of its owners changed who can open it, or it was deleted.',
        });
        return;
      }
      setMe((previous) => {
        if (change === 'closed' || previous?.canEdit !== next.canEdit) setGeneration((n) => n + 1);
        return next;
      });
    },
    [loadMe],
  );

  if (problem) return <Message title={problem.title}>{problem.detail}</Message>;
  if (joining && tabToken) {
    return <JoinView boardId={boardId} token={tabToken} onJoined={onJoined} onInvalid={onInvalidLink} />;
  }
  if (!me) {
    return <Message title="Opening the board…">Checking your access.</Message>;
  }
  return (
    <BoardView
      key={generation}
      boardId={boardId}
      token={tabToken ?? COOKIE_SESSION_TOKEN}
      me={me}
      onMeChange={setMe}
      onAccessChange={onAccessChange}
    />
  );
}

function BoardView({
  boardId,
  token,
  me,
  onMeChange,
  onAccessChange,
}: {
  boardId: string;
  token: string;
  me: Me;
  onMeChange: (me: Me) => void;
  onAccessChange: (change: 'closed' | 'updated') => void;
}) {
  const [session, setSession] = useState<BoardSession | null>(null);
  const [sharing, setSharing] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    const created = new BoardSession(boardId, token);
    setSession(created);
    return () => created.destroy();
  }, [boardId, token]);

  useEffect(() => session?.onAccessChange(onAccessChange), [session, onAccessChange]);

  useEffect(() => {
    if (!session || !listRef.current) return;
    return mountAccessibleList(session.doc, listRef.current);
  }, [session]);

  const name = me.board?.name ?? `Board ${boardId.slice(0, 8)}`;
  const rename = async (next: string) => {
    await updateBoard(boardId, { name: next }).catch(() => undefined);
    if (me.board) onMeChange({ ...me, board: { ...me.board, name: next } });
  };

  return (
    <div className="board-page">
      <header className="board-bar">
        <a className="brand" href="/">
          Mirro
        </a>
        <BoardTitle name={name} canRename={me.canEdit && token === COOKIE_SESSION_TOKEN} onRename={rename} />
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
        {me.canManage && !me.board?.isEval && (
          <button type="button" className="button primary compact" onClick={() => setSharing(true)}>
            Share
          </button>
        )}
      </header>

      <main className="board-stage">
        <h1 className="visually-hidden">{name}</h1>
        {session && <BoardCanvas session={session} canEdit={me.canEdit} userId={me.user.id} />}
      </main>

      <ul ref={listRef} className="visually-hidden" aria-label="Objects on this board" data-testid="board-objects" />
      {sharing && <SharePanel boardId={boardId} onClose={() => setSharing(false)} />}
    </div>
  );
}

/** The board's name; editors rename it by clicking it. */
function BoardTitle({
  name,
  canRename,
  onRename,
}: {
  name: string;
  canRename: boolean;
  onRename: (name: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!canRename) return <span className="board-title">{name}</span>;
  if (!editing) {
    return (
      <button type="button" className="board-title as-text" title="Rename the board" onClick={() => setEditing(true)}>
        {name}
      </button>
    );
  }
  return (
    <form
      className="board-title-form"
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const next = String(new FormData(event.currentTarget).get('name') ?? '').trim();
        if (!next) return setError('Enter a name.');
        onRename(next);
        setEditing(false);
      }}
    >
      <RenameInput
        label="Board name"
        defaultValue={name}
        onCancel={() => setEditing(false)}
        onBlur={(input) => input.form?.requestSubmit()}
      />
      {error && <span className="error">{error}</span>}
    </form>
  );
}

/** A name field that takes focus when it appears (the user just asked to rename); Escape cancels. */
export function RenameInput({
  label,
  defaultValue,
  onCancel,
  onBlur,
}: {
  label: string;
  defaultValue: string;
  onCancel: () => void;
  onBlur?: (input: HTMLInputElement) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <input
      ref={ref}
      name="name"
      aria-label={label}
      defaultValue={defaultValue}
      required
      maxLength={80}
      onKeyDown={(event) => event.key === 'Escape' && onCancel()}
      onBlur={(event) => onBlur?.(event.currentTarget)}
    />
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
    <span
      className={`pill pill-${snapshot.state}`}
      role="status"
      data-state={snapshot.state}
      data-unsynced={snapshot.unsynced}
    >
      {STATE_LABEL[snapshot.state]}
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
