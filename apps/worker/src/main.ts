import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { createLogger, createShutdown, loadDotEnv } from '@mirro/runtime';
import { sleep } from './ai/provider';
import { createAiProvider } from './ai/providers';
import { createTranscriber } from './ai/transcribe';
import { loadWorkerConfig, WorkerConfigError } from './config';
import { createHeartbeat } from './heartbeat';
import { createInternalClient } from './internal-client';
import { createJobRunner } from './jobs';

// The worker is its own process (section 3). It never opens the database; everything goes through the server's
// internal HTTP API: a connectivity heartbeat (P0), and AI jobs: claim, heartbeat the lease, submit the result (P5).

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

const ai = createAiProvider(config.ai, { logger });
const runner = createJobRunner({
  client: createInternalClient({ serverUrl: config.serverUrl, internalSecret: config.internalSecret }),
  provider: ai.provider,
  workerId: `${os.hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`,
  logger,
  pollMs: config.ai.pollMs,
  transcriber: createTranscriber(config.ai, { sleep }),
});

const shutdown = createShutdown({
  logger,
  steps: [
    { name: 'stop AI jobs (hand a running one back)', run: () => runner.stop() },
    { name: 'stop heartbeat', run: () => heartbeat.stop() },
  ],
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void shutdown(signal));

logger.info(
  { serverUrl: config.serverUrl, heartbeatMs: config.heartbeatMs, ai: ai.description },
  'Mirro worker started',
);
if (ai.chain[0] === 'demo') {
  logger.info('AI: no API key set, so the built-in demo provider answers (labelled "Demo AI, no key set" on boards)');
}
heartbeat.start();
runner.start();
