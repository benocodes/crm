// The Gmail settings form E2E ([[CHN749]]): Playwright against a local Worker on `better-auth` with NO Gmail variable set and the instance keys present. Its own config and script because every other script's Worker differs.
// Run by the coder and the tester, never by `pnpm test` or the gate; the recipe is in the spec's header.
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  testMatch: 'connector-settings.e2e.ts',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 180_000,
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:8787',
    ...(process.env.E2E_BROWSER_CHANNEL ? { channel: process.env.E2E_BROWSER_CHANNEL } : {}),
  },
})
