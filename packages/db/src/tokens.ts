import { createHash, randomBytes } from 'node:crypto';

/**
 * Bearer tokens: 32 random bytes (256 bits), base64url, with a short prefix that says what kind of token it is.
 * The prefix lets the browser and logs tell tokens apart and lets the server reject a session token placed in a URL
 * before touching the database (section 1: only eval and share-link tokens are accepted from a URL).
 *
 * Only the SHA-256 hash is stored. A slow password hash is not needed: the token is random and long, so the hash
 * cannot be brute-forced, and a fast hash keeps every request cheap.
 */
export const TOKEN_PREFIXES = { eval: 'mev_', share: 'msh_', session: 'mss_', guest: 'mgu_' } as const;
export type TokenKind = keyof typeof TOKEN_PREFIXES;

export function newToken(kind: TokenKind): { token: string; hash: string } {
  const token = `${TOKEN_PREFIXES[kind]}${randomBytes(32).toString('base64url')}`;
  return { token, hash: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The kind a token claims by its prefix, or undefined. The database row is still the authority. */
export function tokenKindOf(token: string): TokenKind | undefined {
  return (Object.keys(TOKEN_PREFIXES) as TokenKind[]).find((kind) => token.startsWith(TOKEN_PREFIXES[kind]));
}

/** The browser session cookie (P3): HttpOnly, so page scripts never see it; also sent on WebSocket handshakes. */
export const SESSION_COOKIE = 'mirro_session';

/** One cookie's value from a `Cookie` header, or undefined (also for a malformed value). */
export function readCookieHeader(header: string | null | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0 || part.slice(0, at).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(at + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Reads `Authorization: Bearer <token>`. Returns undefined for a missing or malformed header. */
export function bearerToken(header: string | undefined): string | undefined {
  const match = header?.match(/^Bearer ([A-Za-z0-9_-]{8,200})$/);
  return match?.[1];
}
