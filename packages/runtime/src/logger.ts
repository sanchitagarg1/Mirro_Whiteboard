import { type DestinationStream, type Logger, type LoggerOptions, pino } from 'pino';

/** Log levels accepted in LOG_LEVEL, most to least severe. */
export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export type LogFormat = 'pretty' | 'json';

export interface LoggerSettings {
  logLevel: LogLevel;
  logFormat: LogFormat;
}

/**
 * Tokens can arrive in the URL (`/board/{id}?token=...`, section 1), so request URLs are logged with the
 * token value replaced. `#token=...` never reaches the server, so only query parameters need this.
 */
export function redactUrl(url: string): string {
  return url.replace(/([?&](?:token|access_token)=)[^&#]*/gi, '$1[redacted]');
}

const REDACTED = '[redacted]';

/**
 * Structured JSON logs (pretty-printed in development). Redaction runs on the final log line and is inherited
 * by child loggers, including the per-request loggers Fastify creates, so no code path can log these raw.
 */
export function loggerOptions(config: Pick<LoggerSettings, 'logLevel'>, name: string): LoggerOptions {
  return {
    name,
    level: config.logLevel,
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'req.url',
        'req.headers.authorization',
        'req.headers.cookie',
        'res.headers["set-cookie"]',
        'headers.authorization',
        'headers.cookie',
        '*.token',
        '*.password',
        '*.apiKey',
        'headers["x-goog-api-key"]',
      ],
      censor: (value, path) =>
        path[path.length - 1] === 'url' && typeof value === 'string' ? redactUrl(value) : REDACTED,
    },
  };
}

/**
 * Creates the process logger. `destination` is for tests; normally logs go to stdout.
 * pino-pretty is a dev dependency, loaded only when the pretty format is used.
 */
export async function createLogger(
  config: LoggerSettings,
  name: string,
  destination?: DestinationStream,
): Promise<Logger> {
  const options = loggerOptions(config, name);
  if (destination) return pino(options, destination);
  if (config.logFormat === 'pretty') {
    try {
      const { default: pretty } = await import('pino-pretty');
      return pino(options, pretty({ colorize: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname' }));
    } catch {
      // pino-pretty is not installed in production images; fall back to JSON instead of failing to start.
    }
  }
  return pino(options);
}
