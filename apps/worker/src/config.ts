import { LOG_LEVELS, type LogFormat, type LogLevel, presentEnv } from '@mirro/runtime';
import { z } from 'zod';
import { AI_PROVIDER_CHOICES, type AiSettings } from './ai/providers';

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
  /**
   * AI (section 6). auto: Gemini if GEMINI_API_KEY is set, Groq as fallback if GROQ_API_KEY is set, and with no key
   * at all the built-in demo provider. gemini or groq: that one first (its key is required), the other as fallback.
   * demo: the built-in provider even when keys are set.
   */
  AI_PROVIDER: z.enum(AI_PROVIDER_CHOICES).default('auto'),
  GEMINI_API_KEY: z.string().trim().min(1).optional(),
  GROQ_API_KEY: z.string().trim().min(1).optional(),
  /** Free-tier models as of December 2026 (see docs/BUILD_LOG.md step 25 for the sources). */
  GEMINI_MODEL: z.string().trim().min(1).default('gemini-3.8-flash'),
  GROQ_MODEL: z.string().trim().min(1).default('openai/gpt-oss-120b'),
  /** Speech to text for voice notes (Bonus 2): Groq's recommended Whisper model. */
  GROQ_TRANSCRIBE_MODEL: z.string().trim().min(1).default('whisper-large-v3-turbo'),
  /** Per model call. A provider slower than this is given up on and the fallback is tried. */
  AI_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).default(45_000),
  /** How often an idle worker asks for a job. */
  AI_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1_000),
});

export interface WorkerConfig {
  logLevel: LogLevel;
  logFormat: LogFormat;
  serverUrl: string;
  internalSecret: string;
  heartbeatMs: number;
  ai: AiSettings & { pollMs: number; groqTranscribeModel: string };
}

export class WorkerConfigError extends Error {
  override name = 'WorkerConfigError';
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const result = envSchema.safeParse(presentEnv(env));
  if (!result.success) throw new WorkerConfigError(z.prettifyError(result.error));
  const e = result.data;
  if (e.AI_PROVIDER === 'gemini' && !e.GEMINI_API_KEY) {
    throw new WorkerConfigError('AI_PROVIDER=gemini needs GEMINI_API_KEY (or use AI_PROVIDER=auto)');
  }
  if (e.AI_PROVIDER === 'groq' && !e.GROQ_API_KEY) {
    throw new WorkerConfigError('AI_PROVIDER=groq needs GROQ_API_KEY (or use AI_PROVIDER=auto)');
  }
  return {
    logLevel: e.LOG_LEVEL,
    logFormat: e.LOG_FORMAT ?? (e.NODE_ENV === 'production' ? 'json' : 'pretty'),
    // 127.0.0.1, not localhost: on Windows localhost may resolve to IPv6 first, and the server listens on IPv4.
    serverUrl: (e.SERVER_URL ?? `http://127.0.0.1:${e.PORT}`).replace(/\/$/, ''),
    internalSecret: e.INTERNAL_SECRET,
    heartbeatMs: e.HEARTBEAT_MS,
    ai: {
      provider: e.AI_PROVIDER,
      geminiApiKey: e.GEMINI_API_KEY,
      groqApiKey: e.GROQ_API_KEY,
      geminiModel: e.GEMINI_MODEL,
      groqModel: e.GROQ_MODEL,
      groqTranscribeModel: e.GROQ_TRANSCRIBE_MODEL,
      timeoutMs: e.AI_TIMEOUT_MS,
      pollMs: e.AI_POLL_MS,
    },
  };
}
