import { DatabaseLockedError, deleteExpiredEvalBoards, openDatabase } from '@mirro/db';
import { createLogger, createShutdown, loadDotEnv } from '@mirro/runtime';
import { createSyncServer } from '@mirro/sync';
import { buildApp, type ServerState } from './app';
import { ConfigError, loadConfig } from './config';
import { assertPortFree, PortInUseError } from './port';

// Startup order matters: config -> logger -> port check -> database -> migrations -> HTTP -> signal handlers.
// Each failure exits with a message that says what to do, not a stack trace.

const envFileLoaded = loadDotEnv();

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(`Invalid configuration. Check .env and your environment variables:\n${error.message}`);
  process.exit(1);
}

const logger = await createLogger(config, 'server');

process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, 'uncaught exception; exiting');
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled promise rejection; exiting');
  process.exit(1);
});

function fail(error: unknown): never {
  if (error instanceof PortInUseError || error instanceof DatabaseLockedError) logger.fatal(error.message);
  else logger.fatal({ err: error }, 'server failed to start');
  process.exit(1);
}

logger.info(
  { nodeEnv: config.nodeEnv, envFile: envFileLoaded ? '.env' : 'none, using defaults', node: process.version },
  'starting Mirro server',
);

await assertPortFree(config.host, config.port).catch(fail);

const database = await openDatabase({
  databaseUrl: config.databaseUrl,
  pgliteDir: config.pgliteDir,
  logger: logger.child({ module: 'db' }),
}).catch(fail);
logger.info({ database: database.kind, location: database.location }, 'database opened');

try {
  await database.migrate();
  logger.info('database migrations applied');
} catch (error) {
  await database.close().catch(() => {});
  fail(error);
}

const state: ServerState = { shuttingDown: false };
const sync = createSyncServer({ database, logger });
const app = buildApp({ config, logger, database, state, sync });

try {
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  await database.close().catch(() => {});
  fail((error as NodeJS.ErrnoException).code === 'EADDRINUSE' ? new PortInUseError(config.port) : error);
}

// Section 1: eval boards are deleted after 7 days. Checked at startup and then hourly.
async function cleanUpEvalBoards(): Promise<void> {
  try {
    const deleted = await deleteExpiredEvalBoards(database.db);
    for (const boardId of deleted) sync.forgetBoard(boardId);
    if (deleted.length > 0) logger.info({ count: deleted.length }, 'deleted expired eval boards');
  } catch (error) {
    logger.warn({ err: error }, 'eval board cleanup failed; will try again in an hour');
  }
}
await cleanUpEvalBoards();
const evalCleanup = setInterval(() => void cleanUpEvalBoards(), 60 * 60 * 1000);
evalCleanup.unref();
if (config.evalMode) logger.info('EVAL_MODE is on: POST /api/eval/session creates test boards');

const shutdown = createShutdown({
  logger,
  steps: [
    {
      name: 'mark not ready',
      run: () => {
        state.shuttingDown = true;
      },
    },
    { name: 'close HTTP server', run: () => app.close() }, // stops accepting, waits for in-flight requests
    // Disconnect everyone, unload boards and store every pending update, before the database closes.
    { name: 'stop eval cleanup', run: () => clearInterval(evalCleanup) },
    { name: 'store pending board updates', run: () => sync.close() },
    { name: 'close database', run: () => database.close() },
  ],
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void shutdown(signal));

logger.info({ url: `http://localhost:${config.port}` }, 'Mirro server ready');
