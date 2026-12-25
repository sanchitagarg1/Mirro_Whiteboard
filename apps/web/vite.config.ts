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
    build: {
      rollupOptions: {
        onwarn(warning, warn) {
          // Zod's sources contain /* @__PURE__ */ comments in places Rollup cannot use; Rollup drops them and says so
          // on every build. Harmless, and not ours: silence only that warning, only for dependencies.
          if (warning.code === 'INVALID_ANNOTATION' && warning.id?.includes('node_modules')) return;
          warn(warning);
        },
      },
    },
    server: {
      // IPv4 loopback, like the proxy target: Vite's default "localhost" can resolve to ::1 only on Windows, and then
      // http://127.0.0.1:5173 (or a browser that tries IPv4) gets "connection refused". Browsers reach
      // http://localhost:5173 either way. A fixed port: if 5173 is taken, fail loudly instead of quietly moving to
      // 5174 while the address printed by `npm run dev` points at whatever holds 5173.
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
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
