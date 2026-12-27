import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

// Browser tests (`npm run test:e2e`) against the real production build, with its own throwaway database and port,
// so they never touch ./data or a server you are running.
const port = Number(process.env.E2E_PORT ?? 4310);
const dataDir = path.join(os.tmpdir(), `mirro-e2e-${Date.now()}`);

// On Windows the installed Microsoft Edge is used: it is signed, so Smart App Control never blocks it, and nothing
// needs downloading. CI (Linux) uses Playwright's own Chromium. PLAYWRIGHT_CHANNEL overrides either.
const channel = process.env.PLAYWRIGHT_CHANNEL ?? (process.platform === 'win32' ? 'msedge' : undefined);

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
    // The voice tests make their own microphone in the page (see ai-voice.spec.ts) from WebAudio, which must play
    // without waiting for a click. The browser's fake device stays as a fallback for anything else that asks.
    launchOptions: { args: ['--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] },
  },
  projects: [{ name: 'desktop', use: { ...devices['Desktop Chrome'], ...(channel ? { channel } : {}) } }],
  webServer: {
    // The server and the AI worker (forced to the built-in demo AI, so tests never use a real key).
    command: 'npm run build && node scripts/e2e-server.mjs',
    url: `http://127.0.0.1:${port}/readyz`,
    timeout: 180_000,
    reuseExistingServer: false,
    env: {
      NODE_ENV: 'production',
      LOG_FORMAT: 'json',
      LOG_LEVEL: 'warn',
      PORT: String(port),
      PGLITE_DIR: dataDir,
      EVAL_MODE: 'true',
      // The suite signs up many accounts from one address; the limits themselves are tested in auth.int.test.ts.
      RATE_LIMIT_AUTH_PER_IP: '10000',
      RATE_LIMIT_LOGIN_PER_EMAIL: '10000',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? '',
    },
    gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
  },
});
