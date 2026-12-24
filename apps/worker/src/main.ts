import { createLogger, createShutdown, loadDotEnv } from '@mirro/runtime';
import { loadWorkerConfig, WorkerConfigError } from './config';
import { createHeartbeat } from './heartbeat';

// The worker is its own process (section 3). It never opens the database; everything goes through the server's
// internal HTTP API. P0: a heartbeat. P5: claiming AI jobs, heartbeating their leases, submitting results.

loadDotEnv();

let config: ReturnType<typeof loadWorkerConfig>;
try {
  config = loadWorkerConfig();
} catch (error) {
  if (!(error instanceof WorkerConfigError)) throw error;
  console.error(
    `Invalid worker configuration. Check .env (npm run dev and npm start create it with a generated INTERNAL_SECRET):\n${error.message}`,
  );
  process.exit(1);
}

const logger = await createLogger(config, 'worker');
process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, 'uncaught exception; exiting');
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'unhandled promise rejection; exiting');
  process.exit(1);
});

const heartbeat = createHeartbeat({
  serverUrl: config.serverUrl,
  internalSecret: config.internalSecret,
  intervalMs: config.heartbeatMs,
  logger,
});

const shutdown = createShutdown({ logger, steps: [{ name: 'stop heartbeat', run: () => heartbeat.stop() }] });
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void shutdown(signal));

logger.info({ serverUrl: config.serverUrl, heartbeatMs: config.heartbeatMs }, 'Mirro worker started');
heartbeat.start();
