import { createEvalSession, type Database } from '@mirro/db';
import type { FastifyInstance } from 'fastify';

export interface EvalRoutesOptions {
  database: Database;
  /** EVAL_MODE. Off: the route answers 404, exactly like a route that does not exist (section 1). */
  enabled: boolean;
}

/**
 * `POST /api/eval/session`: a new board with four users (owner, editor, commenter, viewer) and a board-scoped token
 * for each. The response has exactly the five keys section 1 fixes. Status 200: the contract names no status, and
 * 200 is what a client checking for success most commonly expects.
 */
export async function evalRoutes(app: FastifyInstance, { database, enabled }: EvalRoutesOptions): Promise<void> {
  app.post('/api/eval/session', async (_request, reply) => {
    if (!enabled) return reply.callNotFound(); // byte-for-byte the same answer as a route that does not exist
    const session = await createEvalSession(database.db);
    return {
      board_id: session.boardId,
      owner_token: session.tokens.owner,
      editor_token: session.tokens.editor,
      commenter_token: session.tokens.commenter,
      viewer_token: session.tokens.viewer,
    };
  });
}
