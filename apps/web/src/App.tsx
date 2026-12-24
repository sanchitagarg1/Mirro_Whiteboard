import { ROLES, WS_PATHS } from '@mirro/shared';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { EchoConnection, type EchoStatus } from './lib/echo-connection';
import { webSocketUrl } from './lib/server-url';

/** Placeholder page for P0: proves the page, the API and a WebSocket all work through one address. */
export function App() {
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
    <main className="shell">
      <h1>Mirro</h1>
      <p>A realtime whiteboard with an AI facilitator. This is the project skeleton; the board arrives in phase P2.</p>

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

      <p className="muted">
        Roles loaded from <code>@mirro/shared</code>, which proves the browser bundle can import shared code:
      </p>
      <ul className="roles">
        {ROLES.map((role) => (
          <li key={role}>{role}</li>
        ))}
      </ul>
    </main>
  );
}

function StatusPill({ status }: { status: EchoStatus }) {
  switch (status.state) {
    case 'open':
      return (
        <span className="pill pill-ok" role="status">
          Connected{status.latencyMs === null ? '' : ` · ${status.latencyMs} ms round trip`}
        </span>
      );
    case 'connecting':
      return (
        <span className="pill pill-wait" role="status">
          Connecting{status.attempt > 1 ? ` (attempt ${status.attempt})` : ''}…
        </span>
      );
    case 'waiting':
      return (
        <span className="pill pill-bad" role="status">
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
