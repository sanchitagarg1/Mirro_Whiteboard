import type { Logger } from '@mirro/runtime';
import type {
  FastifyInstance,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerDefault,
} from 'fastify';

/**
 * Our Fastify instance type. Fastify infers its logger type from `loggerInstance`, so an instance built with our
 * pino logger is not assignable to the plain `FastifyInstance` (which uses `FastifyBaseLogger`). Modules that
 * register routes on the app take this type.
 */
export type MirroFastify = FastifyInstance<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  Logger
>;
