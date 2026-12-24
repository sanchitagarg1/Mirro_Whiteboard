import { ROLES } from '@mirro/shared';

/** Placeholder page for the skeleton. Replaced by the router and board in later steps. */
export function App() {
  return (
    <main className="shell">
      <h1>Mirro</h1>
      <p>A realtime whiteboard with an AI facilitator. This is the project skeleton; the board arrives in phase P2.</p>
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
