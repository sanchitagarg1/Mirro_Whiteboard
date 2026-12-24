import {
  createAccount,
  createSession,
  type Database,
  EmailTakenError,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  normalizeEmail,
  resolveSession,
  revokeSession,
  verifyCredentials,
} from '@mirro/db';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { clearSessionCookie, requestToken, setSessionCookie } from './cookies';
import { sendError, sendInvalid } from './errors';
import { DEFAULT_RATE_LIMITS, RateLimiter, type RateLimits } from './rate-limit';

export interface AuthRoutesOptions {
  database: Database;
  limits?: Partial<RateLimits>;
}

// Trimmed first: phone keyboards often add a space after an autocompleted address.
const email = z.string().trim().max(254).pipe(z.email('enter a valid email address'));
const password = z
  .string()
  .min(MIN_PASSWORD_LENGTH, `use at least ${MIN_PASSWORD_LENGTH} characters`)
  .max(MAX_PASSWORD_LENGTH, `use at most ${MAX_PASSWORD_LENGTH} characters`);
const signupSchema = z.strictObject({
  email,
  password,
  name: z.string().trim().min(1, 'enter your name').max(60, 'use at most 60 characters'),
});
// Log-in does not apply the sign-up length rules: an old password that predates them must still work.
const loginSchema = z.strictObject({ email, password: z.string().min(1).max(MAX_PASSWORD_LENGTH) });

const TEN_MINUTES = 10 * 60 * 1000;

/**
 * Accounts (section 2, M1): sign up, log in, log out, who am I. The session token goes into an HttpOnly cookie and is
 * never put in a response body. Log-in is rate limited per IP and per email, and answers the same "wrong email or
 * password" for an unknown email and a wrong password, in about the same time.
 */
export async function authRoutes(app: FastifyInstance, { database, limits }: AuthRoutesOptions) {
  const { authPerIp, loginPerEmail } = { ...DEFAULT_RATE_LIMITS, ...limits };
  const perIp = new RateLimiter(authPerIp, TEN_MINUTES);
  const perEmail = new RateLimiter(loginPerEmail, TEN_MINUTES);

  const limited = (reply: FastifyReply, retryAfterSeconds: number) => {
    reply.header('retry-after', String(retryAfterSeconds));
    return sendError(reply, 'rate_limited', `too many attempts; try again in ${retryAfterSeconds} seconds`);
  };

  app.post('/api/auth/signup', async (request, reply) => {
    const ipHit = perIp.hit(request.ip);
    if (!ipHit.allowed) return limited(reply, ipHit.retryAfterSeconds);
    const parsed = signupSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    let user: Awaited<ReturnType<typeof createAccount>>;
    try {
      user = await createAccount(database.db, parsed.data);
    } catch (error) {
      if (error instanceof EmailTakenError) return sendError(reply, 'conflict', error.message);
      throw error;
    }
    const session = await createSession(database.db, user.id);
    setSessionCookie(reply, request, session.token, session.expiresAt);
    request.log.info({ userId: user.id }, 'account created');
    return reply.code(201).send({ user });
  });

  app.post('/api/auth/login', async (request, reply) => {
    const ipHit = perIp.hit(request.ip);
    if (!ipHit.allowed) return limited(reply, ipHit.retryAfterSeconds);
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) return sendInvalid(reply, parsed.error);
    const emailHit = perEmail.hit(normalizeEmail(parsed.data.email));
    if (!emailHit.allowed) return limited(reply, emailHit.retryAfterSeconds);
    const user = await verifyCredentials(database.db, parsed.data.email, parsed.data.password);
    if (!user) return sendError(reply, 'unauthorized', 'wrong email or password');
    const session = await createSession(database.db, user.id);
    setSessionCookie(reply, request, session.token, session.expiresAt);
    return { user };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const token = sessionToken(request);
    if (token) await revokeSession(database.db, token);
    clearSessionCookie(reply, request);
    return reply.code(204).send();
  });

  app.get('/api/auth/me', async (request, reply) => {
    const token = sessionToken(request);
    const user = token ? await resolveSession(database.db, token) : null;
    if (!user) return sendError(reply, 'unauthorized', 'not signed in');
    return { user };
  });
}

/** The account session token of a request: the cookie, or a `mss_` Bearer token for API clients. */
function sessionToken(request: FastifyRequest): string | undefined {
  const found = requestToken(request);
  return found?.token.startsWith('mss_') ? found.token : undefined;
}
