import type { MirroFastify } from './fastify-types';

/**
 * Request bodies. JSON as Fastify parses it (prototype-poisoning protection kept), except that an EMPTY body counts
 * as no body, whatever its content type. Clients differ in what they send for a POST without data: Windows
 * PowerShell's `Invoke-RestMethod` and `curl -d ''` send an empty form body, and some HTTP libraries send
 * `Content-Type: application/json` with nothing after it. Fastify would answer 415 or 400 to those; the section 1
 * `POST /api/eval/session` must work for any of them. Routes that need a body still answer 400 from their own
 * validation. A non-empty body that is not JSON is still refused with 415.
 */
export function registerBodyParsers(app: MirroFastify): void {
  const json = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    if ((body as string).trim() === '') return done(null, undefined);
    json(request, body as string, done);
  });
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (request, body, done) => {
    if ((body as Buffer).length === 0) return done(null, undefined);
    const type = request.headers['content-type'] ?? 'no content type';
    const error = Object.assign(new Error(`unsupported body (${type}); send JSON`), { statusCode: 415 });
    done(error, undefined);
  });
}
