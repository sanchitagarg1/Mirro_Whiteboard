import { type FormEvent, useEffect, useState } from 'react';
import { useAccount } from '../lib/account';
import { ApiError } from '../lib/api';
import { friendlyError } from '../lib/errors';
import { inspectShareLink, joinShareLink, type LinkPreview, ROLE_LABELS } from '../lib/workspaces';

/**
 * Opening a share link (section 3): shows what it grants, then joins. Signed in: as yourself. Otherwise as a guest by
 * typing a name, without signing up; the guest gets a token for this board, kept in this tab only.
 */
export function JoinView({
  boardId,
  token,
  onJoined,
  onInvalid,
}: {
  boardId: string;
  token: string;
  /** Joined: `guestToken` for a guest; undefined when the signed-in account joined (it then uses its sign-in). */
  onJoined: (guestToken: string | undefined) => void;
  onInvalid: () => void;
}) {
  const account = useAccount();
  const [preview, setPreview] = useState<LinkPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    inspectShareLink(token)
      .then((result) => (result.boardId === boardId ? setPreview(result) : onInvalid()))
      .catch((caught: unknown) => {
        if (caught instanceof ApiError && (caught.status === 404 || caught.status === 400)) onInvalid();
        else setError(friendlyError(caught));
      });
  }, [boardId, token, onInvalid]);

  async function join(name?: string) {
    setPending(true);
    setError(null);
    try {
      const result = await joinShareLink(token, name);
      onJoined(result.as === 'guest' ? result.token : undefined);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 404) onInvalid();
      else setError(friendlyError(caught));
      setPending(false);
    }
  }

  if (!preview) {
    return (
      <main className="shell narrow">
        <p className="muted">{error ?? 'Opening the link…'}</p>
      </main>
    );
  }

  const grants = ROLE_LABELS[preview.role].toLowerCase();
  return (
    <main className="shell narrow">
      <h1>
        <a href="/" className="brand-link">
          Mirro
        </a>
      </h1>
      <section className="card" aria-labelledby="join-heading">
        <h2 id="join-heading">Join “{preview.boardName}”</h2>
        <p>
          With this link you {grants}
          {preview.expiresAt ? ` until ${new Date(preview.expiresAt).toLocaleString()}` : ''}.
        </p>
        {account.status === 'signed-in' ? (
          <button className="button primary" type="button" disabled={pending} onClick={() => void join()}>
            Join as {account.user.name}
          </button>
        ) : (
          <form
            className="form"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              void join(String(new FormData(event.currentTarget).get('name') ?? ''));
            }}
          >
            <label>
              Your name
              <input
                name="name"
                autoComplete="name"
                required
                maxLength={60}
                placeholder="Shown to others on the board"
              />
            </label>
            <button className="button primary" type="submit" disabled={pending}>
              Join as a guest
            </button>
            <p className="muted switch">
              Have an account? <a href={`/login?next=${encodeURIComponent(`/board/${boardId}`)}`}>Log in</a> to join as
              yourself.
            </p>
          </form>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </section>
    </main>
  );
}
