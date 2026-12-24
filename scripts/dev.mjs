// npm run dev: the server, the worker and the web app together. The server and worker restart when their code
// changes (tsx watch); the web app reloads in the browser (Vite). Ctrl+C stops all three.

import concurrently from 'concurrently';
import { configuredPort, ensureEnv, repoRoot } from './lib/env-file.mjs';
import { isPortFree } from './lib/net.mjs';

ensureEnv();
const port = configuredPort();
if (!(await isPortFree(port))) {
  console.error(
    `Port ${port} is already in use. Is Mirro already running (npm run dev or npm start in another terminal)?\n` +
      `Stop that process, or set PORT in .env to another port.`,
  );
  process.exit(1);
}

console.log(`
  Mirro development
  Open  http://localhost:5173   web app, reloads on every edit
        http://localhost:${port}   server: API, WebSockets, health checks (and the last production build)
  Ctrl+C stops everything.
`);

const { result } = concurrently(
  [
    { command: 'npm run dev:server', name: 'server', prefixColor: 'green' },
    { command: 'npm run dev:worker', name: 'worker', prefixColor: 'yellow' },
    { command: 'npm run dev:web', name: 'web', prefixColor: 'cyan' },
  ],
  { prefix: 'name', padPrefix: true, killOthersOn: ['failure', 'success'], cwd: repoRoot },
);
result.then(
  () => process.exit(0),
  () => process.exit(1),
);
