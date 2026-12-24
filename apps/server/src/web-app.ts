import { existsSync } from 'node:fs';
import path from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyRequest } from 'fastify';
import type { MirroFastify } from './fastify-types';

/** Paths that belong to the server. They never fall back to the web app, so a typo in an API call is a real 404. */
const SERVER_PATH_PREFIXES = ['/api/', '/ws/', '/internal/', '/healthz', '/readyz'];

const NOT_BUILT_MESSAGE = [
  'The Mirro web app has not been built yet, so this server has nothing to show here.',
  '',
  '- To use this port: run `npm run build` (or `npm start`), then reload.',
  '- During development, open the Vite dev server instead (`npm run dev`).',
  '',
].join('\n');

/**
 * Serves the built web app (`apps/web/dist`) from the same port as the API and WebSockets (section 3).
 *
 * - Vite puts content-hashed files in `assets/`, so they are cached for a year: a new build has new file names.
 * - `index.html` and other un-hashed files are revalidated on every load, so a new deploy shows up on reload.
 * - Browser navigations to app routes such as `/board/abc` or `/test` get `index.html`; the client router takes over.
 */
export function registerWebApp(app: MirroFastify, webDistDir: string): { built: boolean; root: string } {
  const root = path.resolve(webDistDir);
  const built = existsSync(path.join(root, 'index.html'));

  if (built) {
    app.register(fastifyStatic, {
      root,
      cacheControl: false, // headers are set below
      setHeaders(reply, filePath) {
        const hashed = path.relative(root, filePath).split(path.sep)[0] === 'assets';
        reply.header('cache-control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
  }

  // Replaces Fastify's default 404 handler, which would put the raw URL (possibly with ?token=...) in a log
  // message and in the response body, out of reach of the logger's redaction.
  app.setNotFoundHandler((request, reply) => {
    if (!isAppNavigation(request)) return reply.code(404).send({ error: 'not_found' });
    if (!built) return reply.code(503).type('text/plain; charset=utf-8').send(NOT_BUILT_MESSAGE);
    return reply.header('cache-control', 'no-cache').sendFile('index.html');
  });

  return { built, root };
}

function isAppNavigation(request: FastifyRequest): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const pathname = request.url.split('?')[0] ?? '/';
  if (SERVER_PATH_PREFIXES.some((prefix) => pathname === prefix.replace(/\/$/, '') || pathname.startsWith(prefix))) {
    return false;
  }
  if (path.posix.extname(pathname) !== '') return false; // a missing /assets/x.js is a 404, not the app
  return request.headers.accept?.includes('text/html') ?? false;
}
