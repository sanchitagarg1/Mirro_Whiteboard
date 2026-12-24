// npm start: builds everything, then runs the server and the worker in production mode.
// The web app, the API and WebSockets are all served on one port (default 4000). Ctrl+C stops both.

import { spawnSync } from 'node:child_process';
import concurrently from 'concurrently';
import { configuredPort, ensureEnv, envValue, repoRoot } from './lib/env-file.mjs';
import { isPortFree, lanAddresses } from './lib/net.mjs';

ensureEnv();
const port = configuredPort();

// Checked before the build, so a busy port is reported in a second instead of after building.
if (!(await isPortFree(port))) {
  console.error(
    `Port ${port} is already in use. Is Mirro already running (npm run dev or npm start in another terminal)?\n` +
      `Stop that process, or set PORT in .env to another port.`,
  );
  process.exit(1);
}

console.log('[start] building the web app, server and worker...');
// npm_execpath is npm's own CLI when this runs through `npm start`; otherwise fall back to npm on PATH.
const npm = process.env.npm_execpath
  ? spawnSync(process.execPath, [process.env.npm_execpath, 'run', 'build'], { cwd: repoRoot, stdio: 'inherit' })
  : spawnSync('npm', ['run', 'build'], { cwd: repoRoot, stdio: 'inherit', shell: true });
if (npm.status !== 0) {
  console.error('[start] build failed; see the errors above.');
  process.exit(1);
}

const lan = lanAddresses().map(({ address }) => `http://${address}:${port}`);
console.log(`
  Mirro (production build)
  Open  http://localhost:${port}
${lan.map((url) => `        ${url}   (devices on the same network)`).join('\n')}
  npm run share gives a public HTTPS link. Ctrl+C stops the server.
`);

// Production behaviour, but readable logs in this terminal unless LOG_FORMAT is set (hosting uses JSON).
const production = { NODE_ENV: 'production', LOG_FORMAT: envValue('LOG_FORMAT') ?? 'pretty' };
const { result } = concurrently(
  [
    {
      command: 'node --enable-source-maps apps/server/dist/main.js',
      name: 'server',
      prefixColor: 'green',
      env: production,
    },
    {
      command: 'node --enable-source-maps apps/worker/dist/main.js',
      name: 'worker',
      prefixColor: 'yellow',
      env: production,
    },
  ],
  { prefix: 'name', padPrefix: true, killOthersOn: ['failure', 'success'], cwd: repoRoot },
);
result.then(
  () => process.exit(0),
  () => process.exit(1),
);
