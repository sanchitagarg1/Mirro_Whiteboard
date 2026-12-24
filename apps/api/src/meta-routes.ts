import type { FastifyInstance } from 'fastify';

export interface MetaRoutesOptions {
  evalMode: boolean;
}

/**
 * `GET /api/config`: public facts the web app needs before anyone signs in. Today only whether eval mode is on, so
 * the `/test` page (section 3) can show itself or explain why it is unavailable. Never contains secrets.
 */
export async function metaRoutes(app: FastifyInstance, { evalMode }: MetaRoutesOptions): Promise<void> {
  app.get('/api/config', async () => ({ evalMode }));
}
