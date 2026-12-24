import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config';

describe('loadConfig', () => {
  it('works with no variables at all, using local defaults', () => {
    expect(loadConfig({})).toEqual({
      nodeEnv: 'development',
      host: '0.0.0.0',
      port: 4000,
      logLevel: 'info',
      logFormat: 'pretty',
      trustProxy: true,
      databaseUrl: undefined,
      pgliteDir: './data/pglite',
      webDistDir: './apps/web/dist',
      allowedOrigins: [],
      internalSecret: undefined,
      evalMode: false,
      rateLimits: { authPerIp: 30, loginPerEmail: 10, apiPerMinute: 1200 },
    });
  });

  it('reads the rate limits and refuses nonsense', () => {
    expect(loadConfig({ RATE_LIMIT_API_PER_MINUTE: '50' }).rateLimits.apiPerMinute).toBe(50);
    expect(() => loadConfig({ RATE_LIMIT_AUTH_PER_IP: '0' })).toThrow(/RATE_LIMIT_AUTH_PER_IP/);
  });

  it('parses and coerces values', () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      PORT: '8080',
      TRUST_PROXY: 'false',
      DATABASE_URL: 'postgres://mirro:pw@db.internal:5432/mirro',
    });
    expect(config).toMatchObject({ port: 8080, trustProxy: false, logFormat: 'json' });
    expect(config.databaseUrl).toBe('postgres://mirro:pw@db.internal:5432/mirro');
  });

  it('treats empty values as unset', () => {
    expect(loadConfig({ DATABASE_URL: '', PORT: '' })).toMatchObject({ databaseUrl: undefined, port: 4000 });
  });

  it('parses ALLOWED_ORIGINS as a comma-separated list of normalised origins', () => {
    expect(loadConfig({ ALLOWED_ORIGINS: ' https://app.example.com/ , http://localhost:5173' }).allowedOrigins).toEqual(
      ['https://app.example.com', 'http://localhost:5173'],
    );
  });

  it('lets LOG_FORMAT override the environment default', () => {
    expect(loadConfig({ NODE_ENV: 'production', LOG_FORMAT: 'pretty' }).logFormat).toBe('pretty');
  });

  it.each([
    ['PORT', 'abc'],
    ['PORT', '70000'],
    ['LOG_LEVEL', 'loud'],
    ['TRUST_PROXY', 'maybe'],
    ['DATABASE_URL', 'mysql://localhost/mirro'],
    ['DATABASE_URL', 'not a url'],
    ['ALLOWED_ORIGINS', 'https://ok.example,not-an-origin'],
    ['INTERNAL_SECRET', 'too-short'],
    ['EVAL_MODE', 'perhaps'],
  ])('rejects %s=%s with a message naming the variable', (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrow(ConfigError);
    expect(() => loadConfig({ [name]: value })).toThrow(name);
  });
});
