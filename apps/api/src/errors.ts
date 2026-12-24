import { OperationError } from '@mirro/shared';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';

/**
 * Error responses, one JSON shape for every failure: `{ "error": <code>, "message": <text>, "issues"?: [...] }`.
 * Status codes follow section 1: 401 missing or bad token, 403 viewer or commenter writes, 404 unknown board or
 * object, 400 invalid input.
 */
export type ErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'invalid_input'
  | 'conflict'
  | 'rate_limited'
  | 'unavailable';

const STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  invalid_input: 400,
  conflict: 409,
  rate_limited: 429,
  unavailable: 503,
};

export function sendError(reply: FastifyReply, code: ErrorCode, message: string, issues?: unknown) {
  return reply
    .code(STATUS[code])
    .send(issues === undefined ? { error: code, message } : { error: code, message, issues });
}

/** A Zod failure as a 400 naming each bad field. */
export function sendInvalid(reply: FastifyReply, error: z.ZodError) {
  const issues = error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
  return sendError(reply, 'invalid_input', z.prettifyError(error), issues);
}

/** Maps an operation's rule violation (unknown object, bad reference, bad value) to a response. */
export function sendOperationError(reply: FastifyReply, error: OperationError) {
  return sendError(reply, error.code === 'not_found' ? 'not_found' : 'invalid_input', error.message);
}

export { OperationError };
