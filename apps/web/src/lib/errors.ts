import { ApiError } from './api';

/** A short sentence for an API failure, for `role="alert"` messages. */
export function friendlyError(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Could not reach the server. Check the connection and try again.';
  if (error.status === 429) return 'Too many requests. Wait a moment and try again.';
  const text = error.issues?.[0]?.message ?? error.message;
  if (!text) return 'Something went wrong.';
  const sentence = `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}
