/**
 * Playwright e2e config (v0.3, PLAN §15.6).
 *
 * Policy: e2e tests cover the TABLE feature only (user decision 2026-12-25 —
 * "just for the new feature"); existing features stay manual per PLAN §9.
 * `npm run check` deliberately does NOT include e2e (keeps the factory gate
 * light and browser-free); run `npm run e2e` separately.
 *
 * The webServer starts scripts/e2e-server.mjs: a scratch SQLite DB
 * (data/e2e.db, recreated on every start) with a seeded `e2e` user and a
 * throwaway session secret. Real data/notesy.db is never touched.
 */
import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT ?? 3799);
const BASE_URL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: './e2e',
  // One seeded user + one scratch DB: run serially to avoid cross-test races.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    // --no-sandbox + --disable-dev-shm-usage: container/CI-safe everywhere.
    launchOptions: { args: ['--no-sandbox', '--disable-dev-shm-usage'] },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: 'node scripts/e2e-server.mjs',
    url: `${BASE_URL}/api/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    env: {
      NOTESY_PORT: String(PORT),
      NOTESY_DB: 'data/e2e.db',
      NOTESY_SECRET: 'e2e-only-secret-not-a-real-one',
    },
  },
});