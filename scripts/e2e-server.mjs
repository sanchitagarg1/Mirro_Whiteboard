// The browser tests' server: the built server AND the AI worker (P5), as one command, because Playwright's webServer
// waits on one URL per entry and the worker has none. Run after `npm run build` (playwright.config.ts does both).
//
// The worker always uses the built-in demo AI here, even when .env holds API keys, so the tests never call a real
// model or spend the free quota. Server and worker share an INTERNAL_SECRET made for this run (CI has no .env).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const env = {
  ...process.env,
  INTERNAL_SECRET: randomBytes(32).toString('hex'),
  AI_PROVIDER: 'demo',
  // Set (empty) so .env cannot fill them in: real environment variables win over .env, and empty means not set.
  GEMINI_API_KEY: '',
  GROQ_API_KEY: '',
};

const children = ['apps/server/dist/main.js', 'apps/worker/dist/main.js'].map((entry) =>
  spawn(process.execPath, ['--enable-source-maps', entry], { env, stdio: 'inherit' }),
);

let stopping = false;
function stop(signal) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill(signal);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(signal));

// If either process ends, stop the other and exit with the first non-zero code.
let running = children.length;
let exitCode = 0;
for (const child of children) {
  child.on('exit', (code) => {
    if (!exitCode && code) exitCode = code;
    stop('SIGTERM');
    if (--running === 0) process.exit(exitCode);
  });
}
