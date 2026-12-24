import { LOG_LEVELS, type LogFormat, type LogLevel, presentEnv } from '@mirro/runtime';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  LOG_FORMAT: z.enum(['pretty', 'json']).optional(),
  /** Port of the server on this machine; used for the default SERVER_URL. */
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  /** Where the worker reaches the server's internal API. Defaults to the server on this machine. */
  SERVER_URL: z.url({ protocol: /^https?$/ }).optional(),
  INTERNAL_SECRET: z.string().min(32, 'must be at least 32 characters'),
  HEARTBEAT_MS: z.coerce.number().int().min(1_000).default(15_000),
});

export interface WorkerConfig {
  logLevel: LogLevel;
  logFormat: LogFormat;
  serverUrl: string;
  internalSecret: string;
  heartbeatMs: number;
}

export class WorkerConfigError extends Error {
  override name = 'WorkerConfigError';
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const result = envSchema.safeParse(presentEnv(env));
  if (!result.success) throw new WorkerConfigError(z.prettifyError(result.error));
  const e = result.data;
  return {
    logLevel: e.LOG_LEVEL,
    logFormat: e.LOG_FORMAT ?? (e.NODE_ENV === 'production' ? 'json' : 'pretty'),
    // 127.0.0.1, not localhost: on Windows localhost may resolve to IPv6 first, and the server listens on IPv4.
    serverUrl: (e.SERVER_URL ?? `http://127.0.0.1:${e.PORT}`).replace(/\/$/, ''),
    internalSecret: e.INTERNAL_SECRET,
    heartbeatMs: e.HEARTBEAT_MS,
  };
}
