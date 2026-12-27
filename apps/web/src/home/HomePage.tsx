import { WS_PATHS } from '@mirro/shared';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { logOut, useAccount } from '../lib/account';
import { api } from '../lib/api';
import { EchoConnection, type EchoStatus } from '../lib/echo-connection';
import { webSocketUrl } from '../lib/server-url';
import { LogoMark } from '../ui/icons';
import { Dashboard } from './Dashboard';

/** The start page: sign-in state, test boards in eval mode, and a live connection check. Board lists come next. */
export function HomePage() {
  const account = useAccount();
  const [evalMode, setEvalMode] = useState<boolean | null>(null);
  useEffect(() => {
    api<{ evalMode: boolean }>('/api/config')
      .then((config) => setEvalMode(config.evalMode))
      .catch(() => setEvalMode(false));
  }, []);

  return (
    <main className="home">
      <section className="hero">
        <span className="hero-mark">
          <LogoMark />
        </span>
        <h1>Mirro</h1>
        <p className="tagline">A realtime whiteboard with an AI facilitator.</p>
        <p className="hero-sub muted">
          Sticky notes, shapes and live cursors for the whole team, with an AI that groups ideas, draws diagrams and
          writes the summary.
        </p>
        {account.status === 'signed-out' && (
          <p className="button-row hero-actions">
            <a className="button primary" href="/signup">
              Create an account
            </a>
            <a className="button" href="/login">
              Log in
            </a>
          </p>
        )}
      </section>
      {account.status === 'signed-in' && (
        <div className="home-stack">
          <section className="card account-card" aria-labelledby="account-heading">
            <h2 id="account-heading">Signed in</h2>
            <p>
              <strong>{account.user.name}</strong> <span className="muted">{account.user.email}</span>
            </p>
            <button className="button" type="button" onClick={() => void logOut()}>
              Log out
            </button>
          </section>
          <Dashboard />
        </div>
      )}
      <div className="home-grid">
        {evalMode && (
          // Section 3's test page. Only when EVAL_MODE is on (local use and the graders' tests); off when hosted publicly.
          <section className="card" aria-labelledby="testing-heading">
            <h2 id="testing-heading">Testing</h2>
            <p className="muted">
              Try every role without accounts: a throwaway board with four ready-made people (owner, editor, commenter,
              viewer), each with a link and a QR code for phones. Deleted after 7 days. Shown because EVAL_MODE is on.
            </p>
            <a className="button card-action" href="/test">
              Create a test board
            </a>
          </section>
        )}
        <ConnectionCard />
      </div>
    </main>
  );
}

/** Live connection check (P0): useful on a phone or through the tunnel to see that WebSockets get through. */
function ConnectionCard() {
  const [connection] = useState(() => new EchoConnection(webSocketUrl(WS_PATHS.echo)));
  const status = useSyncExternalStore(connection.subscribe, connection.getStatus);

  useEffect(() => {
    connection.start();
    const onOnline = () => connection.retryNow();
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('online', onOnline);
      connection.stop();
    };
  }, [connection]);

  return (
    <section className="card" aria-labelledby="connection-heading">
      <h2 id="connection-heading">Connection to this server</h2>
      <dl className="facts">
        <dt>Live socket</dt>
        <dd>
          <StatusPill status={status} />
        </dd>
        <dt>Address</dt>
        <dd>
          <code>{window.location.host}</code>
        </dd>
        <dt>Transport</dt>
        <dd>
          <code>{webSocketUrl(WS_PATHS.echo).split(':')[0]}</code>{' '}
          {window.location.protocol === 'https:' ? '(encrypted)' : '(not encrypted)'}
        </dd>
        <dt>Secure context</dt>
        <dd>
          {window.isSecureContext ? 'yes' : 'no (plain http on a network address; some browser features are off)'}
        </dd>
      </dl>
    </section>
  );
}

function StatusPill({ status }: { status: EchoStatus }) {
  switch (status.state) {
    case 'open':
      return (
        <span className="pill pill-live" role="status">
          Connected{status.latencyMs === null ? '' : ` · ${status.latencyMs} ms round trip`}
        </span>
      );
    case 'connecting':
      return (
        <span className="pill pill-connecting" role="status">
          Connecting{status.attempt > 1 ? ` (attempt ${status.attempt})` : ''}…
        </span>
      );
    case 'waiting':
      return (
        <span className="pill pill-offline" role="status">
          Disconnected · retrying in {Math.round(status.retryInMs / 1000)} s
        </span>
      );
    case 'stopped':
      return (
        <span className="pill" role="status">
          Not started
        </span>
      );
  }
}
