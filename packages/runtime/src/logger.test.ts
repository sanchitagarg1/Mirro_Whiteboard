import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, redactUrl } from './logger';

describe('redactUrl', () => {
  it.each([
    ['/board/b1?token=abc123', '/board/b1?token=[redacted]'],
    ['/board/b1?x=1&token=abc&y=2', '/board/b1?x=1&token=[redacted]&y=2'],
    ['/api/x?access_token=abc', '/api/x?access_token=[redacted]'],
    ['/board/b1?TOKEN=abc', '/board/b1?TOKEN=[redacted]'],
    ['/board/b1?notatoken=abc', '/board/b1?notatoken=abc'],
    ['/healthz', '/healthz'],
  ])('%s -> %s', (input, expected) => {
    expect(redactUrl(input)).toBe(expected);
  });
});

describe('createLogger', () => {
  async function capture(log: (logger: Awaited<ReturnType<typeof createLogger>>) => void): Promise<string> {
    let output = '';
    const destination = new Writable({
      write(chunk, _encoding, done) {
        output += chunk.toString();
        done();
      },
    });
    const logger = await createLogger({ logLevel: 'info', logFormat: 'json' }, 'test', destination);
    log(logger);
    return output;
  }

  it('redacts tokens in request URLs, credentials in headers, and token/password fields', async () => {
    const output = await capture((logger) =>
      logger.child({ module: 'x' }).info(
        {
          req: { url: '/board/b1?token=SECRET1', headers: { authorization: 'Bearer SECRET2', cookie: 's=SECRET3' } },
          body: { token: 'SECRET4', password: 'SECRET5' },
        },
        'request',
      ),
    );
    expect(output).not.toMatch(/SECRET/);
    const line = JSON.parse(output);
    expect(line.req.url).toBe('/board/b1?token=[redacted]');
    expect(line.req.headers.authorization).toBe('[redacted]');
    expect(line.body).toEqual({ token: '[redacted]', password: '[redacted]' });
    expect(line).toMatchObject({ name: 'test', module: 'x', msg: 'request' });
  });
});
