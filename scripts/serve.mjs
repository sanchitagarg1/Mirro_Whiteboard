// Hosting entry point (Render or any Node host): runs the already built server and worker in one container.
// Unlike `npm start` it does not build and does not write .env: the host builds with `npm ci && npm run build`
// and sets PORT, DATABASE_URL, INTERNAL_SECRET and the AI keys as environment variables.
// SIGTERM from the host is passed to both processes, so pending edits are saved before exit. If either process
// stops on its own, the other is stopped too and the exit code is non-zero, so the host restarts the service.
//
// Usage: node scripts/serve.mjs            (needs DATABASE_URL)
//        node scripts/serve.mjs --pglite   (local check only: PGlite data lives on the container's disk)

import { spawn } from 'node:child_process';
import { repoRoot } from './lib/env-file.mjs';

const missing = [];
if (!process.env.INTERNAL_SECRET) missing.push('INTERNAL_SECRET (any random value of at least 32 characters)');
// Free hosts wipe the disk on every restart, so PGlite would lose every board. Postgres is required there.
if (!process.env.DATABASE_URL && !process.argv.includes('--pglite')) missing.push('DATABASE_URL (a Postgres URL)');
if (missing.length > 0) {
  console.error(`[serve] missing environment variables:\n  ${missing.join('\n  ')}`);
  process.exit(1);
}

const env = { ...process.env, NODE_ENV: 'production', LOG_FORMAT: process.env.LOG_FORMAT ?? 'json' };
const children = new Map();
let stopping = false;
let exitCode = 0;

function stop(signal, code) {
  if (!stopping) exitCode = code;
  stopping = true;
  for (const child of children.values()) child.kill(signal);
}

function run(name, entry) {
  const child = spawn(process.execPath, ['--enable-source-maps', entry], { cwd: repoRoot, env, stdio: 'inherit' });
  children.set(name, child);
  child.on('exit', (code, signal) => {
    children.delete(name);
    if (!stopping) {
      console.error(`[serve] ${name} stopped (${signal ?? `exit code ${code}`}); stopping the rest`);
      stop('SIGTERM', 1);
    }
    if (children.size === 0) process.exit(exitCode);
  });
}

for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => stop(signal, 0));

run('server', 'apps/server/dist/main.js');
run('worker', 'apps/worker/dist/main.js');
