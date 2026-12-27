import { type FormEvent, useState } from 'react';
import { logIn, safeNext, signUp } from '../lib/account';
import { ApiError } from '../lib/api';
import { navigate } from '../lib/router';
import { LogoMark } from '../ui/icons';

/** Log in and sign up (section 2, M1). Plain forms, so password managers and phone keyboards work as expected. */
export function AuthPage({ mode }: { mode: 'login' | 'signup' }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const query = new URLSearchParams(window.location.search);
  const next = safeNext(query.get('next'));
  const nextParam = next === '/' ? '' : `?next=${encodeURIComponent(next)}`;
  const signingUp = mode === 'signup';

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const field = (name: string) => String(form.get(name) ?? '');
    setPending(true);
    setError(null);
    try {
      if (signingUp) await signUp(field('name'), field('email'), field('password'));
      else await logIn(field('email'), field('password'));
      navigate(next);
    } catch (caught) {
      setError(describe(caught, signingUp));
      setPending(false);
    }
  }

  return (
    <main className="auth">
      <h1 className="auth-brand">
        <a href="/" className="brand-link">
          <LogoMark />
          Mirro
        </a>
      </h1>
      <section className="card auth-card" aria-labelledby="auth-heading">
        <h2 id="auth-heading" className="auth-title">
          {signingUp ? 'Create your account' : 'Log in'}
        </h2>
        <p className="muted auth-sub">
          {signingUp
            ? 'Make boards, invite people and run sessions with the AI facilitator.'
            : 'Welcome back. Your boards are where you left them.'}
        </p>
        <form className="form" onSubmit={onSubmit}>
          {signingUp && (
            <label>
              Your name
              <input name="name" autoComplete="name" required maxLength={60} />
            </label>
          )}
          <label>
            Email
            <input name="email" type="email" autoComplete="email" required maxLength={254} />
          </label>
          <label>
            Password
            <input
              name="password"
              type="password"
              autoComplete={signingUp ? 'new-password' : 'current-password'}
              required
              minLength={signingUp ? 8 : undefined}
              maxLength={200}
              aria-describedby={signingUp ? 'password-hint' : undefined}
            />
          </label>
          {signingUp && (
            <p id="password-hint" className="muted hint">
              At least 8 characters.
            </p>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <button className="button primary" type="submit" disabled={pending}>
            {pending ? 'One moment…' : signingUp ? 'Create account' : 'Log in'}
          </button>
        </form>
        <p className="muted switch">
          {signingUp ? (
            <>
              Already have an account? <a href={`/login${nextParam}`}>Log in</a>
            </>
          ) : (
            <>
              New here? <a href={`/signup${nextParam}`}>Create an account</a>
            </>
          )}
        </p>
      </section>
    </main>
  );
}

function describe(error: unknown, signingUp: boolean): string {
  if (!(error instanceof ApiError)) return 'Could not reach the server. Check the connection and try again.';
  if (error.status === 401) return 'Wrong email or password.';
  if (error.status === 409) return 'An account with this email already exists. Log in instead.';
  if (error.status === 429) return 'Too many attempts. Wait a few minutes and try again.';
  const first = error.issues?.[0]?.message;
  if (first) return `${first.charAt(0).toUpperCase()}${first.slice(1)}.`;
  return signingUp ? 'Could not create the account.' : 'Could not log in.';
}
