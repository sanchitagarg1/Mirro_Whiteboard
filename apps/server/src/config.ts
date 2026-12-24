import { existsSync } from 'node:fs';
import { z } from 'zod';

/**
 * Every setting comes from environment variables, validated once at startup (section 3, "Ready for hosting").
 * Each one has a default that works locally, so `npm run dev` needs no .env file. `.env.example` documents them.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  LOG_FORMAT: z.enum(['pretty', 'json']).optional(),
  TRUST_PROXY: z.stringbool().default(true),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),
  PGLITE_DIR: z.string().min(1).default('./data/pglite'),
  WEB_DIST_DIR: z.string().min(1).default('./apps/web/dist'),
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
  logLevel: z.infer<typeof envSchema>['LOG_LEVEL'];
  logFormat: 'pretty' | 'json';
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
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // An empty value (e.g. `DATABASE_URL=` left in .env) means "not set", not "set to an empty string".
  const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value !== ''));
  const result = envSchema.safeParse(present);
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
  };
}

/** Loads `.env` from the current directory if it exists. Variables already set in the environment win. */
export function loadDotEnv(file = '.env'): boolean {
  if (!existsSync(file)) return false;
  process.loadEnvFile(file);
  return true;
}
