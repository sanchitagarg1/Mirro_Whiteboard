import { ROLES, type Role } from '@mirro/shared';
import { useEffect, useState } from 'react';
import { api, type EvalSession } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { useQrCode } from '../lib/qr';

const ROLE_HELP: Record<Role, string> = {
  owner: 'Can do everything, including sharing and deleting the board.',
  editor: 'Can create, change and delete objects.',
  commenter: 'Can see the board, comment and mention people.',
  viewer: 'Can only look.',
};

/**
 * `/test` (section 3), shown only when EVAL_MODE is on: one click creates a board with four users, then each role
 * can be opened in its own tab (each tab keeps its own token), copied, or scanned with a phone.
 */
export function TestPage() {
  const [evalMode, setEvalMode] = useState<boolean | null>(null);
  const [session, setSession] = useState<EvalSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ evalMode: boolean }>('/api/config')
      .then((config) => setEvalMode(config.evalMode))
      .catch(() => setError('Could not reach the server.'));
  }, []);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      setSession(await api<EvalSession>('/api/eval/session', { method: 'POST' }));
    } catch {
      setError('Creating the board failed. Is the server running with EVAL_MODE=true?');
    } finally {
      setBusy(false);
    }
  }

  if (evalMode === false) {
    return (
      <main className="shell">
        <h1>Test page unavailable</h1>
        <p>This server runs with EVAL_MODE off, so test boards cannot be created here.</p>
      </main>
    );
  }

  return (
    <main className="test-page">
      <section className="page-intro">
        <h1>Test board</h1>
        <p className="muted page-intro-text">
          Creates a board with four users, one per role. Open each role in its own tab to be four people at once: every
          tab keeps its own token and connects to the server separately.
        </p>
        <button type="button" className="button primary" onClick={create} disabled={busy || evalMode === null}>
          {busy ? 'Creating…' : session ? 'Create another 4-user test board' : 'Create a 4-user test board'}
        </button>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </section>
      {session && (
        <>
          <p className="muted" data-testid="board-id">
            Board <code>{session.board_id}</code>. Anyone with one of these links can open the board as that role. Test
            boards are deleted after 7 days.
          </p>
          <div className="role-grid">
            {ROLES.map((role) => (
              <RoleCard key={role} role={role} url={boardLink(session.board_id, session[`${role}_token`])} />
            ))}
          </div>
        </>
      )}
    </main>
  );
}

/** Links use this page's own origin, so they work on localhost, a LAN address or the tunnel URL alike. */
function boardLink(boardId: string, token: string): string {
  return `${window.location.origin}/board/${boardId}#token=${token}`;
}

function RoleCard({ role, url }: { role: Role; url: string }) {
  const qr = useQrCode(url);
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);

  async function copy() {
    setCopied((await copyText(url)) ? 'yes' : 'failed');
    window.setTimeout(() => setCopied(null), 2_000);
  }

  return (
    <section className="card role-card" data-role={role} aria-labelledby={`role-${role}`}>
      <h2 id={`role-${role}`}>{role[0]?.toUpperCase() + role.slice(1)}</h2>
      <p className="muted role-help">{ROLE_HELP[role]}</p>
      {/* Pushed to the bottom of the card, so the buttons, links and codes line up across all four. */}
      <div className="role-bottom">
        <div className="actions">
          <a
            className="button primary"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            data-testid={`open-${role}`}
          >
            Open in new tab
          </a>
          <button type="button" className="button" onClick={copy}>
            {copied === 'yes' ? 'Copied' : copied === 'failed' ? 'Copy failed: select the link below' : 'Copy link'}
          </button>
        </div>
        <input
          className="link"
          readOnly
          value={url}
          aria-label={`${role} link`}
          onFocus={(event) => event.target.select()}
        />
        <div className="qr-frame">
          {qr && (
            <img
              className="qr"
              src={qr}
              alt={`QR code to open the board as ${role} on a phone`}
              width={160}
              height={160}
            />
          )}
        </div>
      </div>
    </section>
  );
}
