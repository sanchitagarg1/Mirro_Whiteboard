import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

export default defineConfig(({ mode }) => {
  // Read PORT from the repo's .env (if any) so the dev proxy follows the server's port.
  const env = loadEnv(mode, repoRoot, '');
  // 127.0.0.1, not localhost: on Windows "localhost" can resolve to ::1 first, and the server listens on IPv4.
  const server = `http://127.0.0.1:${env.PORT || '4000'}`;

  return {
    plugins: [react()],
    server: {
      // In development the page comes from Vite (port 5173) and everything else is forwarded to the server, so the
      // browser still sees a single origin, exactly as in production where port 4000 serves it all.
      proxy: {
        '/api': server,
        '/healthz': server,
        '/readyz': server,
        '/ws': { target: server, ws: true },
      },
    },
  };
});
