import { LOG_LEVELS, type LogFormat, type LogLevel, presentEnv } from '@mirro/runtime';
import { z } from 'zod';

/**
 * Every setting comes from environment variables, validated once at startup (section 3, "Ready for hosting").
 * Each one has a default that works locally, so `npm run dev` needs no .env file. `.env.example` documents them.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  LOG_FORMAT: z.enum(['pretty', 'json']).optional(),
  TRUST_PROXY: z.stringbool().default(true),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),
  PGLITE_DIR: z.string().min(1).default('./data/pglite'),
  WEB_DIST_DIR: z.string().min(1).default('./apps/web/dist'),
  INTERNAL_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),
  EVAL_MODE: z.stringbool().default(false),
  RATE_LIMIT_AUTH_PER_IP: z.coerce.number().int().min(1).default(30),
  RATE_LIMIT_LOGIN_PER_EMAIL: z.coerce.number().int().min(1).default(10),
  RATE_LIMIT_API_PER_MINUTE: z.coerce.number().int().min(1).default(1200),
  ALLOWED_ORIGINS: z
    .string()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url({ protocol: /^https?$/ }))),
});

export interface Config {
  nodeEnv: 'development' | 'production' | 'test';
  host: string;
  port: number;
  logLevel: LogLevel;
  logFormat: LogFormat;
  trustProxy: boolean;
  /** Set: real Postgres. Unset: PGlite in `pgliteDir`. Contains a password, so never log it. */
  databaseUrl: string | undefined;
  pgliteDir: string;
  /** The built web app (`npm run build`), served from the same port. */
  webDistDir: string;
  /**
   * Extra origins allowed to open WebSockets, as `scheme://host[:port]`. Not needed for localhost, a LAN address or
   * a tunnel: the current host is always accepted. Only for hosting the web app on a different domain later.
   */
  allowedOrigins: string[];
  /** Shared secret for the internal API used by the worker. `npm run dev` / `npm start` generate one into .env. */
  internalSecret: string | undefined;
  /** Section 1: enables POST /api/eval/session. Off by default; on in .env.example for local use and the tests. */
  evalMode: boolean;
  /** Per-IP and per-email limits (P3). Eval tokens are never limited. */
  rateLimits: { authPerIp: number; loginPerEmail: number; apiPerMinute: number };
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(presentEnv(env));
  if (!result.success) throw new ConfigError(z.prettifyError(result.error));

  const e = result.data;
  return {
    nodeEnv: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    logFormat: e.LOG_FORMAT ?? (e.NODE_ENV === 'production' ? 'json' : 'pretty'),
    trustProxy: e.TRUST_PROXY,
    databaseUrl: e.DATABASE_URL,
    pgliteDir: e.PGLITE_DIR,
    webDistDir: e.WEB_DIST_DIR,
    allowedOrigins: e.ALLOWED_ORIGINS.map((origin) => new URL(origin).origin),
    internalSecret: e.INTERNAL_SECRET,
    evalMode: e.EVAL_MODE,
    rateLimits: {
      authPerIp: e.RATE_LIMIT_AUTH_PER_IP,
      loginPerEmail: e.RATE_LIMIT_LOGIN_PER_EMAIL,
      apiPerMinute: e.RATE_LIMIT_API_PER_MINUTE,
    },
  };
}
